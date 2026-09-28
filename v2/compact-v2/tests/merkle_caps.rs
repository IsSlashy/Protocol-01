//! Merkle caps and salted leaves (SPEC.md §4), on the prover's own trees and
//! on honest proofs (feature `test-air`), for each proof shape.
#![cfg(feature = "test-air")]

#[macro_use]
mod each_shape;
mod common;

use common::*;
use p01_compact_v2::layout::*;
use p01_compact_v2::merkle::{leaf_hash, leaf_salt, node_hash, salted_leaf_hash, tree_id, verify_to_cap, CapTree};
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::prover::Csprng;
use p01_compact_v2::verify::replay_transcript;
use p01_compact_v2::Felt;
use p01_transcript_v2::{Sha256, Sha2Backend as H};

fn leaves(n: usize, tag: u8) -> Vec<[u8; 32]> {
    (0..n as u32).map(|i| H::hashv(&[&[tag], &i.to_le_bytes()])).collect()
}

/// The full tree, level by level, written without `CapTree`.
fn all_levels(mut level: Vec<[u8; 32]>) -> Vec<Vec<[u8; 32]>> {
    let mut out = vec![level.clone()];
    while level.len() > 1 {
        level = (0..level.len() / 2).map(|i| node_hash::<H>(&level[2 * i], &level[2 * i + 1])).collect();
        out.push(level.clone());
    }
    out
}

shape_tests!(
    the_cap_is_the_level_five_below_the_root,
    every_path_reaches_its_cap_node_and_nothing_else_does,
    the_salts_of_a_proof_are_the_documented_derivation_from_a_fresh_seed,
);

fn the_cap_is_the_level_five_below_the_root<S: Fixture>() {
    // The trace and quotient trees, then the four committed FRI layers.
    let mut trees = vec![(S::SPEC_LDE_SIZE / 2, S::SPEC_LAYER0_PATH_LEN)];
    for i in 1..=4 {
        trees.push((S::SPEC_LDE_SIZE >> (i + 1), S::SPEC_FRI_PATH_LENS[i - 1]));
    }
    for (n, path_len) in trees {
        let lv = leaves(n, n as u8);
        let tree = CapTree::build::<H>(lv.clone());
        let full = all_levels(lv);
        assert_eq!(full.len() - 1, n.trailing_zeros() as usize, "depth");
        // 32 cap nodes, 5 levels below the one root.
        assert_eq!(tree.cap().len(), CAP_NODES);
        assert_eq!(tree.cap(), &full[full.len() - 1 - CAP_HEIGHT as usize][..]);
        assert_eq!(tree.cap_bytes().len(), COMMITMENT_BYTES);
        assert_eq!(tree.path_len(), path_len);
        assert_eq!(tree.leaves(), n);
    }
    // The layout's path lengths are the trees'.
    assert_eq!(S::LAYER0_PATH_LEN, S::SPEC_LAYER0_PATH_LEN);
    assert_eq!([1, 2, 3, 4].map(fri_path_len::<S>), S::SPEC_FRI_PATH_LENS);
}

fn every_path_reaches_its_cap_node_and_nothing_else_does<S: Fixture>() {
    let lv = leaves(S::PAIR_LEAVES, 0xA5);
    let tree = CapTree::build::<H>(lv.clone());
    let cap = tree.cap_bytes();
    for j in (0..S::PAIR_LEAVES).step_by(37).chain([0, 1, S::PAIR_LEAVES - 1]) {
        let path = tree.path(j);
        assert_eq!(path.len(), S::PATH0_BYTES);
        assert!(verify_to_cap::<H>(lv[j], j, &path, &cap), "leaf {j}");
        // Another index, a changed sibling, a changed cap node, a short path.
        assert!(!verify_to_cap::<H>(lv[j], j ^ 1, &path, &cap));
        let mut bad = path.clone();
        let at = (j * 7) % bad.len();
        bad[at] ^= 0x80;
        assert!(!verify_to_cap::<H>(lv[j], j, &bad, &cap));
        let mut bad_cap = cap.clone();
        bad_cap[(j >> S::LAYER0_PATH_LEN) * 32] ^= 1;
        assert!(!verify_to_cap::<H>(lv[j], j, &path, &bad_cap));
        assert!(!verify_to_cap::<H>(lv[j], j, &path[..S::PATH0_BYTES - 32], &cap));
        assert!(!verify_to_cap::<H>(lv[j], j, &path[..S::PATH0_BYTES - 1], &cap));
    }
    // An index past the tree lands past the cap.
    assert!(!verify_to_cap::<H>(lv[0], S::PAIR_LEAVES, &tree.path(0), &cap));
}

fn the_salts_of_a_proof_are_the_documented_derivation_from_a_fresh_seed<S: Fixture>() {
    // Replay the deterministic source of the main proof (1, 0) in the draw
    // order the prover documents: the statement salt, the w_c × b mask rows,
    // R's 3 × n felts, the (k - 1) × h_p × 3 randomizer felts, the salt seed.
    let proof = S::main_proof();
    let mut rng = main_rng::<S>(1, 0);
    let mut statement_salt = [0u8; 32];
    rng.fill_bytes(&mut statement_salt);
    assert_eq!(&proof[H_SALT..H_SALT + 32], &statement_salt, "the header carries the statement salt");
    let drawn = t_draws::<S>().end;
    let mut skip = vec![Felt::ZERO; drawn];
    rng.fill_felts(&mut skip);
    assert_eq!(
        drawn,
        S::SPEC_CONSTRAINED_COLUMNS * S::SPEC_MASK_ROWS_MIN
            + MASK_COLUMNS * S::SPEC_TRACE_LEN
            + 3 * (QUOTIENT_SEGMENTS - 1) * S::SPEC_QUOTIENT_RANDOMIZER_LEN
    );
    let mut seed = [0u8; 32];
    rng.fill_bytes(&mut seed);

    let p = ProofView::<S>::new(proof).unwrap();
    let ch = replay_transcript::<S, H>(&main_digest::<S>(proof), &p).unwrap();
    let mut seen = std::collections::BTreeMap::new();
    for (q, &pos) in ch.positions.as_ref().iter().enumerate() {
        let j = pos as usize % S::PAIR_LEAVES;
        let qv = p.query(q);
        let ts = leaf_salt::<H>(&seed, tree_id::TRACE, j as u32);
        let qs = leaf_salt::<H>(&seed, tree_id::QUOTIENT, j as u32);
        assert_eq!(qv.trace_salt(), &ts, "query {q}: trace salt");
        assert_eq!(qv.quot_salt(), &qs, "query {q}: quotient salt");
        assert_ne!(ts, qs);
        // The salt is inside the leaf: without it (or with one bit changed) the
        // leaf does not reach the cap.
        let with_salt = salted_leaf_hash::<H>(tree_id::TRACE, qv.trace_salt(), qv.trace_lo_bytes(), qv.trace_hi_bytes());
        assert!(verify_to_cap::<H>(with_salt, j, qv.trace_path(), p.trace_cap()));
        let unsalted = leaf_hash::<H>(tree_id::TRACE, qv.trace_lo_bytes(), qv.trace_hi_bytes());
        assert!(!verify_to_cap::<H>(unsalted, j, qv.trace_path(), p.trace_cap()));
        let mut s2 = ts;
        s2[31] ^= 1;
        let bad = salted_leaf_hash::<H>(tree_id::TRACE, &s2, qv.trace_lo_bytes(), qv.trace_hi_bytes());
        assert!(!verify_to_cap::<H>(bad, j, qv.trace_path(), p.trace_cap()));
        let ql = salted_leaf_hash::<H>(tree_id::QUOTIENT, qv.quot_salt(), qv.quot_lo_bytes(), qv.quot_hi_bytes());
        assert!(verify_to_cap::<H>(ql, j, qv.quot_path(), p.quotient_cap()));
        // One salt per leaf: every opened pair index shows its own salt.
        if let Some(prev) = seen.insert(j, ts) {
            assert_eq!(prev, ts, "a repeated position opens the same leaf");
        }
    }
    let distinct: std::collections::BTreeSet<_> = seen.values().collect();
    assert_eq!(distinct.len(), seen.len(), "distinct leaves have distinct salts");
}
