//! Byte equality of the prover (lane prover, frontier run 2026-11-03, founder
//! decision D13): for the same witness and the same randomness, `prove` must
//! output the SAME proof bytes as the prover of commit 516b914e did. A change
//! to how the prover computes (NTT, composition, DEEP, Merkle trees, grinding,
//! threads) must keep every byte; a change to the proof format, the
//! transcript, the profile or the draw of the hiding randomness cannot pass.
//!
//! Covered: every scenario of `examples/vjs_timing.rs` (`common::contrasting`,
//! 15 witnesses) under two deterministic randomness sources each. The wasm
//! fixture (the payment through `prove_vjs_with`) is held to the same golden
//! file by `v2/wasm/tests/prover_bytes.rs`. The golden file and its format:
//! `tests/golden/mod.rs`. Re-recording (`P01_PROVER_BYTES_RECORD=<file>`) is
//! for a deliberate format change only, never to make a prover change pass.
#[path = "common/mod.rs"]
#[allow(unused_imports, dead_code)]
mod common;
mod golden;

use common::*;
use golden::{check, line, record, wasm_label, GOLDEN, SEEDS};
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::shape::Shape;

type S = ProfileV61;

/// Proving threads of the test: independent proofs, so the thread does not
/// change the bytes; 6 keep the memory (about 0.2 GB per proof) bounded.
const THREADS: usize = 6;

#[test]
fn every_scenario_proves_to_the_recorded_bytes() {
    let list = contrasting();
    assert_eq!(list.len(), 15, "the scenarios of vjs_timing");
    let jobs: Vec<(usize, String, &Scenario)> = list
        .iter()
        .flat_map(|(name, sc)| (0..SEEDS).map(move |k| (format!("{name}#{k}"), sc)))
        .enumerate()
        .map(|(i, (l, sc))| (i, l, sc))
        .collect();
    let mut lines: Vec<(usize, String)> = Vec::new();
    std::thread::scope(|s| {
        let handles: Vec<_> = (0..THREADS)
            .map(|t| {
                let mine: Vec<&(usize, String, &Scenario)> = jobs.iter().filter(|j| j.0 % THREADS == t).collect();
                s.spawn(move || {
                    mine.into_iter()
                        .map(|(i, label, sc)| {
                            let b = honest(sc);
                            let proof = prove_trace::<S>(&b.trace, &b.public, &mut rng(&format!("bytes-{label}")))
                                .expect("honest");
                            (*i, line(label, &proof))
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for h in handles {
            lines.extend(h.join().expect("a proving thread"));
        }
    });
    lines.sort();
    let lines: Vec<String> = lines.into_iter().map(|(_, l)| l).collect();
    if record(&lines) {
        return;
    }
    let errors: Vec<String> = lines.iter().filter_map(|l| check(l).err()).collect();
    assert!(errors.is_empty(), "{} of {} proofs differ:\n{}", errors.len(), lines.len(), errors.join("\n"));
}

#[test]
fn the_golden_file_covers_every_scenario_and_the_wasm_fixture() {
    let labels: Vec<&str> = GOLDEN.lines().map(|l| l.split('|').next().unwrap()).collect();
    let mut want: Vec<String> = contrasting().iter().flat_map(|(n, _)| (0..SEEDS).map(move |k| format!("{n}#{k}"))).collect();
    want.extend((0..SEEDS).map(wasm_label));
    for w in &want {
        assert!(labels.contains(&w.as_str()), "no golden line for {w}");
    }
    assert_eq!(labels.len(), want.len(), "one golden line per proof, no other");
    for l in GOLDEN.lines() {
        let f: Vec<&str> = l.split('|').collect();
        assert_eq!(f.len(), 3, "{l}");
        assert_eq!(f[1].len(), 64, "{l}");
        assert_eq!(f[2].split(',').count(), 8, "{l}");
    }
}

/// The check accepts the recorded proof and names the section where a changed
/// proof parts from it.
#[test]
fn the_check_names_the_first_differing_section() {
    let b = honest(&payment());
    let p0 = prove_trace::<S>(&b.trace, &b.public, &mut rng("bytes-payment#0")).expect("honest");
    assert_eq!(check(&line("payment#0", &p0)), Ok(()), "the recorded proof itself");
    let mut p1 = p0.clone();
    p1[S::H_POW_NONCE] ^= 1;
    let e = check(&line("payment#0", &p1)).unwrap_err();
    assert!(e.contains("Some(\"nonce\")"), "{e}");
    let mut p2 = p0;
    p2[S::PROOF_BYTES - 1] ^= 1;
    let e = check(&line("payment#0", &p2)).unwrap_err();
    assert!(e.contains("Some(\"queries\")"), "{e}");
}
