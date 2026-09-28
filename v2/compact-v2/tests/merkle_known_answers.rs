//! Known answers for the commitments of SPEC.md §4, rebuilt from raw SHA-256
//! (feature `test-air`), on each proof shape.
//!
//! No leaf, salt, node, path or cap below comes from `p01_compact_v2::merkle`
//! or `CapTree`, and no tag, tree id, salt label or wire offset is taken from
//! the crate. Each one is the SHA-256 of one contiguous byte string that this
//! file assembles from the text of SPEC §4, with the offsets of SPEC §7
//! written as numbers (here, and per shape in `each_shape::Expect`):
//!
//! - salted leaf (trace, quotient) = H(0x00 ‖ tree_id ‖ salt ‖ lo ‖ hi):
//!   578 and 418 bytes hashed for profile R, 1,058 and 418 for profiles V48
//!   and V36;
//!   unsalted leaf (FRI layers 1 to 4) = H(0x00 ‖ tree_id ‖ lo ‖ hi), 50 bytes
//!   hashed; tree_id 0 = trace, 1 = quotient, 1 + i = FRI layer i; lo and hi
//!   are the wire encodings of the values at pair positions j and j + size/2;
//! - node = H(0x01 ‖ left ‖ right);
//! - the cap is the level 5 below the root, 32 nodes in index order; a path
//!   is the list of siblings from the leaf level up to the cap level,
//!   starting at the leaf level, and it ends on cap node j >> path_len;
//! - salt(tree, j) = H("P01/v2/leaf-salt" ‖ seed ‖ u8(tree_id) ‖ u32le(j)).
//!
//! The leaf format is the same for every shape (WP4b changes no rule of
//! SPEC §4); only the tree sizes, the row width and the offsets move (V36 has
//! V48's trees and offsets; its proof opens 36 queries instead of 48).
//!
//! The hash is `Sha2Backend` on one contiguous byte string, and
//! `the_hash_is_sha256_by_its_published_test_vectors` holds it to published
//! SHA-256 known answers: the three messages of FIPS 180-2 Appendix B ("abc",
//! the 448-bit message, one million "a") and the empty message. The values
//! inside the leaves come from the proof's own bytes and, for the leaves that
//! no query opens, from a replay of the proof's deterministic source in the
//! draw order of SPEC §6.4 step 2 (as `tests/randomness.rs` replays it),
//! through the crate's NTT, test AIR, DEEP and fold arithmetic, which other
//! tests pin. Every tree is rebuilt whole, so every cap node is compared, not
//! only the ones a query reaches, and every sibling of every opened path is
//! compared with the rebuilt tree.
//!
//! A change to one of these rules made in the prover and the verifier alike
//! keeps every round trip green, because both sides call the same function.
//! The gate of 2026-09-26 found two such changes that no test saw: a node tag
//! of 0x00 (N01) and the salt hashed after the values (N03). These tests are
//! red under both. WP6 hashes on chain from SPEC §4, and this file holds the
//! answers its code must reproduce. Each tree test also carries positive
//! controls: the same rebuild under a changed rule gives another cap, so a
//! comparison that could not see the rule would fail here.

#![cfg(feature = "test-air")]

#[macro_use]
mod each_shape;
mod common;

use std::sync::OnceLock;

use common::*;
use p01_compact_v2::deep::{deep_at, DeepPrecomp};
use p01_compact_v2::domain::SHIFT;
use p01_compact_v2::fri::fold_pair;
use p01_compact_v2::ntt;
use p01_compact_v2::params::{MASK_COLUMNS, QUOTIENT_SEGMENTS};
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::prover::{AirProver, Csprng, TraceLde};
use p01_compact_v2::shape::FixedArray;
use p01_compact_v2::test_air::test_witness_rows;
use p01_compact_v2::verify::replay_transcript;
use p01_compact_v2::{Ext3, Felt, ProfileR, ProfileV36, ProfileV48, Shape};
use p01_transcript_v2::{Sha256, Sha2Backend as H};

// ---- SPEC §4, as written there --------------------------------------------
const LEAF_TAG: u8 = 0x00;
const NODE_TAG: u8 = 0x01;
const TRACE_ID: u8 = 0;
const QUOTIENT_ID: u8 = 1;
/// The tree id of committed FRI layer `i` (1..=4): 2..=5.
const fn fri_id(i: usize) -> u8 {
    1 + i as u8
}
const SALT_LABEL: &[u8] = b"P01/v2/leaf-salt";
/// Levels between the cap and the root.
const CAP_HEIGHT: usize = 5;
const CAP_NODES: usize = 32;

// ---- SPEC §7, as written there (the shape-independent part) -----------------
const H_STATEMENT_SALT: usize = 8;
const H_TRACE_CAP: usize = 40;
const H_QUOTIENT_CAP: usize = 1_064;
const CAP_BYTES: usize = 1_024;
const Q_TRACE_LO: usize = 0;
const QROW_BYTES: usize = 192;

// ---- raw SHA-256 over the byte strings of SPEC §4 ---------------------------

/// SHA-256 of one contiguous byte string.
fn sha256(bytes: &[u8]) -> [u8; 32] {
    H::hashv(&[bytes])
}

/// H(0x00 ‖ tree_id ‖ salt ‖ lo ‖ hi).
fn salted_leaf_preimage(tree: u8, salt: &[u8], lo: &[u8], hi: &[u8]) -> Vec<u8> {
    [&[LEAF_TAG, tree][..], salt, lo, hi].concat()
}

fn salted_leaf(tree: u8, salt: &[u8], lo: &[u8], hi: &[u8]) -> [u8; 32] {
    sha256(&salted_leaf_preimage(tree, salt, lo, hi))
}

/// H(0x00 ‖ tree_id ‖ lo ‖ hi).
fn unsalted_leaf_preimage(tree: u8, lo: &[u8], hi: &[u8]) -> Vec<u8> {
    [&[LEAF_TAG, tree][..], lo, hi].concat()
}

fn unsalted_leaf(tree: u8, lo: &[u8], hi: &[u8]) -> [u8; 32] {
    sha256(&unsalted_leaf_preimage(tree, lo, hi))
}

/// H(0x01 ‖ left ‖ right).
fn node(left: &[u8], right: &[u8]) -> [u8; 32] {
    sha256(&[&[NODE_TAG][..], left, right].concat())
}

/// H("P01/v2/leaf-salt" ‖ seed ‖ u8(tree_id) ‖ u32le(j)).
fn salt(seed: &[u8; 32], tree: u8, j: usize) -> [u8; 32] {
    let index = u32::try_from(j).expect("a leaf index fits in 32 bits");
    sha256(&[SALT_LABEL, &seed[..], &[tree], &index.to_le_bytes()].concat())
}

/// Every level of the binary tree over `leaves`, level 0 = the leaves, up to
/// the root, with `node` joining two children.
fn levels_with(leaves: Vec<[u8; 32]>, node: impl Fn(&[u8], &[u8]) -> [u8; 32]) -> Vec<Vec<[u8; 32]>> {
    let mut out = vec![leaves];
    while out[out.len() - 1].len() > 1 {
        let next = out[out.len() - 1].chunks(2).map(|p| node(&p[0], &p[1])).collect();
        out.push(next);
    }
    out
}

fn levels(leaves: Vec<[u8; 32]>) -> Vec<Vec<[u8; 32]>> {
    levels_with(leaves, node)
}

/// The cap: the level CAP_HEIGHT below the root, its 32 nodes in index order.
fn cap_of(levels: &[Vec<[u8; 32]>]) -> Vec<u8> {
    let cap = &levels[levels.len() - 1 - CAP_HEIGHT];
    assert_eq!(cap.len(), CAP_NODES);
    cap.concat()
}

/// The opened path of leaf `j` against the rebuilt tree: the opened leaf is
/// leaf j, sibling k is the rebuilt node at level k beside the walk, and the
/// walk from the opened leaf, with the node of SPEC §4, ends on cap node
/// j >> path_len of the header's cap.
fn check_path(levels: &[Vec<[u8; 32]>], j: usize, leaf: [u8; 32], path: &[u8], header_cap: &[u8], what: &str) {
    let path_len = levels.len() - 1 - CAP_HEIGHT;
    assert_eq!(path.len(), 32 * path_len, "{what}: path length");
    assert!(leaf == levels[0][j], "{what}: the leaf hashed from the opened bytes is rebuilt leaf {j}");
    let mut cur = leaf;
    for (k, sib) in path.chunks(32).enumerate() {
        assert!(sib == levels[k][(j >> k) ^ 1], "{what}: sibling {k}, counted from the leaf level");
        cur = if (j >> k) & 1 == 0 { node(&cur, sib) } else { node(sib, &cur) };
    }
    let c = j >> path_len;
    assert!(cur[..] == header_cap[32 * c..32 * (c + 1)], "{what}: the walk ends on cap node {c}");
}

// ---- the proof and what was committed in it ---------------------------------

/// The honest main proof of `common` (witness 1, run 0), and what its trees
/// commit, rebuilt from a replay of its deterministic source.
struct Rebuild {
    proof: &'static [u8],
    /// The pair index of each query, j = position mod |D0|/2, in draw order.
    pairs: Vec<usize>,
    /// The leaf-salt seed, the last draw of `prove`.
    seed: [u8; 32],
    /// The trace-tree columns on D0, natural order.
    trace: Vec<Vec<Felt>>,
    /// The 8 randomized chunks on D0, natural order.
    chunks: Vec<Vec<Ext3>>,
    /// Committed FRI layers 1..=4 (index 0 is layer 1), natural order.
    fri: Vec<Vec<Ext3>>,
}

/// SPEC §6.2: q in blocks of m coefficients (the top block takes the rest),
/// then ĉ_0 = q_0 + X^m·t_1, ĉ_i = q_i - t_i + X^m·t_(i+1), ĉ_7 = q_7 - t_7.
fn split<S: Shape>(q: &[Ext3], t: &[Vec<Ext3>]) -> Vec<Vec<Ext3>> {
    let (m, k) = (S::QUOTIENT_STRIDE, QUOTIENT_SEGMENTS);
    let mut chunks = vec![vec![Ext3::ZERO; S::TRACE_LEN]; k];
    for (i, chunk) in chunks.iter_mut().enumerate() {
        let end = if i == k - 1 { q.len() } else { (i + 1) * m };
        chunk[..end - i * m].copy_from_slice(&q[i * m..end]);
        if i >= 1 {
            for (e, c) in t[i - 1].iter().enumerate() {
                chunk[e] -= *c;
            }
        }
        if i + 1 < k {
            for (e, c) in t[i].iter().enumerate() {
                chunk[m + e] += *c;
            }
        }
    }
    chunks
}

fn rebuild_of<S: Fixture>() -> Rebuild {
    let proof = S::main_proof();

    // The draws of `prove`, replayed in the documented order (SPEC §6.4
    // step 2): the statement salt, the mask rows column by column, R's 3
    // columns, t_1..t_7, the leaf-salt seed.
    let mut rng = main_rng::<S>(1, 0);
    let mut statement_salt = [0u8; 32];
    rng.fill_bytes(&mut statement_salt);
    assert!(proof[H_STATEMENT_SALT..H_STATEMENT_SALT + 32] == statement_salt, "the replay is this proof's");
    let w = test_witness_rows::<S>();
    let mut columns: Vec<Vec<Felt>> = Vec::with_capacity(S::TRACE_TREE_WIDTH);
    for mut c in main_trace::<S>(1).columns {
        c.resize(S::TRACE_LEN, Felt::ZERO);
        rng.fill_felts(&mut c[w..]);
        columns.push(c);
    }
    for _ in 0..MASK_COLUMNS {
        let mut c = vec![Felt::ZERO; S::TRACE_LEN];
        rng.fill_felts(&mut c);
        columns.push(c);
    }
    let t: Vec<Vec<Ext3>> = (0..QUOTIENT_SEGMENTS - 1)
        .map(|_| {
            (0..S::QUOTIENT_RANDOMIZER_LEN)
                .map(|_| {
                    let mut v = [Felt::ZERO; 3];
                    rng.fill_felts(&mut v);
                    Ext3::new(v[0], v[1], v[2])
                })
                .collect()
        })
        .collect();
    let mut seed = [0u8; 32];
    rng.fill_bytes(&mut seed);

    // The committed polynomials on D0 = 7·<omega>, natural order.
    let trace: Vec<Vec<Felt>> = columns
        .into_iter()
        .map(|mut c| {
            ntt::intt(&mut c, S::OMEGA_TRACE);
            ntt::coset_evaluate(&c, S::LDE_LOG2, SHIFT)
        })
        .collect();
    let xs: Vec<Felt> = core::iter::successors(Some(SHIFT), |x| Some(*x * S::OMEGA_LDE)).take(S::LDE_SIZE).collect();
    let p = ProofView::<S>::new(proof).expect("view");
    let ch = replay_transcript::<S, H>(&main_digest::<S>(proof), &p).expect("replay");
    let pi = S::main_pi(1).to_felts().expect("public inputs");
    let view = TraceLde::<S>::new(&trace[..S::CONSTRAINED_COLUMNS], &xs).expect("w_c columns on D0");
    let mut q =
        ntt::coset_interpolate_ext(&<S::Main as AirProver>::composition_on_lde(&view, &ch.alphas, &pi), SHIFT);
    assert!(q[S::COMPOSITION_DEGREE_BOUND..].iter().all(|c| c.is_zero()), "q has degree < the bound");
    q.truncate(S::COMPOSITION_DEGREE_BOUND);
    let chunks: Vec<Vec<Ext3>> =
        split::<S>(&q, &t).iter().map(|c| ntt::coset_evaluate_ext(c, S::LDE_LOG2, SHIFT)).collect();

    // Layer 0 (D̂ = D + R, never committed), by the verifier's formula at
    // every point of D0, then the folds. The point of position pos in
    // layer i is (7·omega^pos)^(2^i).
    let frame = p.ood_frame().expect("OOD frame");
    let pre = DeepPrecomp::new(ch.z, S::OMEGA_TRACE, &frame, &ch.deep).expect("DEEP precomputation");
    let mut row = S::Row::filled(Felt::ZERO);
    let d_hat: Vec<Ext3> = (0..S::LDE_SIZE)
        .map(|pos| {
            for (c, v) in row.as_mut().iter_mut().enumerate() {
                *v = trace[c][pos];
            }
            let quot: [Ext3; QUOTIENT_SEGMENTS] = core::array::from_fn(|k| chunks[k][pos]);
            deep_at::<S>(&pre, &ch.deep, xs[pos], &row, &quot).expect("x is off {z, z·g}")
        })
        .collect();
    let fold = |layer: &[Ext3], i: usize, beta: Ext3| -> Vec<Ext3> {
        let half = layer.len() / 2;
        (0..half)
            .map(|pos| fold_pair(layer[pos], layer[pos + half], xs[pos].exp(1u64 << i).inv().expect("y != 0"), beta))
            .collect()
    };
    let mut fri = Vec::with_capacity(4);
    let mut layer = fold(&d_hat, 0, ch.betas[0]);
    for (i, &beta) in ch.betas.iter().enumerate().skip(1) {
        let next = fold(&layer, i, beta);
        fri.push(core::mem::replace(&mut layer, next));
    }
    assert_eq!(fri.len(), 4, "4 committed layers");

    let pairs = ch.positions.as_ref().iter().map(|&pos| (pos % (S::SPEC_LDE_SIZE / 2) as u64) as usize).collect();
    Rebuild { proof, pairs, seed, trace, chunks, fri }
}

/// One rebuild per shape per process.
trait Rebuilt: Fixture {
    fn rebuild() -> &'static Rebuild;
}

impl Rebuilt for ProfileR {
    fn rebuild() -> &'static Rebuild {
        static R: OnceLock<Rebuild> = OnceLock::new();
        R.get_or_init(rebuild_of::<Self>)
    }
}

impl Rebuilt for ProfileV48 {
    fn rebuild() -> &'static Rebuild {
        static R: OnceLock<Rebuild> = OnceLock::new();
        R.get_or_init(rebuild_of::<Self>)
    }
}

impl Rebuilt for ProfileV36 {
    fn rebuild() -> &'static Rebuild {
        static R: OnceLock<Rebuild> = OnceLock::new();
        R.get_or_init(rebuild_of::<Self>)
    }
}

/// `len` bytes at offset `off` of query `q` (SPEC §7: query q starts at
/// HEADER_BYTES + QUERY_BYTES·q).
fn query_bytes<S: Fixture>(proof: &[u8], q: usize, off: usize, len: usize) -> &[u8] {
    let base = S::SPEC_HEADER_BYTES + S::SPEC_QUERY_BYTES * q;
    &proof[base + off..base + off + len]
}

// ---- the tests ----------------------------------------------------------------

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut s, b| {
        write!(s, "{b:02x}").expect("writing to a String");
        s
    })
}

#[test]
fn the_hash_is_sha256_by_its_published_test_vectors() {
    let million_a = vec![b'a'; 1_000_000];
    let vectors: [(&[u8], &str); 4] = [
        (b"", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
        (b"abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
        (
            b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
        ),
        (&million_a, "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"),
    ];
    for (msg, want) in vectors {
        assert_eq!(hex(&sha256(msg)), want, "SHA-256 of a {}-byte message", msg.len());
    }
}

shape_tests!(
    the_trace_tree_of_a_proof_is_spec_4_rebuilt_from_raw_sha256,
    the_quotient_tree_of_a_proof_is_spec_4_rebuilt_from_raw_sha256,
    the_fri_trees_of_a_proof_are_spec_4_rebuilt_from_raw_sha256,
);

fn the_trace_tree_of_a_proof_is_spec_4_rebuilt_from_raw_sha256<S: Rebuilt>() {
    let r = S::rebuild();
    let pairs = S::SPEC_LDE_SIZE / 2;
    let [q_trace_salt, q_trace_path, ..] = S::SPEC_QUERY_OFFSETS;
    let (row_bytes, q_trace_hi) = (S::SPEC_ROW_BYTES, S::SPEC_ROW_BYTES);
    // lo and hi: the trace-tree row (w_c + 3 felts) at positions j and j + |D0|/2.
    let row = |pos: usize| -> Vec<u8> { r.trace.iter().flat_map(|c| c[pos].to_le_bytes()).collect() };
    let salts: Vec<[u8; 32]> = (0..pairs).map(|j| salt(&r.seed, TRACE_ID, j)).collect();
    assert_eq!(salted_leaf_preimage(TRACE_ID, &salts[0], &row(0), &row(pairs)).len(), S::SPEC_TRACE_LEAF_BYTES, "2 + 32 + 2 rows");
    let leaves: Vec<[u8; 32]> = (0..pairs).map(|j| salted_leaf(TRACE_ID, &salts[j], &row(j), &row(j + pairs))).collect();
    let lv = levels(leaves.clone());
    assert_eq!(lv.len() - 1, S::SPEC_LAYER0_TREE_DEPTH, "depth");

    let header_cap = &r.proof[H_TRACE_CAP..H_TRACE_CAP + CAP_BYTES];
    assert!(cap_of(&lv) == header_cap, "the header's trace cap is the cap of SPEC §4's tree");
    for (q, &j) in r.pairs.iter().enumerate() {
        let at = |off: usize, len: usize| query_bytes::<S>(r.proof, q, off, len);
        assert!(at(q_trace_salt, 32) == salts[j], "query {q}: the salt is SPEC §4's derivation for leaf {j}");
        assert!(at(Q_TRACE_LO, row_bytes) == row(j), "query {q}: the row at x_j");
        assert!(at(q_trace_hi, row_bytes) == row(j + pairs), "query {q}: the row at -x_j");
        let leaf = salted_leaf(TRACE_ID, at(q_trace_salt, 32), at(Q_TRACE_LO, row_bytes), at(q_trace_hi, row_bytes));
        let path = at(q_trace_path, 32 * S::SPEC_LAYER0_PATH_LEN);
        check_path(&lv, j, leaf, path, header_cap, &format!("trace, query {q}"));
    }

    // Positive controls. The same leaves joined with the leaf tag as node tag
    // (N01), or the salt hashed after the values (N03), give another cap.
    let tag0 = levels_with(leaves, |a, b| sha256(&[&[LEAF_TAG][..], a, b].concat()));
    assert!(cap_of(&tag0) != header_cap, "control: node tag 0x00");
    let salt_last: Vec<[u8; 32]> = (0..pairs)
        .map(|j| sha256(&[&[LEAF_TAG, TRACE_ID][..], &row(j), &row(j + pairs), &salts[j]].concat()))
        .collect();
    assert!(cap_of(&levels(salt_last)) != header_cap, "control: the salt after the values");
}

fn the_quotient_tree_of_a_proof_is_spec_4_rebuilt_from_raw_sha256<S: Rebuilt>() {
    let r = S::rebuild();
    let pairs = S::SPEC_LDE_SIZE / 2;
    let [_, _, q_quot_lo, q_quot_salt, q_quot_path, _] = S::SPEC_QUERY_OFFSETS;
    let q_quot_hi = q_quot_lo + QROW_BYTES;
    // lo and hi: ĉ_0..7 at positions j and j + |D0|/2, 24 bytes each (c0 ‖ c1 ‖ c2).
    let row = |pos: usize| -> Vec<u8> { r.chunks.iter().flat_map(|c| c[pos].to_bytes()).collect() };
    let salts: Vec<[u8; 32]> = (0..pairs).map(|j| salt(&r.seed, QUOTIENT_ID, j)).collect();
    assert_eq!(salted_leaf_preimage(QUOTIENT_ID, &salts[0], &row(0), &row(pairs)).len(), 418, "2 + 32 + 384 bytes");
    let leaves: Vec<[u8; 32]> =
        (0..pairs).map(|j| salted_leaf(QUOTIENT_ID, &salts[j], &row(j), &row(j + pairs))).collect();
    let lv = levels(leaves);
    assert_eq!(lv.len() - 1, S::SPEC_LAYER0_TREE_DEPTH, "depth");

    let header_cap = &r.proof[H_QUOTIENT_CAP..H_QUOTIENT_CAP + CAP_BYTES];
    assert!(cap_of(&lv) == header_cap, "the header's quotient cap is the cap of SPEC §4's tree");
    for (q, &j) in r.pairs.iter().enumerate() {
        let at = |off: usize, len: usize| query_bytes::<S>(r.proof, q, off, len);
        assert!(at(q_quot_salt, 32) == salts[j], "query {q}: the salt is SPEC §4's derivation for leaf {j}");
        assert!(salts[j] != salt(&r.seed, TRACE_ID, j), "query {q}: the two trees salt leaf {j} apart");
        assert!(at(q_quot_lo, QROW_BYTES) == row(j), "query {q}: the chunks at x_j");
        assert!(at(q_quot_hi, QROW_BYTES) == row(j + pairs), "query {q}: the chunks at -x_j");
        let leaf = salted_leaf(QUOTIENT_ID, at(q_quot_salt, 32), at(q_quot_lo, QROW_BYTES), at(q_quot_hi, QROW_BYTES));
        let path = at(q_quot_path, 32 * S::SPEC_LAYER0_PATH_LEN);
        check_path(&lv, j, leaf, path, header_cap, &format!("quotient, query {q}"));
    }

    // Positive controls: the trace tree's id in the quotient leaves, or lo and
    // hi in the other order, give another cap.
    let id0: Vec<[u8; 32]> = (0..pairs).map(|j| salted_leaf(TRACE_ID, &salts[j], &row(j), &row(j + pairs))).collect();
    assert!(cap_of(&levels(id0)) != header_cap, "control: tree id 0");
    let swapped: Vec<[u8; 32]> =
        (0..pairs).map(|j| salted_leaf(QUOTIENT_ID, &salts[j], &row(j + pairs), &row(j))).collect();
    assert!(cap_of(&levels(swapped)) != header_cap, "control: hi before lo");
}

fn the_fri_trees_of_a_proof_are_spec_4_rebuilt_from_raw_sha256<S: Rebuilt>() {
    let r = S::rebuild();
    let q_fri = S::SPEC_QUERY_OFFSETS[5];
    // Offsets of the sibling and the path of layer k inside a query (SPEC §7:
    // per committed layer, 24 bytes of sibling, then its path).
    let mut q_fri_sibling = [0usize; 4];
    let mut off = q_fri;
    for (k, s) in q_fri_sibling.iter_mut().enumerate() {
        *s = off;
        off += 24 + 32 * S::SPEC_FRI_TREES[k].2;
    }
    assert_eq!(off, S::SPEC_QUERY_BYTES, "the FRI openings end the query");
    // Fold 0 lands on position j of layer 1. At each committed layer the
    // verifier computes the slot at the current position (the fold of the
    // layer below) and the proof carries the other slot of the pair.
    let mut pos = r.pairs.clone();
    for (k, layer) in r.fri.iter().enumerate() {
        let i = k + 1;
        let (pairs, depth, siblings) = S::SPEC_FRI_TREES[k];
        let half = layer.len() / 2;
        assert_eq!(half, pairs, "layer {i}: pair leaves");
        let pair_bytes = |p: usize| (layer[p].to_bytes(), layer[p + half].to_bytes());
        let (lo0, hi0) = pair_bytes(0);
        assert_eq!(unsalted_leaf_preimage(fri_id(i), &lo0, &hi0).len(), 50, "layer {i}: 2 + 48 bytes");
        let leaves: Vec<[u8; 32]> = (0..half)
            .map(|p| {
                let (lo, hi) = pair_bytes(p);
                unsalted_leaf(fri_id(i), &lo, &hi)
            })
            .collect();
        let lv = levels(leaves.clone());
        assert_eq!(lv.len() - 1, depth, "layer {i}: depth");

        let h_cap = S::SPEC_H_FRI_CAPS[k];
        let header_cap = &r.proof[h_cap..h_cap + CAP_BYTES];
        assert!(cap_of(&lv) == header_cap, "layer {i}: the header's cap is the cap of SPEC §4's tree");
        for (q, p) in pos.iter_mut().enumerate() {
            let at = |off: usize, len: usize| query_bytes::<S>(r.proof, q, off, len);
            let (pair, other) = if *p < half { (*p, *p + half) } else { (*p - half, *p - half) };
            let computed = layer[*p].to_bytes();
            let sibling = at(q_fri_sibling[k], 24);
            assert!(sibling == layer[other].to_bytes(), "layer {i}, query {q}: the sibling is the other slot");
            let (lo, hi): (&[u8], &[u8]) = if *p < half { (&computed, sibling) } else { (sibling, &computed) };
            let leaf = unsalted_leaf(fri_id(i), lo, hi);
            let path = at(q_fri_sibling[k] + 24, 32 * siblings);
            check_path(&lv, pair, leaf, path, header_cap, &format!("layer {i}, query {q}"));
            *p = pair;
        }

        // Positive controls: the leaves hashed with a salt of 32 zero bytes (the
        // FRI leaves carry none), or joined with node tag 0x00, give another cap.
        let salted: Vec<[u8; 32]> = (0..half)
            .map(|p| {
                let (lo, hi) = pair_bytes(p);
                salted_leaf(fri_id(i), &[0u8; 32], &lo, &hi)
            })
            .collect();
        assert!(cap_of(&levels(salted)) != header_cap, "control: layer {i} with a salt");
        let tag0 = levels_with(leaves, |a, b| sha256(&[&[LEAF_TAG][..], a, b].concat()));
        assert!(cap_of(&tag0) != header_cap, "control: layer {i} with node tag 0x00");
    }
}
