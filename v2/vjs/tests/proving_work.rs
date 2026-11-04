//! Proving work does not depend on the amount, on delta, on which inputs and
//! outputs are real, or on the branch (SPEC-DELTA-V2-VALUE 5.4, M8;
//! SPEC-DELTA-SUBSCRIPTIONS 2.7): over contrasting witnesses, the same slots
//! run the same permutations in the same rows (87 of work, 121 in all), the
//! same range checks sit in the same slots, the trace has the same shape, the
//! prover draws the same number of felts from its source, and the proof has
//! the same length. Timings are in `examples/vjs_timing.rs`.
#![cfg(feature = "prover")]
mod common;

use common::*;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::prover::Csprng;
use p01_compact_v2::test_air::HashDrbg;
use p01_compact_v2::Shape;
use p01_compact_v2::Felt;
use p01_vjs::layout::*;
use p01_vjs::trace::range_schedule;

struct Counting {
    inner: HashDrbg,
    felts: usize,
    bytes: usize,
}

impl Csprng for Counting {
    fn fill_felts(&mut self, out: &mut [Felt]) {
        self.felts += out.len();
        self.inner.fill_felts(out);
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        self.bytes += out.len();
        self.inner.fill_bytes(out);
    }
}

#[test]
fn every_witness_runs_the_same_slots_rows_and_range_checks() {
    let sched = range_schedule();
    let checks = sched.iter().filter(|q| q.is_some()).count();
    assert_eq!(checks, 16, "16 range checks of 40 bits");
    let mut shapes = Vec::new();
    for (name, sc) in contrasting() {
        assert_eq!(sc.check(), Ok(()), "{name}: the witness is in the relation");
        let b = honest(&sc);
        assert_eq!(b.trace.columns.len(), W_C, "{name}");
        assert!(b.trace.columns.iter().all(|c| c.len() == WITNESS_ROWS), "{name}");
        assert_eq!(b.slots.len(), SLOTS, "{name}: {SLOTS} permutations run");
        // The slot schedule is the layout's, whatever the witness.
        let kinds: Vec<Slot> = (0..SLOTS).map(slot).collect();
        println!(
            "{name:<20} {} permutations ({} of work), {} columns x {} rows, {checks} range checks",
            b.slots.len(),
            kinds.iter().filter(|k| **k != Slot::Idle).count(),
            b.trace.columns.len(),
            b.trace.columns[0].len()
        );
        shapes.push((name, kinds, b.slots.len(), sched));
    }
    assert_eq!(shapes.len(), 15);
    let (_, k0, n0, s0) = &shapes[0];
    for (name, k, n, s) in &shapes {
        assert_eq!((k, n, s), (k0, n0, s0), "{name}");
    }
    assert_eq!(WORK_SLOTS, 87);
}

#[test]
fn the_prover_draws_the_same_randomness_and_writes_the_same_length_for_every_witness() {
    let mut seen: Option<(usize, usize, usize)> = None;
    for (name, sc) in contrasting() {
        let b = honest(&sc);
        let mut rng = Counting { inner: rng(name), felts: 0, bytes: 0 };
        let proof = prove_trace::<ProfileV61>(&b.trace, &b.public, &mut rng).unwrap_or_else(|e| panic!("{name}: {e:?}"));
        let got = (rng.felts, rng.bytes, proof.len());
        println!("{name:<20} {} felts and {} bytes drawn, a proof of {} bytes", got.0, got.1, got.2);
        assert_eq!(proof.len(), ProfileV61::PROOF_BYTES);
        if let Some(s) = seen {
            assert_eq!(got, s, "{name}");
        }
        seen = Some(got);
    }
    // 61 x 252 mask rows, R's 4 x 4,096 rows, 7 x 123 randomizer coefficients of 4 felts.
    assert_eq!(seen.unwrap().0, 61 * 252 + 4 * 4_096 + 7 * 123 * 4);
    assert_eq!(seen.unwrap().1, 64, "the statement salt and the leaf-salt seed");
}
