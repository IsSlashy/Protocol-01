//! The two layer-0 inversion paths of a fragment give the same verdict
//! (feature `test-air`), on profile V61 (F_p^4; from D:/Protocol-01-circuits
//! commit 70da8ef2, run on the one shape lane ext4 keeps). `verify_fragment` inverts each
//! DEEP denominator on its own (`batch = false`); the verifier-v2 program calls
//! `verify_fragment_in` with `batch = true` (one inversion per fragment,
//! `deep_at_inv`). Every other test of this crate goes through the first path,
//! so this one holds the second to it:
//!
//! - the honest proof: every fragment accepts on both paths with the same receipt;
//! - one bit flipped at an offset (every offset after the statement salt in a
//!   release build, every 61st in a debug build): the fragment that reads the
//!   byte gives the same result on both paths, the same receipt or the same error.
#![cfg(feature = "test-air")]

#[macro_use]
mod each_shape;
mod common;

use common::*;
use p01_compact_v2::layout::*;
use p01_compact_v2::verify::{verify_fragment_in, FragmentReceipt, Scratch};
use p01_compact_v2::{Error, Shape};
use p01_transcript_v2::Sha2Backend as H;

const STRIDE: usize = if cfg!(debug_assertions) { 61 } else { 1 };

fn both<S: Shape>(digest: &[u8; 32], proof: &[u8], f: usize) -> (Result<FragmentReceipt, Error>, Result<FragmentReceipt, Error>) {
    let one = verify_fragment_in::<S, H>(digest, proof, f, &mut Scratch::<S>::zero(), false);
    let batched = verify_fragment_in::<S, H>(digest, proof, f, &mut Scratch::<S>::zero(), true);
    (one, batched)
}

/// The fragment that reads the byte at `off`: its owner for a query byte, one
/// fragment per offset (cycling) for a header byte, which every fragment replays.
fn reader<S: Shape>(off: usize) -> usize {
    (0..S::NUM_FRAGMENTS)
        .find(|&f| (fragment_range::<S>(f).0..fragment_range::<S>(f).1).contains(&off))
        .unwrap_or(off % S::NUM_FRAGMENTS)
}

shape_tests!(the_honest_proof_gets_the_same_receipt_on_both_paths, every_flipped_byte_gets_the_same_verdict_on_both_paths);

fn the_honest_proof_gets_the_same_receipt_on_both_paths<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    for f in 0..S::NUM_FRAGMENTS {
        let (one, batched) = both::<S>(&digest, proof, f);
        let one = one.unwrap_or_else(|e| panic!("fragment {f}, one by one: {e:?}"));
        assert_eq!(batched, Ok(one), "fragment {f}");
    }
}

fn every_flipped_byte_gets_the_same_verdict_on_both_paths<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    let (mut refused, mut n) = (0, 0);
    for off in (H_TRACE_CAP..S::PROOF_BYTES).step_by(STRIDE) {
        let mut t = proof.to_vec();
        t[off] ^= 1 << (off % 8);
        let f = reader::<S>(off);
        let (one, batched) = both::<S>(&digest, &t, f);
        assert_eq!(one, batched, "offset {off}, fragment {f}");
        refused += one.is_err() as usize;
        n += 1;
    }
    assert!(n >= (S::PROOF_BYTES - H_TRACE_CAP) / STRIDE);
    // Every one of these bytes is bound (tests/tamper.rs): both paths refuse them all.
    assert_eq!(refused, n);
}
