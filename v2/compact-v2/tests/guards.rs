//! The defensive guards of the fragment verifier, called directly (feature
//! `test-air`), on profile V61 (F_p^4; from D:/Protocol-01-circuits commit
//! 70da8ef2, run on the one shape lane ext4 keeps). The verifier's own callers never trip
//! them (they pass `fragment_queries` ranges and fixed-length slices from
//! `layout`), so no proof-level test reaches them:
//!
//! - `verify_queries` refuses a query range that is reversed, longer than
//!   MAX_QUERIES_PER_FRAGMENT or past the last query, on both inversion paths;
//! - `merkle::verify_to_cap` refuses a path whose length is not a whole number
//!   of nodes and a cap of the wrong length, where the honest walk accepts.
#![cfg(feature = "test-air")]

#[macro_use]
mod each_shape;
mod common;

use common::*;
use p01_compact_v2::deep::DeepPrecomp;
use p01_compact_v2::merkle::{node_hash, verify_to_cap};
use p01_compact_v2::params::{CAP_NODES, NODE_BYTES};
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::shape::fragment_queries;
use p01_compact_v2::verify::{replay_transcript_into, verify_queries, Scratch, MAX_QUERIES_PER_FRAGMENT};
use p01_compact_v2::Error;
use p01_transcript_v2::Sha2Backend as H;

shape_tests!(verify_queries_refuses_every_range_its_callers_never_pass);

fn verify_queries_refuses_every_range_its_callers_never_pass<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    let p = ProofView::<S>::new(proof).expect("view");
    let mut s = Scratch::<S>::zero();
    replay_transcript_into::<S, H>(&digest, &p, &mut s.ch).expect("replay");
    p.ood_frame_into(&mut s.frame).expect("ood frame");
    let pre = DeepPrecomp::new(s.ch.z, S::OMEGA_TRACE, &s.frame, &s.ch.deep).expect("precompute");
    p.final_poly_into(&mut s.final_poly).expect("final polynomial");
    let q = S::NUM_QUERIES;
    for batch in [false, true] {
        let run = |a: usize, b: usize| verify_queries::<S, H>(&p, &s.ch, &pre, &s.final_poly, a, b, batch);
        // Control: every fragment's own range.
        for f in 0..S::NUM_FRAGMENTS {
            let (a, b) = fragment_queries::<S>(f);
            assert_eq!(run(a, b), Ok(()), "fragment {f}, batch {batch}");
        }
        let refused = [
            (3, 2, "reversed"),
            (0, MAX_QUERIES_PER_FRAGMENT + 1, "longer than MAX_QUERIES_PER_FRAGMENT"),
            (q - 1, q + 1, "past the last query"),
            (q, q + 1, "starts at the end"),
        ];
        for (a, b, what) in refused {
            assert!(matches!(run(a, b), Err(Error::BadFragment { .. })), "{what} ({a}..{b}), batch {batch}");
        }
    }
}

#[test]
fn verify_to_cap_refuses_a_ragged_path_and_a_cap_of_the_wrong_length() {
    let leaf = [7u8; 32];
    let siblings: Vec<[u8; 32]> = (0..5u8).map(|k| [k + 1; 32]).collect();
    // Walk up by hand from pair index `index`: the cap node it ends on.
    let index = 0b10_1101_0110;
    let mut cur = leaf;
    let mut idx = index;
    for s in &siblings {
        cur = if idx & 1 == 0 { node_hash::<H>(&cur, s) } else { node_hash::<H>(s, &cur) };
        idx >>= 1;
    }
    assert!(idx < CAP_NODES);
    let mut cap = vec![0u8; CAP_NODES * NODE_BYTES];
    cap[idx * NODE_BYTES..(idx + 1) * NODE_BYTES].copy_from_slice(&cur);
    let path: Vec<u8> = siblings.concat();
    assert!(verify_to_cap::<H>(leaf, index, &path, &cap), "control: the honest walk");

    let mut ragged = path.clone();
    ragged.push(0);
    assert!(!verify_to_cap::<H>(leaf, index, &ragged, &cap), "a path one byte past a whole node");
    let mut long_cap = cap.clone();
    long_cap.extend_from_slice(&[0u8; NODE_BYTES]);
    assert!(!verify_to_cap::<H>(leaf, index, &path, &long_cap), "a cap one node too long");
    assert!(!verify_to_cap::<H>(leaf, index, &path, &cap[..cap.len() - NODE_BYTES]), "a cap one node short");
}
