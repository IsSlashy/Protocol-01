//! The prover's own randomness is the randomness it commits (SPEC.md §6.4
//! step 2, §12.4 A1; feature `test-air`). Theorem H rests on four draws of
//! the prover: the constrained columns' mask rows, R's 3 × 1,024 values, the
//! chunk randomizers t_1..t_7 and the leaf-salt seed. A round trip cannot see
//! them: a proof made with zero masks or zero randomizers verifies as well as
//! an honest one. These tests look at the commitments instead:
//!
//! - the trace commitment, recomputed here from the witness rows and a replay
//!   of the deterministic source in the documented order (statement salt,
//!   mask rows column by column, R, the randomizers, the seed), is the proof's
//!   trace cap, and every opened row is a row of that recomputation;
//! - the quotient commitment, recomputed the same way with the split of
//!   SPEC §6.2 written out here, is the proof's quotient cap, and the chunk
//!   values at z are the proof's;
//! - perturbing only the mask-row draws moves the trace cap; perturbing only
//!   the randomizer draws (all of them, each t_i alone, the lowest and the
//!   highest coefficient of every t_i) moves the quotient cap and the chunk
//!   values at z, and leaves the statement salt and the trace cap as they were;
//! - no caller can supply a mask row: a `Trace` holds the witness rows only,
//!   any other shape is refused, and so is an AIR that leaves fewer than 150
//!   mask rows;
//! - from the same recomputation, the four FRI commitments are the unsalted
//!   trees (leaf = H(0x00 ‖ 1 + i ‖ lo ‖ hi), SPEC §4, the tree id written
//!   out here) of the folds of the verifier's D̂ = D + R over the whole of
//!   D0, and the final polynomial is layer 5 in coefficient form.
//!
//! Each recomputation carries a positive control (the same computation with
//! the draws left out, or with another tree id, gives another value), so an
//! instrument that could not see them would fail here.

#![cfg(feature = "test-air")]

mod common;

use core::ops::Range;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::deep::{deep_at, DeepPrecomp};
use p01_compact_v2::domain::{OMEGA_LDE, OMEGA_TRACE, SHIFT};
use p01_compact_v2::fri::fold_pair;
use p01_compact_v2::layout::*;
use p01_compact_v2::merkle::{leaf_salt, salted_leaf_hash, tree_id, CapTree};
use p01_compact_v2::ntt;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::prover::{prove, AirProver, Csprng, ProverInput, TraceLde};
use p01_compact_v2::statement::digest_for_proof;
use p01_compact_v2::test_air::{TestSpendAir, TEST_WITNESS_ROWS};
use p01_compact_v2::verify::{replay_transcript, verify_proof, Challenges};
use p01_compact_v2::{Error, Ext3, Felt};
use p01_transcript_v2::{Sha256, Sha2Backend as H};

/// The witness and the run these tests prove.
const N: u64 = 21;
const RUN: u64 = 0;

fn trace_cap(p: &[u8]) -> &[u8] {
    &p[H_TRACE_CAP..H_TRACE_CAP + COMMITMENT_BYTES]
}
fn quotient_cap(p: &[u8]) -> &[u8] {
    &p[H_QUOTIENT_CAP..H_QUOTIENT_CAP + COMMITMENT_BYTES]
}
fn statement_salt(p: &[u8]) -> &[u8] {
    &p[H_SALT..H_SALT + 32]
}
/// ĉ_0..7(z), as the header carries them.
fn chunks_at_z(p: &[u8]) -> &[u8] {
    let off = H_OOD + 2 * CONSTRAINED_COLUMNS * EXT_BYTES;
    &p[off..off + QUOTIENT_SEGMENTS * EXT_BYTES]
}

fn challenges(proof: &[u8]) -> Challenges {
    let digest = digest_for_proof::<H>(proof, &spend_pi(N), &DEPLOYMENT, &SUBMITTER).expect("digest");
    replay_transcript::<H>(&digest, &ProofView::new(proof).expect("view")).expect("replay")
}

fn verifies(proof: &[u8]) -> bool {
    verify_proof::<TestSpendAir, H>(proof, &spend_pi(N), &DEPLOYMENT, &SUBMITTER).is_ok()
}

/// What `prove` drew for spend proof (N, RUN), replayed from the deterministic
/// source in the documented order.
struct Draws {
    statement_salt: [u8; 32],
    /// The 34 trace-tree columns: the 31 constrained ones (witness rows, then
    /// the drawn mask rows), then R's 3 coordinate columns.
    columns: Vec<Vec<Felt>>,
    /// t_1..t_7, 73 coefficients each.
    t: Vec<Vec<Ext3>>,
    seed: [u8; 32],
}

fn replay_draws() -> Draws {
    let mut rng = spend_rng(N, RUN);
    let mut statement_salt = [0u8; 32];
    rng.fill_bytes(&mut statement_salt);
    let mut columns: Vec<Vec<Felt>> = Vec::with_capacity(TRACE_TREE_WIDTH);
    for mut c in spend_trace(N).columns {
        assert_eq!(c.len(), TEST_WITNESS_ROWS, "the caller's trace holds the witness rows only");
        c.resize(TRACE_LEN, Felt::ZERO);
        rng.fill_felts(&mut c[TEST_WITNESS_ROWS..]);
        columns.push(c);
    }
    for _ in 0..MASK_COLUMNS {
        let mut c = vec![Felt::ZERO; TRACE_LEN];
        rng.fill_felts(&mut c);
        columns.push(c);
    }
    let t = (0..QUOTIENT_SEGMENTS - 1)
        .map(|_| {
            (0..QUOTIENT_RANDOMIZER_LEN)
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
    Draws { statement_salt, columns, t, seed }
}

/// Inverse NTT on the trace domain, then the values on D0 = 7·<omega>.
fn lde_of(columns: &[Vec<Felt>]) -> Vec<Vec<Felt>> {
    columns
        .iter()
        .map(|c| {
            let mut k = c.clone();
            ntt::intt(&mut k, OMEGA_TRACE);
            ntt::coset_evaluate(&k, LDE_LOG2, SHIFT)
        })
        .collect()
}

/// The cap of a salted pair tree whose leaf j holds `lo(j)` ‖ `hi(j)`, with
/// the documented salt derivation from `seed`.
fn salted_cap(tree: u8, seed: &[u8; 32], lo_hi: impl Fn(usize) -> (Vec<u8>, Vec<u8>)) -> Vec<u8> {
    let leaves = (0..PAIR_LEAVES)
        .map(|j| {
            let (lo, hi) = lo_hi(j);
            salted_leaf_hash::<H>(tree, &leaf_salt::<H>(seed, tree, j as u32), &lo, &hi)
        })
        .collect();
    CapTree::build::<H>(leaves).cap_bytes()
}

fn trace_row(lde: &[Vec<Felt>], p: usize) -> Vec<u8> {
    lde.iter().flat_map(|c| c[p].to_le_bytes()).collect()
}

fn trace_cap_of(lde: &[Vec<Felt>], seed: &[u8; 32]) -> Vec<u8> {
    salted_cap(tree_id::TRACE, seed, |j| (trace_row(lde, j), trace_row(lde, j + PAIR_LEAVES)))
}

#[test]
fn the_trace_commitment_is_the_witness_rows_and_the_documented_draws() {
    let proof = prove_spend(N, RUN).expect("honest proof");
    let d = replay_draws();
    assert!(statement_salt(&proof) == d.statement_salt, "the statement salt is drawn before anything else");

    let lde = lde_of(&d.columns);
    assert!(trace_cap(&proof) == trace_cap_of(&lde, &d.seed), "witness rows + drawn mask rows + R, salted");
    // Every opened row is a row of that LDE.
    let ch = challenges(&proof);
    let p = ProofView::new(&proof).unwrap();
    for (q, &pos) in ch.positions.iter().enumerate() {
        let j = pos as usize % PAIR_LEAVES;
        assert!(p.query(q).trace_lo_bytes() == trace_row(&lde, j), "query {q}, x_j");
        assert!(p.query(q).trace_hi_bytes() == trace_row(&lde, j + PAIR_LEAVES), "query {q}, -x_j");
    }

    // Positive control: the same columns with the mask rows left at zero give
    // another cap, so the comparison above sees the mask rows.
    let mut zeroed = d.columns.clone();
    for c in zeroed.iter_mut().take(CONSTRAINED_COLUMNS) {
        c[TEST_WITNESS_ROWS..].fill(Felt::ZERO);
    }
    assert!(trace_cap(&proof) != trace_cap_of(&lde_of(&zeroed), &d.seed), "control: zero mask rows");
}

/// SPEC §6.2, written out: q in blocks of m = 951 coefficients (the top block
/// takes the rest), then ĉ_0 = q_0 + X^m·t_1, ĉ_i = q_i - t_i + X^m·t_(i+1),
/// ĉ_7 = q_7 - t_7. Each chunk has TRACE_LEN coefficients.
fn split(q: &[Ext3], t: &[Vec<Ext3>]) -> Vec<Vec<Ext3>> {
    let (m, k) = (QUOTIENT_STRIDE, QUOTIENT_SEGMENTS);
    let mut chunks = vec![vec![Ext3::ZERO; TRACE_LEN]; k];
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

fn horner(coeffs: &[Ext3], z: Ext3) -> Ext3 {
    coeffs.iter().rev().fold(Ext3::ZERO, |acc, c| acc * z + *c)
}

#[test]
fn the_quotient_commitment_is_the_split_of_q_with_the_documented_randomizers() {
    let proof = prove_spend(N, RUN).expect("honest proof");
    let d = replay_draws();
    let ch = challenges(&proof);

    // q on D0 from the AIR, interpolated and bounded (SPEC §6.4 step 6).
    let lde = lde_of(&d.columns);
    let mut xs = Vec::with_capacity(LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..LDE_SIZE {
        xs.push(x);
        x *= OMEGA_LDE;
    }
    let view = TraceLde::new(&lde[..CONSTRAINED_COLUMNS], &xs).expect("31 columns on D0");
    let pi = spend_pi(N).to_felts().unwrap();
    let mut q = ntt::coset_interpolate_ext(&TestSpendAir::composition_on_lde(&view, &ch.alphas, &pi), SHIFT);
    assert!(q[COMPOSITION_DEGREE_BOUND..].iter().all(|c| c.is_zero()), "q has degree < 7,681");
    q.truncate(COMPOSITION_DEGREE_BOUND);

    // The chunks with the drawn t_i: their values at z are the header's ...
    let chunks = split(&q, &d.t);
    let at_z: Vec<u8> = chunks.iter().flat_map(|c| horner(c, ch.z).to_bytes()).collect();
    assert!(chunks_at_z(&proof) == at_z, "ĉ_j(z) of the split with the drawn randomizers");
    // ... and their LDE, with the drawn salts, is the quotient cap.
    let chunk_lde: Vec<Vec<Ext3>> = chunks.iter().map(|c| ntt::coset_evaluate_ext(c, LDE_LOG2, SHIFT)).collect();
    let qrow = |p: usize| -> Vec<u8> { chunk_lde.iter().flat_map(|c| c[p].to_bytes()).collect() };
    let cap = salted_cap(tree_id::QUOTIENT, &d.seed, |j| (qrow(j), qrow(j + PAIR_LEAVES)));
    assert!(quotient_cap(&proof) == cap, "the quotient cap commits the randomized chunks");

    // Positive control: the same split without the randomizers gives other
    // values at z for every chunk.
    let zero_t = vec![vec![Ext3::ZERO; QUOTIENT_RANDOMIZER_LEN]; QUOTIENT_SEGMENTS - 1];
    let plain = split(&q, &zero_t);
    let frame = ProofView::new(&proof).unwrap().ood_frame().unwrap();
    for (j, c) in plain.iter().enumerate() {
        assert_ne!(horner(c, ch.z), frame.quot[j], "chunk {j} without its randomizers");
    }
}

/// The unsalted FRI leaf of committed layer `i`, with the tree id of SPEC §4
/// written out (1 + i), not taken from the crate.
fn fri_leaf(i: usize, lo: &Ext3, hi: &Ext3) -> [u8; 32] {
    H::hashv(&[&[0x00, 1 + i as u8], &lo.to_bytes(), &hi.to_bytes()])
}

fn fri_cap(i: usize, layer: &[Ext3]) -> Vec<u8> {
    let half = layer.len() / 2;
    CapTree::build::<H>((0..half).map(|pos| fri_leaf(i, &layer[pos], &layer[pos + half])).collect()).cap_bytes()
}

#[test]
fn the_fri_commitments_are_the_documented_trees_of_the_folds_of_d_hat() {
    let proof = prove_spend(N, RUN).expect("honest proof");
    let d = replay_draws();
    let ch = challenges(&proof);
    let p = ProofView::new(&proof).unwrap();

    // The committed polynomials, recomputed from the draws: the 34 trace-tree
    // columns and the 8 randomized chunks on D0.
    let lde = lde_of(&d.columns);
    let mut xs = Vec::with_capacity(LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..LDE_SIZE {
        xs.push(x);
        x *= OMEGA_LDE;
    }
    let view = TraceLde::new(&lde[..CONSTRAINED_COLUMNS], &xs).expect("31 columns on D0");
    let pi = spend_pi(N).to_felts().unwrap();
    let mut q = ntt::coset_interpolate_ext(&TestSpendAir::composition_on_lde(&view, &ch.alphas, &pi), SHIFT);
    q.truncate(COMPOSITION_DEGREE_BOUND);
    let chunk_lde: Vec<Vec<Ext3>> =
        split(&q, &d.t).iter().map(|c| ntt::coset_evaluate_ext(c, LDE_LOG2, SHIFT)).collect();

    // D̂ = D + R at every point of D0, by the verifier's own per-point formula
    // (one inversion per point, where the prover batches them).
    let frame = p.ood_frame().unwrap();
    let pre = DeepPrecomp::new(ch.z, OMEGA_TRACE, &frame, &ch.deep).unwrap();
    let d_hat: Vec<Ext3> = (0..LDE_SIZE)
        .map(|pos| {
            let row: [Felt; TRACE_TREE_WIDTH] = core::array::from_fn(|c| lde[c][pos]);
            let quot: [Ext3; QUOTIENT_SEGMENTS] = core::array::from_fn(|j| chunk_lde[j][pos]);
            deep_at(&pre, &ch.deep, xs[pos], &row, &quot).expect("x is off {z, z·g}")
        })
        .collect();

    // Fold 0 with beta_0, then for each committed layer: its cap, then the fold
    // with beta_i. The point of position pos in layer i is (7·omega^pos)^(2^i).
    let fold = |layer: &[Ext3], i: usize, beta: Ext3| -> Vec<Ext3> {
        let half = layer.len() / 2;
        (0..half)
            .map(|pos| {
                let y = xs[pos].exp(1u64 << i);
                fold_pair(layer[pos], layer[pos + half], y.inv().expect("y != 0"), beta)
            })
            .collect()
    };
    let mut layer = fold(&d_hat, 0, ch.betas[0]);
    let mut layers = Vec::with_capacity(FRI_COMMITTED_LAYERS);
    for i in 1..=FRI_COMMITTED_LAYERS {
        assert_eq!(layer.len(), LDE_SIZE >> i);
        assert!(p.fri_cap(i) == fri_cap(i, &layer), "layer {i}: the cap commits the fold, under tree id {}", 1 + i);
        let next = fold(&layer, i, ch.betas[i]);
        layers.push(core::mem::replace(&mut layer, next));
    }
    // Layer 5 (1,024 points on 7^32·<g>) in coefficient form is the final
    // polynomial: 32 coefficients, the others zero.
    assert_eq!(layer.len(), FINAL_DOMAIN);
    let coeffs = ntt::coset_interpolate_ext(&layer, SHIFT.exp(1u64 << FRI_FOLDS));
    assert!(coeffs[FINAL_POLY_LEN..].iter().all(|c| c.is_zero()), "layer 5 has degree < 32");
    assert_eq!(&coeffs[..FINAL_POLY_LEN], &p.final_poly().unwrap()[..], "the final polynomial is layer 5");

    // Positive control: each layer's tree under the next layer's id gives
    // another cap, so the comparison above sees the tree id.
    for (k, l) in layers.iter().enumerate() {
        let i = k + 1;
        let other = if i < FRI_COMMITTED_LAYERS { i + 1 } else { 1 };
        assert!(p.fri_cap(i) != fri_cap(other, l), "control: layer {i} under the id of layer {other}");
    }
    // And the documented ids are the crate's.
    assert_eq!([1, 2, 3, 4].map(tree_id::fri), [2, 3, 4, 5]);
}

/// One range of draws, as the list the perturbation tests take.
fn one(r: Range<usize>) -> Vec<Range<usize>> {
    vec![r]
}

/// A proof of (N, RUN) whose felt draws in `ranges` are each increased by 1.
fn proof_with_draws_moved(ranges: Vec<Range<usize>>) -> (Vec<u8>, usize) {
    let moved = move |i: usize, v: Felt| if ranges.iter().any(|r| r.contains(&i)) { v + Felt::ONE } else { v };
    let mut rng = Rewrite::new(spend_rng(N, RUN), 0..usize::MAX, moved);
    let proof = prove_spend_with(N, &mut rng).expect("any randomness gives a valid proof");
    (proof, rng.felts_drawn())
}

#[test]
fn perturbing_only_the_mask_row_draws_moves_the_trace_commitment() {
    let honest = prove_spend(N, RUN).expect("honest proof");
    let b = TRACE_LEN - TEST_WITNESS_ROWS;
    let cases: Vec<(&str, Vec<Range<usize>>)> = vec![
        ("every mask row", one(MASK_ROW_DRAWS)),
        ("column 0, lowest mask row", one(0..1)),
        ("column 30, last mask row", one(MASK_ROW_DRAWS.end - 1..MASK_ROW_DRAWS.end)),
        ("column 15, every mask row", one(15 * b..16 * b)),
    ];
    std::thread::scope(|s| {
        for (name, ranges) in cases {
            let honest = &honest;
            s.spawn(move || {
                let (p, drawn) = proof_with_draws_moved(ranges);
                assert_eq!(drawn, T_DRAWS.end, "{name}: prove draws exactly the documented felts");
                assert!(statement_salt(&p) == statement_salt(honest), "{name}");
                assert!(trace_cap(&p) != trace_cap(honest), "{name}: the mask rows are committed");
                assert!(verifies(&p), "{name}");
            });
        }
    });
}

#[test]
fn perturbing_only_the_randomizer_draws_moves_the_quotient_commitment_and_nothing_drawn_before() {
    let honest = prove_spend(N, RUN).expect("honest proof");
    let per_t = 3 * QUOTIENT_RANDOMIZER_LEN;
    // The three felts of coefficient `e` of t_(i+1).
    let coeff = |i: usize, e: usize| {
        let s = T_DRAWS.start + per_t * i + 3 * e;
        s..s + 3
    };
    let mut cases: Vec<(String, Vec<Range<usize>>)> = vec![("every randomizer draw".into(), one(T_DRAWS))];
    for i in 0..QUOTIENT_SEGMENTS - 1 {
        let s = T_DRAWS.start + per_t * i;
        cases.push((format!("t_{} alone", i + 1), one(s..s + per_t)));
    }
    for e in [0, QUOTIENT_RANDOMIZER_LEN - 1] {
        cases.push((format!("coefficient {e} of every t_i"), (0..QUOTIENT_SEGMENTS - 1).map(|i| coeff(i, e)).collect()));
    }
    assert_eq!(cases.len(), 10);
    std::thread::scope(|s| {
        for (name, ranges) in cases {
            let honest = &honest;
            s.spawn(move || {
                let (p, drawn) = proof_with_draws_moved(ranges);
                assert_eq!(drawn, T_DRAWS.end, "{name}: prove draws exactly the documented felts");
                // Nothing drawn before the randomizers moves ...
                assert!(statement_salt(&p) == statement_salt(honest), "{name}");
                assert!(trace_cap(&p) == trace_cap(honest), "{name}: the randomizers are not in the trace tree");
                // ... and the chunks they randomize do (z moves with the cap).
                assert!(quotient_cap(&p) != quotient_cap(honest), "{name}: the randomizers are committed");
                assert!(chunks_at_z(&p) != chunks_at_z(honest), "{name}");
                assert!(verifies(&p), "{name}");
            });
        }
    });
}

#[test]
fn no_caller_can_supply_a_mask_row() {
    // The trace the caller hands over holds the witness rows only.
    assert_eq!(<TestSpendAir as AirProver>::WITNESS_ROWS, TEST_WITNESS_ROWS);
    assert!(spend_trace(N).columns.iter().all(|c| c.len() == TEST_WITNESS_ROWS));
    let pi = spend_pi(N);
    let refused = |rows: usize, cols: usize| {
        let mut t = spend_trace(N);
        t.columns.resize(cols, vec![Felt::ZERO; TEST_WITNESS_ROWS]);
        for c in t.columns.iter_mut() {
            c.resize(rows, Felt::ONE);
        }
        let input = ProverInput { trace: &t, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
        prove::<TestSpendAir, H, _>(&input, &mut spend_rng(N, RUN)).map(|p| p.len()) == Err(Error::Air)
    };
    // Full columns (mask rows supplied), one row too many or too few, one
    // column too many or too few: refused.
    assert!(refused(TRACE_LEN, CONSTRAINED_COLUMNS), "a trace with its mask rows filled in");
    assert!(refused(TEST_WITNESS_ROWS + 1, CONSTRAINED_COLUMNS));
    assert!(refused(TEST_WITNESS_ROWS - 1, CONSTRAINED_COLUMNS));
    assert!(refused(TEST_WITNESS_ROWS, CONSTRAINED_COLUMNS + 1));
    assert!(refused(TEST_WITNESS_ROWS, CONSTRAINED_COLUMNS - 1));
    // Control: the witness rows alone prove.
    assert!(!refused(TEST_WITNESS_ROWS, CONSTRAINED_COLUMNS));
}

/// The test spend AIR declaring 875 witness rows: 149 mask rows per column.
struct ShortMaskAir;

impl AirV2 for ShortMaskAir {
    const CIRCUIT_ID: u16 = CIRCUIT_SPEND;
    const NUM_PUBLIC_INPUTS: usize = <TestSpendAir as AirV2>::NUM_PUBLIC_INPUTS;
    const NUM_CONSTRAINTS: usize = <TestSpendAir as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(
        z: Ext3,
        cur: &[Ext3; CONSTRAINED_COLUMNS],
        next: &[Ext3; CONSTRAINED_COLUMNS],
        alphas: &[Ext3; NUM_COMPOSITION_COEFFS],
        pi: &[Felt; PI_FELTS],
    ) -> Result<Ext3, Error> {
        TestSpendAir::quotient_at_z(z, cur, next, alphas, pi)
    }
}

impl AirProver for ShortMaskAir {
    const WITNESS_ROWS: usize = TEST_WITNESS_ROWS + 1;
    fn composition_on_lde(lde: &TraceLde<'_>, alphas: &[Ext3; NUM_COMPOSITION_COEFFS], pi: &[Felt; PI_FELTS]) -> Vec<Ext3> {
        TestSpendAir::composition_on_lde(lde, alphas, pi)
    }
}

#[test]
fn an_air_that_leaves_fewer_than_150_mask_rows_is_refused() {
    assert_eq!(TRACE_LEN - <ShortMaskAir as AirProver>::WITNESS_ROWS, 149);
    let mut trace = spend_trace(N);
    for c in trace.columns.iter_mut() {
        c.push(Felt::ZERO); // row 874: no transition of the test AIR reads it
    }
    let pi = spend_pi(N);
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    // Ok(98496) would mean the proof was made with 149 mask rows per column.
    let got = prove::<ShortMaskAir, H, _>(&input, &mut spend_rng(N, RUN)).map(|p| p.len());
    assert_eq!(got, Err(Error::Air));
}
