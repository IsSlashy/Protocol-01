//! Every byte of an honest proof is bound, and it is bound where SPEC.md §8
//! says (feature `test-air`):
//!
//! - magic, version, shape: `ProofView::new` refuses, so every check does;
//! - the statement salt: only phase 2 reads it (it recomputes the digest), so
//!   the fragments still pass and `finalize` refuses;
//! - every other header byte: every fragment replays it, so every fragment
//!   refuses;
//! - a byte of query q: the fragment that owns q refuses, and the other three
//!   still accept.
//!
//! In a release build every byte of the proof is flipped (one bit, the bit
//! index cycling with the offset). A debug build flips every 61st byte.

#![cfg(feature = "test-air")]

mod common;

use common::*;
use p01_compact_v2::layout::*;
use p01_compact_v2::params::*;
use p01_compact_v2::test_air::TestSpendAir;
use p01_compact_v2::verify::{finalize, verify_fragment, FragmentReceipt};
use p01_compact_v2::Error;
use p01_transcript_v2::Sha2Backend as H;

const STRIDE: usize = if cfg!(debug_assertions) { 61 } else { 1 };

fn flipped(proof: &[u8], off: usize) -> Vec<u8> {
    let mut t = proof.to_vec();
    t[off] ^= 1 << (off % 8);
    t
}

fn honest_receipts(digest: &[u8; 32], proof: &[u8]) -> [FragmentReceipt; NUM_FRAGMENTS] {
    core::array::from_fn(|f| verify_fragment::<H>(digest, proof, f).expect("honest fragment"))
}

#[test]
fn magic_version_and_shape_are_checked_before_anything_else() {
    let proof = spend_proof();
    let digest = spend_digest(proof);
    for off in 0..H_SALT {
        let t = flipped(proof, off);
        let e = verify_fragment::<H>(&digest, &t, 0).expect_err("a flipped magic, version or shape byte");
        assert!(matches!(e, Error::BadMagic | Error::BadVersion { .. } | Error::BadShape { .. }), "offset {off}: {e:?}");
    }
    assert!(matches!(verify_fragment::<H>(&digest, &proof[..PROOF_BYTES - 1], 0), Err(Error::WrongLength { .. })));
    let mut long = proof.to_vec();
    long.push(0);
    assert!(matches!(verify_fragment::<H>(&digest, &long, 0), Err(Error::WrongLength { .. })));
}

#[test]
fn the_statement_salt_is_bound_by_phase_2_only() {
    let proof = spend_proof();
    let digest = spend_digest(proof);
    let r = honest_receipts(&digest, proof);
    for off in H_SALT..H_TRACE_CAP {
        let t = flipped(proof, off);
        // The fragments take the digest as input and never read the salt ...
        assert!(verify_fragment::<H>(&digest, &t, off % NUM_FRAGMENTS).is_ok(), "offset {off}");
        // ... phase 2 recomputes the digest from it, and refuses.
        let res = finalize::<TestSpendAir, H>(&t, &spend_pi(1), &DEPLOYMENT, &SUBMITTER, &r);
        assert!(
            matches!(res, Err(Error::Receipts) | Err(Error::Transcript(p01_transcript_v2::Error::PowRejected))),
            "offset {off}: {res:?}"
        );
    }
}

#[test]
fn every_other_header_byte_is_replayed_by_every_fragment() {
    let proof = spend_proof();
    let digest = spend_digest(proof);
    let mut n = 0;
    for off in (H_TRACE_CAP..HEADER_BYTES).step_by(STRIDE) {
        let t = flipped(proof, off);
        // One fragment per byte (cycling), and all four on every 97th byte.
        let fragments: Vec<usize> = if off % 97 == 0 { (0..NUM_FRAGMENTS).collect() } else { vec![off % NUM_FRAGMENTS] };
        for f in fragments {
            assert!(verify_fragment::<H>(&digest, &t, f).is_err(), "header offset {off}, fragment {f}");
        }
        n += 1;
    }
    assert!(n >= (HEADER_BYTES - H_TRACE_CAP) / STRIDE);
}

fn query_bytes_of_fragment(f: usize) {
    let proof = spend_proof();
    let digest = spend_digest(proof);
    let (start, end) = fragment_range(f);
    let mut n = 0;
    for off in (start..end).step_by(STRIDE) {
        let t = flipped(proof, off);
        assert!(verify_fragment::<H>(&digest, &t, f).is_err(), "offset {off} (fragment {f})");
        n += 1;
    }
    assert!(n >= FRAGMENT_BYTES / STRIDE);
    // The other fragments do not read these bytes: one flip per query, at a
    // rotating field, leaves them accepting.
    for q in f * QUERIES_PER_FRAGMENT..(f + 1) * QUERIES_PER_FRAGMENT {
        let off = query_offset(q) + (q * 263) % QUERY_BYTES;
        let t = flipped(proof, off);
        for g in (0..NUM_FRAGMENTS).filter(|&g| g != f) {
            assert!(verify_fragment::<H>(&digest, &t, g).is_ok(), "offset {off} (query {q}) must not concern fragment {g}");
        }
    }
}

#[test]
fn every_byte_of_fragment_0_is_bound_by_fragment_0() {
    query_bytes_of_fragment(0);
}

#[test]
fn every_byte_of_fragment_1_is_bound_by_fragment_1() {
    query_bytes_of_fragment(1);
}

#[test]
fn every_byte_of_fragment_2_is_bound_by_fragment_2() {
    query_bytes_of_fragment(2);
}

#[test]
fn every_byte_of_fragment_3_is_bound_by_fragment_3() {
    query_bytes_of_fragment(3);
}

#[test]
fn queries_cannot_be_moved_or_borrowed() {
    let proof = spend_proof();
    let digest = spend_digest(proof);
    // Two queries of one fragment swapped.
    let mut t = proof.to_vec();
    let (a, b) = (query_offset(0), query_offset(1));
    let qa = proof[a..a + QUERY_BYTES].to_vec();
    t[a..a + QUERY_BYTES].copy_from_slice(&proof[b..b + QUERY_BYTES]);
    t[b..b + QUERY_BYTES].copy_from_slice(&qa);
    assert!(verify_fragment::<H>(&digest, &t, 0).is_err());
    // A query copied from another honest proof of the same statement.
    let other = prove_spend(1, 3).expect("honest");
    let mut t = proof.to_vec();
    let c = query_offset(20);
    t[c..c + QUERY_BYTES].copy_from_slice(&other[c..c + QUERY_BYTES]);
    assert!(verify_fragment::<H>(&digest, &t, 20 / QUERIES_PER_FRAGMENT).is_err());
    // The other proof's header with this proof's queries.
    let mut t = proof.to_vec();
    t[..HEADER_BYTES].copy_from_slice(&other[..HEADER_BYTES]);
    let other_digest = spend_digest(&other);
    for f in 0..NUM_FRAGMENTS {
        assert!(verify_fragment::<H>(&other_digest, &t, f).is_err(), "fragment {f}");
    }
}
