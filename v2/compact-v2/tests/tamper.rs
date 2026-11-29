//! Every byte of an honest proof is bound, and it is bound where SPEC.md §8
//! says (feature `test-air`), on each proof shape:
//!
//! - magic, version, shape: `ProofView::new` refuses, so every check does;
//! - the statement salt: only phase 2 reads it (it recomputes the digest), so
//!   the fragments still pass and `finalize` refuses;
//! - every other header byte: every fragment replays it, so every fragment
//!   refuses;
//! - a byte of query q: the fragment that owns q refuses, and every other
//!   fragment still accepts.
//!
//! In a release build every byte of the proof is flipped (one bit, the bit
//! index cycling with the offset). A debug build flips every 61st byte.
#![cfg(feature = "test-air")]

#[macro_use]
mod each_shape;
mod common;

use common::*;
use p01_compact_v2::layout::*;
use p01_compact_v2::shape::{fragment_queries, FixedArray};
use p01_compact_v2::verify::{finalize, verify_fragment, verify_proof, FragmentReceipt};
use p01_compact_v2::{Error, Shape};
use p01_transcript_v2::Sha2Backend as H;

const STRIDE: usize = if cfg!(debug_assertions) { 61 } else { 1 };

fn flipped(proof: &[u8], off: usize) -> Vec<u8> {
    let mut t = proof.to_vec();
    t[off] ^= 1 << (off % 8);
    t
}

fn honest_receipts<S: Shape>(digest: &[u8; 32], proof: &[u8]) -> S::Receipts {
    let mut r = S::Receipts::filled(FragmentReceipt::EMPTY);
    for (f, rc) in r.as_mut().iter_mut().enumerate() {
        *rc = verify_fragment::<S, H>(digest, proof, f).expect("honest fragment");
    }
    r
}

shape_tests!(
    magic_version_and_shape_are_checked_before_anything_else,
    the_statement_salt_is_bound_by_phase_2_only,
    every_other_header_byte_is_replayed_by_every_fragment,
    every_byte_of_every_fragment_is_bound_by_that_fragment,
    queries_cannot_be_moved_or_borrowed,
    verify_proof_runs_every_fragment_to_the_last_query,
);

fn magic_version_and_shape_are_checked_before_anything_else<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    for off in 0..H_SALT {
        let t = flipped(proof, off);
        let e = verify_fragment::<S, H>(&digest, &t, 0).expect_err("a flipped magic, version or shape byte");
        assert!(matches!(e, Error::BadMagic | Error::BadVersion { .. } | Error::BadShape { .. }), "offset {off}: {e:?}");
    }
    assert!(matches!(verify_fragment::<S, H>(&digest, &proof[..S::PROOF_BYTES - 1], 0), Err(Error::WrongLength { .. })));
    let mut long = proof.to_vec();
    long.push(0);
    assert!(matches!(verify_fragment::<S, H>(&digest, &long, 0), Err(Error::WrongLength { .. })));
}

fn the_statement_salt_is_bound_by_phase_2_only<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    let r = honest_receipts::<S>(&digest, proof);
    for off in H_SALT..H_TRACE_CAP {
        let t = flipped(proof, off);
        // The fragments take the digest as input and never read the salt ...
        assert!(verify_fragment::<S, H>(&digest, &t, off % S::NUM_FRAGMENTS).is_ok(), "offset {off}");
        // ... phase 2 recomputes the digest from it, and refuses.
        let res = finalize::<S::Main, H>(&t, &S::main_pi(1), &DEPLOYMENT, &SUBMITTER, &r);
        assert!(
            matches!(res, Err(Error::Receipts) | Err(Error::Transcript(p01_transcript_v2::Error::PowRejected))),
            "offset {off}: {res:?}"
        );
    }
}

fn every_other_header_byte_is_replayed_by_every_fragment<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    let mut n = 0;
    for off in (H_TRACE_CAP..S::HEADER_BYTES).step_by(STRIDE) {
        let t = flipped(proof, off);
        // One fragment per byte (cycling), and all of them on every 97th byte.
        let fragments: Vec<usize> =
            if off % 97 == 0 { (0..S::NUM_FRAGMENTS).collect() } else { vec![off % S::NUM_FRAGMENTS] };
        for f in fragments {
            assert!(verify_fragment::<S, H>(&digest, &t, f).is_err(), "header offset {off}, fragment {f}");
        }
        n += 1;
    }
    assert!(n >= (S::HEADER_BYTES - H_TRACE_CAP) / STRIDE);
}

fn query_bytes_of_fragment<S: Fixture>(f: usize) {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    let (start, end) = fragment_range::<S>(f);
    let mut n = 0;
    for off in (start..end).step_by(STRIDE) {
        let t = flipped(proof, off);
        assert!(verify_fragment::<S, H>(&digest, &t, f).is_err(), "offset {off} (fragment {f})");
        n += 1;
    }
    assert!(n >= (end - start) / STRIDE);
    // The other fragments do not read these bytes: one flip per query, at a
    // rotating field, leaves them accepting.
    let (first_q, end_q) = fragment_queries::<S>(f);
    for q in first_q..end_q {
        let off = query_offset::<S>(q) + (q * 263) % S::QUERY_BYTES;
        let t = flipped(proof, off);
        for g in (0..S::NUM_FRAGMENTS).filter(|&g| g != f) {
            assert!(verify_fragment::<S, H>(&digest, &t, g).is_ok(), "offset {off} (query {q}) must not concern fragment {g}");
        }
    }
}

/// Every fragment's bytes, each fragment on its own thread (the committed WP4
/// file had one test per fragment of the four of profile R, since removed).
fn every_byte_of_every_fragment_is_bound_by_that_fragment<S: Fixture>() {
    S::main_proof();
    std::thread::scope(|s| {
        for f in 0..S::NUM_FRAGMENTS {
            s.spawn(move || query_bytes_of_fragment::<S>(f));
        }
    });
}

fn queries_cannot_be_moved_or_borrowed<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    // Two queries of one fragment swapped.
    let mut t = proof.to_vec();
    let (a, b) = (query_offset::<S>(0), query_offset::<S>(1));
    let qa = proof[a..a + S::QUERY_BYTES].to_vec();
    t[a..a + S::QUERY_BYTES].copy_from_slice(&proof[b..b + S::QUERY_BYTES]);
    t[b..b + S::QUERY_BYTES].copy_from_slice(&qa);
    assert!(verify_fragment::<S, H>(&digest, &t, 0).is_err());
    // A query copied from another honest proof of the same statement.
    let other = prove_main::<S>(1, 3).expect("honest");
    let mut t = proof.to_vec();
    let c = query_offset::<S>(20);
    t[c..c + S::QUERY_BYTES].copy_from_slice(&other[c..c + S::QUERY_BYTES]);
    assert!(verify_fragment::<S, H>(&digest, &t, 20 / S::QUERIES_PER_FRAGMENT).is_err());
    // The other proof's header with this proof's queries.
    let mut t = proof.to_vec();
    t[..S::HEADER_BYTES].copy_from_slice(&other[..S::HEADER_BYTES]);
    let other_digest = main_digest::<S>(&other);
    for f in 0..S::NUM_FRAGMENTS {
        assert!(verify_fragment::<S, H>(&other_digest, &t, f).is_err(), "fragment {f}");
    }
}

/// `verify_proof`, the one-call verifier, runs every fragment: a flip in the
/// last query (owned by the last fragment) is refused by it, and so is a flip
/// in the last query of every other fragment.
fn verify_proof_runs_every_fragment_to_the_last_query<S: Fixture>() {
    let proof = S::main_proof();
    let pi = S::main_pi(1);
    assert!(verify_proof::<S::Main, H>(proof, &pi, &DEPLOYMENT, &SUBMITTER).is_ok());
    for f in 0..S::NUM_FRAGMENTS {
        let last_q = fragment_queries::<S>(f).1 - 1;
        for rel in [0, S::Q_QUOT_LO + 5, S::QUERY_BYTES - 1] {
            let off = query_offset::<S>(last_q) + rel;
            let t = flipped(proof, off);
            assert!(verify_proof::<S::Main, H>(&t, &pi, &DEPLOYMENT, &SUBMITTER).is_err(), "fragment {f}, offset {off}");
        }
    }
}
