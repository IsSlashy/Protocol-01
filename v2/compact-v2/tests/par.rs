//! The parallel stages of the threaded prover build (founder decision D22,
//! features `threads` and `test-air`): whatever runs the chunks, each macro
//! and each function of `par` gives the value of the plain loop it stands
//! for. The executors here: none, std scoped threads (1, 2, 4 and 8) and
//! executors that lose chunks; `p01-par`'s pool is held to the same executor
//! contract by its own tests, and proves the 15 scenarios there.
#![cfg(all(feature = "threads", feature = "test-air"))]

use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use p01_compact_v2::ntt::{self, LdePlan};
use p01_compact_v2::par::{self, chunk_len, map_range, smallest, Executor, GRIND_CHUNK, MAX_CHUNKS};
use p01_compact_v2::prover::Csprng;
use p01_compact_v2::test_air::HashDrbg;
use p01_compact_v2::{par_for, par_map, par_map_slice, par_or, Ext, Felt};
use p01_transcript_v2::{Error as TsError, Params, Sha256, Sha2Backend as H, StarkTranscript};

const THREADS: [usize; 4] = [1, 2, 4, 8];

/// Run `f` with no executor, then on 1, 2, 4 and 8 scoped threads: `f` is
/// handed a label for its messages.
fn under_every_executor(f: impl Fn(&str)) {
    f("no executor");
    for t in THREADS {
        par::take_fallbacks();
        par::with_executor(par::scoped_executor(t), || f(&format!("{t} scoped threads")));
        assert_eq!(par::take_fallbacks(), 0, "{t} threads: no stage ran twice");
    }
    // The chunks in descending order, on the caller: neither the join nor the search may lean on the order of execution.
    let descending: Executor = Arc::new(|chunks: usize, task: &(dyn Fn(usize) + Sync)| {
        (0..chunks).rev().for_each(task);
        true
    });
    par::with_executor(descending, || f("descending order"));
}

fn felts(tag: &str, n: usize) -> Vec<Felt> {
    let mut v = vec![Felt::ZERO; n];
    HashDrbg::new(H::hashv(&[b"par-test", tag.as_bytes()])).fill_felts(&mut v);
    v
}

fn exts(tag: &str, n: usize) -> Vec<Ext> {
    felts(tag, 4 * n).chunks_exact(4).map(|c| Ext::new(c[0], c[1], c[2], c[3])).collect()
}

#[test]
fn the_cut_covers_every_index_once_in_at_most_64_chunks() {
    for grain in [0usize, 1, 7, 64, 256, 1_000] {
        for n in (0..=1_500).chain([4_096, 65_536, 131_072, 131_073]) {
            let len = chunk_len(n, grain);
            assert!(len >= grain.max(1), "n {n} grain {grain}");
            let chunks = n.div_ceil(len);
            assert!(chunks <= MAX_CHUNKS, "n {n} grain {grain}: {chunks} chunks");
            if n > 0 {
                assert!((chunks - 1) * len < n && chunks * len >= n, "n {n} grain {grain}");
            }
            // The cut wastes no chunk: a shorter chunk would need more than 64, or go under the grain.
            assert!(len == grain.max(1) || (len - 1) * MAX_CHUNKS < n, "n {n} grain {grain}");
        }
    }
    assert_eq!(chunk_len(65_536, 64), 1_024);
    assert_eq!(chunk_len(61, 1), 1);
    assert_eq!(chunk_len(100, 256), 256);
}

#[test]
fn a_mapped_range_is_the_sequential_one_and_no_chunk_overlaps() {
    under_every_executor(|label| {
        for grain in [1usize, 7, 64, 256] {
            for start in [0usize, 5] {
                for n in [0usize, 1, 2, 63, 64, 65, 127, 128, 129, 1_000, 4_097, 20_000] {
                    let seen: Vec<AtomicUsize> = (0..n).map(|_| AtomicUsize::new(0)).collect();
                    let ranges = Mutex::new(Vec::new());
                    let got = map_range(start..start + n, grain, &|r| {
                        ranges.lock().unwrap().push(r.clone());
                        r.map(|i| {
                            seen[i - start].fetch_add(1, Ordering::Relaxed);
                            (i as u64) * 3 + 1
                        })
                        .collect()
                    });
                    let want: Vec<u64> = (start..start + n).map(|i| (i as u64) * 3 + 1).collect();
                    assert_eq!(got, want, "{label}: n {n} grain {grain} start {start}");
                    assert!(seen.iter().all(|s| s.load(Ordering::Relaxed) == 1), "{label}: every index once");
                    let mut r = ranges.into_inner().unwrap();
                    r.sort_by_key(|x| x.start);
                    let len = chunk_len(n, grain);
                    for (k, x) in r.iter().enumerate() {
                        assert_eq!(x.start, start + k * len, "{label}: chunk {k} starts where the cut says");
                        assert_eq!(x.end, (start + (k + 1) * len).min(start + n), "{label}: chunk {k} ends there");
                    }
                }
            }
        }
    });
}

#[test]
fn the_macros_give_the_plain_loops_values() {
    let xs = felts("xs", 3_001);
    let step = xs[0];
    under_every_executor(|label| {
        for n in [0usize, 1, 5, 63, 64, 65, 300, 3_001] {
            // par_map! with a scratch buffer the closure overwrites at every index.
            let mut scratch = vec![0u64; 3];
            let got: Vec<u64> = par_map!(grain 1; [scratch] 0..n =>
                |i| {
                    scratch[0] = i as u64;
                    scratch[1] = scratch[0] * scratch[0];
                    scratch[1] + scratch[2]
                }
            );
            let want: Vec<u64> = (0..n as u64).map(|i| i * i).collect();
            assert_eq!(got, want, "{label}: par_map n {n}");

            // par_map_slice!.
            let got: Vec<Felt> = par_map_slice!(grain 1; [] xs[..n] => |&x| x * x + Felt::ONE);
            let want: Vec<Felt> = xs[..n].iter().map(|&x| x * x + Felt::ONE).collect();
            assert_eq!(got, want, "{label}: par_map_slice n {n}");

            // par_for! with a variable carried from one index to the next and a scratch array.
            let mut acc = xs[1];
            let mut cur = [Felt::ZERO; 2];
            let mut out = Vec::with_capacity(n);
            par_for!(grain 1; [acc = |start: usize| acc * step.exp(start as u64), cur] out; for i in 0..n {
                cur[0] = xs[i];
                cur[1] = cur[0] + acc;
                out.push(cur[1] * acc);
                acc *= step;
            });
            let mut a = xs[1];
            let mut want = Vec::with_capacity(n);
            for x in &xs[..n] {
                want.push((*x + a) * a);
                a *= step;
            }
            assert_eq!(out, want, "{label}: par_for n {n}");
        }
        // The threaded build takes the second arm.
        assert_eq!(par_or!(1, 2), 2);
    });
}

/// An executor that reports a lost chunk after running `pattern(k)` of the chunks.
fn lossy(pattern: fn(usize) -> bool, calls: Arc<AtomicU32>) -> Executor {
    Arc::new(move |chunks, task| {
        calls.fetch_add(1, Ordering::Relaxed);
        for k in (0..chunks).filter(|k| pattern(*k)) {
            task(k);
        }
        false
    })
}

#[test]
fn a_stage_whose_executor_loses_a_chunk_runs_again_whole_on_the_caller() {
    let v = exts("lossy", 5_000);
    for (name, pattern) in
        [("none", (|_| false) as fn(usize) -> bool), ("every other", |k| k % 2 == 0), ("all but one", |k| k != 7), ("all", |_| true)]
    {
        let calls = Arc::new(AtomicU32::new(0));
        par::take_fallbacks();
        par::with_executor(lossy(pattern, calls.clone()), || {
            let got: Vec<Ext> = par_map!(grain 1; [] 0..v.len() => |i| v[i] * v[i]);
            let want: Vec<Ext> = v.iter().map(|x| *x * *x).collect();
            assert_eq!(got, want, "{name}");
            assert_eq!(par::batch_inverse_ext(&v), ntt::batch_inverse_ext(&v), "{name}");
            assert_eq!(smallest(&|n| n == 70_001), Some(70_001), "{name}");
        });
        // One job per stage; the search took two rounds.
        assert_eq!(calls.load(Ordering::Relaxed), 4, "{name}: jobs handed to the executor");
        assert_eq!(par::take_fallbacks(), 4, "{name}: each ran again on the caller");
        assert_eq!(par::take_fallbacks(), 0, "the count is taken");
    }
}

#[test]
fn the_executor_is_absent_inside_a_chunk_and_back_after_the_proof_scope() {
    assert!(!par::has_executor());
    let inner_calls = Arc::new(AtomicU32::new(0));
    par::with_executor(par::scoped_executor(4), || {
        assert!(par::has_executor());
        let got: Vec<Vec<usize>> = par_map!(grain 1; [] 0..16 =>
            |i| {
                // A stage inside a chunk runs in place, on the caller's chunks as on a worker's.
                assert!(!par::has_executor());
                par_map!(grain 1; [] 0..i => |j| j + i)
            }
        );
        assert_eq!(got[5], [5, 6, 7, 8, 9]);
        assert!(par::has_executor(), "back after the job");
        // A scope inside a scope puts the outer executor back.
        par::with_executor(lossy(|_| true, inner_calls.clone()), || {
            let _: Vec<usize> = par_map!(grain 1; [] 0..8 => |i| i);
        });
        assert!(par::has_executor());
        let _: Vec<usize> = par_map!(grain 1; [] 0..64 => |i| i);
        assert_eq!(inner_calls.load(Ordering::Relaxed), 1, "the inner executor served its scope only");
    });
    assert!(!par::has_executor());
    assert_eq!(par::take_fallbacks(), 1, "the lossy inner stage");
}

/// The answer is the least accepted nonce and every nonce below it was tested.
#[test]
fn the_search_returns_the_least_accepted_nonce_and_skips_none_below_it() {
    let round = MAX_CHUNKS as u64 * GRIND_CHUNK;
    let sets: Vec<Vec<u64>> = vec![
        vec![0],
        vec![1],
        vec![GRIND_CHUNK - 1],
        vec![GRIND_CHUNK],
        vec![GRIND_CHUNK + 1, GRIND_CHUNK * 3],
        vec![round - 1],
        vec![round],
        vec![round + 5, round + 4],
        vec![3 * round + 17, 3 * round + GRIND_CHUNK * 9, 3 * round + GRIND_CHUNK * 63 + 1],
        // Several accepted nonces in one round, the least in the last chunk but one.
        vec![GRIND_CHUNK * 62 + 1_000, GRIND_CHUNK * 63, GRIND_CHUNK * 63 + 1_023],
        // The least is the last nonce of a chunk, the next the first of the following chunk.
        vec![GRIND_CHUNK * 5 - 1, GRIND_CHUNK * 5],
    ];
    under_every_executor(|label| {
        for set in &sets {
            let least = *set.iter().min().unwrap();
            let tested: Vec<AtomicU32> = (0..=least).map(|_| AtomicU32::new(0)).collect();
            let got = smallest(&|n| {
                if n <= least {
                    tested[n as usize].fetch_add(1, Ordering::Relaxed);
                }
                set.contains(&n)
            });
            assert_eq!(got, Some(least), "{label}: {set:?}");
            let missed = tested.iter().filter(|t| t.load(Ordering::Relaxed) == 0).count();
            assert_eq!(missed, 0, "{label}: {set:?}: every nonce up to the answer was tested");
        }
    });
}

/// A transcript at its grinding step, with `bits` of work asked.
fn at_grinding(tag: u64, bits: u8) -> StarkTranscript<H> {
    let p = Params {
        commitment_bytes: 32,
        num_composition_coeffs: 1,
        num_ood_evals: 1,
        num_deep_coeffs: 1,
        num_fri_layers: 1,
        fri_final_poly_len: 1,
        grinding_bits: bits,
        num_queries: 2,
        lde_domain_size: 64,
    };
    let digest = H::hashv(&[b"par-grind", &tag.to_le_bytes()]);
    let mut ts = StarkTranscript::<H>::new(&digest, p).unwrap();
    let mut one = [Ext::ZERO; 1];
    ts.commit_trace(&[1u8; 32]).unwrap();
    ts.draw_composition_coeffs(&mut one).unwrap();
    ts.commit_quotient(&[2u8; 32]).unwrap();
    ts.draw_ood_point().unwrap();
    ts.absorb_ood_evals(&[0u8; 32]).unwrap();
    ts.draw_deep_coeffs(&mut one).unwrap();
    ts.commit_fri_layer(&[3u8; 32]).unwrap();
    ts.draw_fri_fold().unwrap();
    ts.absorb_fri_final_poly(&[0u8; 32]).unwrap();
    ts
}

#[test]
fn the_threaded_grind_finds_the_transcripts_nonce_and_leaves_its_state() {
    under_every_executor(|label| {
        // 13 bits: about 8,192 tries, so some searches cross chunks; 18 bits: some cross rounds.
        for (bits, cases) in [(0u8, 3u64), (1, 20), (8, 40), (13, 40), (18, 6)] {
            for tag in 0..cases {
                let mut a = at_grinding(tag, bits);
                let mut b = at_grinding(tag, bits);
                let want = a.grind().unwrap();
                let got = par::grind(&mut b).unwrap();
                assert_eq!(got, want, "{label}: bits {bits} tag {tag}");
                assert_eq!(b.state(), a.state(), "{label}: the state after the nonce");
                let mut pa = [0u64; 2];
                let mut pb = [0u64; 2];
                a.draw_query_positions(&mut pa).unwrap();
                b.draw_query_positions(&mut pb).unwrap();
                assert_eq!(pb, pa, "{label}: the positions drawn after it");
            }
        }
    });
    // Out of order, the search is not started and the transcript does not move.
    let digest = H::hashv(&[b"par-grind-order"]);
    let p = *at_grinding(0, 8).params();
    let mut ts = StarkTranscript::<H>::new(&digest, p).unwrap();
    let before = ts.state();
    assert!(matches!(par::grind(&mut ts), Err(TsError::OutOfOrder { .. })));
    assert!(matches!(ts.grind_by(|_| panic!("no search out of order")), Err(TsError::OutOfOrder { .. })));
    assert_eq!(ts.state(), before);
    // A search that returns a nonce the transcript refuses moves nothing either.
    let mut ts = at_grinding(1, 16);
    let before = ts.state();
    let bad = (0u64..).find(|n| !p01_transcript_v2::Transcript::<H>::pow_ok_at(&before, 16, *n)).unwrap();
    assert!(matches!(ts.grind_by(|_| Some(bad)), Err(TsError::PowRejected)));
    assert_eq!(ts.state(), before);
    assert!(matches!(ts.grind_by(|_| None), Err(TsError::PowRejected)));
    // The test handed to the search is the transcript's own.
    let mut ts = at_grinding(2, 10);
    let state = ts.state();
    ts.grind_by(|ok| {
        for n in 0..5_000u64 {
            assert_eq!(ok(n), p01_transcript_v2::Transcript::<H>::pow_ok_at(&state, 10, n));
        }
        smallest(ok)
    })
    .unwrap();
}

#[test]
fn the_coordinate_wise_transforms_are_the_extension_ones() {
    let plan = LdePlan::new(8, 13, Felt::from_u64_reduced(7));
    under_every_executor(|label| {
        for n in [0usize, 1, 3, 255, 256] {
            let c = exts("lde", n);
            assert_eq!(par::evaluate_ext(&plan, &c), plan.evaluate_ext(&c), "{label}: evaluate_ext of {n}");
        }
        for log in [0u32, 1, 6, 11] {
            let e = exts("interp", 1 << log);
            let shift = Felt::from_u64_reduced(7);
            assert_eq!(par::coset_interpolate_ext(&e, shift), ntt::coset_interpolate_ext(&e, shift), "{label}: 2^{log}");
        }
    });
}

#[test]
fn the_chunked_batch_inverse_is_the_sequential_one() {
    under_every_executor(|label| {
        for n in [0usize, 1, 255, 256, 257, 5_000, 16_384] {
            let v = exts("inv", n);
            assert_eq!(par::batch_inverse_ext(&v), ntt::batch_inverse_ext(&v), "{label}: n {n}");
            assert!(par::batch_inverse_ext(&v).is_some());
            // A zero anywhere gives None: first, last, and each side of a chunk border.
            let len = chunk_len(n, 256);
            for at in [0, n.saturating_sub(1), len.min(n.saturating_sub(1)), (len.saturating_sub(1)).min(n.saturating_sub(1))] {
                if n == 0 {
                    continue;
                }
                let mut z = v.clone();
                z[at] = Ext::ZERO;
                assert_eq!(par::batch_inverse_ext(&z), None, "{label}: n {n}, zero at {at}");
                assert_eq!(ntt::batch_inverse_ext(&z), None);
            }
        }
    });
}

#[test]
fn scoped_threads_run_every_chunk_once_on_as_many_threads_as_asked() {
    for threads in [0usize, 1, 2, 5] {
        let exec = par::scoped_executor(threads);
        let hits: Vec<AtomicUsize> = (0..200).map(|_| AtomicUsize::new(0)).collect();
        let ids = Mutex::new(std::collections::HashSet::new());
        let barrier = std::sync::Barrier::new(threads.max(1));
        assert!(exec(200, &|k| {
            if k < threads.max(1) {
                barrier.wait();
            }
            ids.lock().unwrap().insert(std::thread::current().id());
            hits[k].fetch_add(1, Ordering::Relaxed);
        }));
        assert!(hits.iter().all(|h| h.load(Ordering::Relaxed) == 1), "{threads} threads");
        assert_eq!(ids.lock().unwrap().len(), threads.max(1), "{threads} threads");
    }
}
