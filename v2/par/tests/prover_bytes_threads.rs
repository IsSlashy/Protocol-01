//! Byte equality of the threaded prover (founder decision D22): on this
//! crate's pool of 1, 2, 4 and 8 threads, every scenario of
//! `v2/vjs/tests/prover_bytes.rs` under its two randomness sources proves to
//! the SAME bytes as the single-thread prover, the golden lines recorded on
//! 516b914e: the grinding nonce, every commitment and every opened value.
//! The plain build is held to the same lines by that test, so a threaded
//! proof cannot be told from a single-thread one by its bytes. (The test
//! lives here, with the vjs fixtures included by path: see Cargo.toml.)
//!
//! Also here: the pool's workers do take part (a pool whose caller did all
//! the work would pass the byte check for nothing); a pool that loses chunks
//! in the middle of a proof still gives the golden bytes, because the stage
//! runs again on the proving thread; and a refused witness is refused the
//! same way under threads.
#[path = "../../vjs/tests/common/mod.rs"]
#[allow(unused_imports, dead_code)]
mod common;
#[path = "../../vjs/tests/golden/mod.rs"]
mod golden;

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use common::*;
use golden::{check, line, SEEDS};
use p01_compact_v2::par::{self, Executor};
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::prover::Csprng;
use p01_compact_v2::test_air::HashDrbg;
use p01_compact_v2::Error;

type S = ProfileV61;

const THREADS: [usize; 4] = [1, 2, 4, 8];

/// The 30 labelled proofs of `tests/prover_bytes.rs`, proved one after the
/// other under `exec`; the lines that differ from the golden file.
fn differing_lines(exec: &Executor) -> Vec<String> {
    let list = contrasting();
    assert_eq!(list.len(), 15, "the scenarios of vjs_timing");
    let mut errors = Vec::new();
    for (name, sc) in &list {
        let b = honest(sc);
        for k in 0..SEEDS {
            let label = format!("{name}#{k}");
            let proof = par::with_executor(exec.clone(), || prove_trace::<S>(&b.trace, &b.public, &mut rng(&format!("bytes-{label}"))))
                .expect("honest");
            if let Err(e) = check(&line(&label, &proof)) {
                errors.push(e);
            }
        }
    }
    errors
}

fn every_scenario_proves_to_the_recorded_bytes_on(threads: usize) {
    let pool = p01_par::Threads::new(threads).unwrap();
    assert_eq!(pool.pool().joined(), threads - 1);
    par::take_fallbacks();
    let errors = differing_lines(&pool.pool().executor());
    assert!(errors.is_empty(), "{threads} threads: {} of 30 proofs differ:\n{}", errors.len(), errors.join("\n"));
    assert_eq!(par::take_fallbacks(), 0, "{threads} threads: no stage ran twice");
    if threads > 1 {
        assert!(pool.pool().chunks_by_workers() > 1_000, "{threads} threads: the workers took part");
    } else {
        assert_eq!(pool.pool().chunks_by_workers(), 0);
    }
    assert_eq!(pool.pool().dead(), 0);
}

#[test]
fn every_scenario_proves_to_the_recorded_bytes_on_1_thread() {
    every_scenario_proves_to_the_recorded_bytes_on(THREADS[0]);
}

#[test]
fn every_scenario_proves_to_the_recorded_bytes_on_2_threads() {
    every_scenario_proves_to_the_recorded_bytes_on(THREADS[1]);
}

#[test]
fn every_scenario_proves_to_the_recorded_bytes_on_4_threads() {
    every_scenario_proves_to_the_recorded_bytes_on(THREADS[2]);
}

#[test]
fn every_scenario_proves_to_the_recorded_bytes_on_8_threads() {
    every_scenario_proves_to_the_recorded_bytes_on(THREADS[3]);
}

/// The parallel stages of the payment's proof under source 1, counted through
/// an executor that only counts. (The count depends on the source: the
/// grinding search takes one stage per round of nonces.)
fn stages_of_a_proof() -> u32 {
    let jobs = Arc::new(AtomicU32::new(0));
    let j = jobs.clone();
    let pool = p01_par::Threads::new(2).unwrap();
    let inner = pool.pool().executor();
    let exec: Executor = Arc::new(move |chunks, task| {
        j.fetch_add(1, Ordering::Relaxed);
        inner(chunks, task)
    });
    let b = honest(&payment());
    let proof = par::with_executor(exec, || prove_trace::<S>(&b.trace, &b.public, &mut rng("bytes-payment#1"))).expect("honest");
    assert_eq!(check(&line("payment#1", &proof)), Ok(()));
    jobs.load(Ordering::Relaxed)
}

/// A pool thread that dies costs time, never a byte: whichever stage loses
/// chunks, and however many of its chunks had run, the proof is the golden
/// one, and the proving thread knows a stage ran twice.
#[test]
fn a_proof_whose_executor_loses_chunks_at_any_stage_has_the_recorded_bytes() {
    let stages = stages_of_a_proof();
    assert!(stages >= 20, "a proof has many parallel stages, counted {stages}");
    let b = honest(&payment());
    let pool = p01_par::Threads::new(4).unwrap();
    // Every stage in turn loses chunks; then all of them at once.
    for failing in (0..stages).map(Some).chain([None]) {
        let seen = Arc::new(AtomicU32::new(0));
        let (inner, s) = (pool.pool().executor(), seen.clone());
        let exec: Executor = Arc::new(move |chunks, task| {
            let job = s.fetch_add(1, Ordering::Relaxed);
            if failing.is_some_and(|f| f != job) {
                return inner(chunks, task);
            }
            // Half of the chunks run (on the pool), the other half never do.
            let half = chunks / 2;
            inner(half, task);
            false
        });
        par::take_fallbacks();
        let proof = par::with_executor(exec, || prove_trace::<S>(&b.trace, &b.public, &mut rng("bytes-payment#1"))).expect("honest");
        assert_eq!(check(&line("payment#1", &proof)), Ok(()), "stage {failing:?} lost chunks");
        let want = if failing.is_some() { 1 } else { stages };
        assert_eq!(par::take_fallbacks(), want, "stage {failing:?}: the stages that ran again");
        assert_eq!(seen.load(Ordering::Relaxed), stages, "the same stages whatever fails");
    }
}

/// The checks of the prover are on the proving thread and do not depend on
/// the executor: a witness that breaks a constraint is refused before any
/// draw, with the same error, and no stage starts.
#[test]
fn a_broken_witness_is_refused_the_same_way_under_threads() {
    let b = honest(&payment());
    let mut trace = p01_compact_v2::prover::Trace { columns: b.trace.columns.clone() };
    trace.columns[3][17] += p01_compact_v2::Felt::ONE;
    let serial = prove_trace::<S>(&trace, &b.public, &mut rng("refused"));
    assert!(matches!(serial, Err(Error::Air)));
    let jobs = Arc::new(AtomicU32::new(0));
    let j = jobs.clone();
    let exec: Executor = Arc::new(move |chunks, task| {
        j.fetch_add(1, Ordering::Relaxed);
        (0..chunks).for_each(task);
        true
    });
    let mut counted = Counting { inner: rng("refused"), felts: 0, bytes: 0 };
    let threaded = par::with_executor(exec, || prove_trace::<S>(&trace, &b.public, &mut counted));
    assert!(matches!(threaded, Err(Error::Air)));
    assert_eq!((counted.felts, counted.bytes), (0, 0), "nothing drawn");
    assert_eq!(jobs.load(Ordering::Relaxed), 0, "no stage started");
}

/// A source that counts what the prover draws from it.
struct Counting {
    inner: HashDrbg,
    felts: usize,
    bytes: usize,
}

impl Csprng for Counting {
    fn fill_felts(&mut self, out: &mut [p01_compact_v2::Felt]) {
        self.felts += out.len();
        self.inner.fill_felts(out);
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        self.bytes += out.len();
        self.inner.fill_bytes(out);
    }
}
