//! The prover's own randomness is the randomness it commits (SPEC.md §6.4
//! step 2, §12.4 A1; feature `test-air`), on each proof shape. Theorem H
//! rests on four draws of the prover: the constrained columns' mask rows, R's
//! 4 × n values, the chunk randomizers t_1..t_7 and the leaf-salt seed. A
//! round trip cannot see them: a proof made with zero masks or zero
//! randomizers verifies as well as an honest one. These tests look at the
//! commitments instead:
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
//!   any other shape is refused, and so is an AIR that leaves fewer than
//!   `S::MASK_ROWS_MIN` mask rows;
//! - from the same recomputation, the four FRI commitments are the unsalted
//!   trees (leaf = H(0x00 ‖ 1 + i ‖ lo ‖ hi), SPEC §4, the tree id written
//!   out here) of the folds of the verifier's D̂ = D + R over the whole of
//!   D0, and the final polynomial is layer 5 in coefficient form.
//!
//! Each recomputation carries a positive control (the same computation with
//! the draws left out, or with another tree id, gives another value), so an
//! instrument that could not see them would fail here.

#![cfg(feature = "test-air")]

#[macro_use]
mod each_shape;
mod common;

use core::ops::Range;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::deep::{deep_at, DeepPrecomp};
use p01_compact_v2::domain::SHIFT;
use p01_compact_v2::fri::fold_pair;
use p01_compact_v2::layout::*;
use p01_compact_v2::merkle::{leaf_salt, salted_leaf_hash, tree_id, CapTree};
use p01_compact_v2::ntt;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::prover::{prove, AirProver, Csprng, ProverInput, Trace, TraceLde};
use p01_compact_v2::shape::FixedArray;
use p01_compact_v2::statement::digest_for_proof;
use p01_compact_v2::test_air::test_witness_rows;
use p01_compact_v2::verify::{replay_transcript, verify_proof, Challenges};
use p01_compact_v2::{Error, Ext, Felt, Shape};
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
fn chunks_at_z<S: Shape>(p: &[u8]) -> &[u8] {
    let off = H_OOD + 2 * S::CONSTRAINED_COLUMNS * EXT_BYTES;
    &p[off..off + QUOTIENT_SEGMENTS * EXT_BYTES]
}

fn challenges<S: Fixture>(proof: &[u8]) -> Challenges<S> {
    let digest = digest_for_proof::<S, H>(proof, &S::main_pi(N), &DEPLOYMENT, &SUBMITTER).expect("digest");
    replay_transcript::<S, H>(&digest, &ProofView::<S>::new(proof).expect("view")).expect("replay")
}

fn verifies<S: Fixture>(proof: &[u8]) -> bool {
    verify_proof::<S::Main, H>(proof, &S::main_pi(N), &DEPLOYMENT, &SUBMITTER).is_ok()
}

/// What `prove` drew for main proof (N, RUN), replayed from the deterministic
/// source in the documented order.
struct Draws {
    statement_salt: [u8; 32],
    /// The trace-tree columns: the w_c constrained ones (witness rows, then
    /// the drawn mask rows), then R's 4 coordinate columns.
    columns: Vec<Vec<Felt>>,
    /// t_1..t_7, h_p coefficients each.
    t: Vec<Vec<Ext>>,
    seed: [u8; 32],
}

fn replay_draws<S: Fixture>() -> Draws {
    let mut rng = main_rng::<S>(N, RUN);
    let mut statement_salt = [0u8; 32];
    rng.fill_bytes(&mut statement_salt);
    let w = test_witness_rows::<S>();
    let mut columns: Vec<Vec<Felt>> = Vec::with_capacity(S::TRACE_TREE_WIDTH);
    for mut c in main_trace::<S>(N).columns {
        assert_eq!(c.len(), w, "the caller's trace holds the witness rows only");
        c.resize(S::TRACE_LEN, Felt::ZERO);
        rng.fill_felts(&mut c[w..]);
        columns.push(c);
    }
    for _ in 0..MASK_COLUMNS {
        let mut c = vec![Felt::ZERO; S::TRACE_LEN];
        rng.fill_felts(&mut c);
        columns.push(c);
    }
    let t = (0..QUOTIENT_SEGMENTS - 1)
        .map(|_| {
            (0..S::QUOTIENT_RANDOMIZER_LEN)
                .map(|_| {
                    let mut v = [Felt::ZERO; 4];
                    rng.fill_felts(&mut v);
                    Ext::new(v[0], v[1], v[2], v[3])
                })
                .collect()
        })
        .collect();
    let mut seed = [0u8; 32];
    rng.fill_bytes(&mut seed);
    Draws { statement_salt, columns, t, seed }
}

/// Inverse NTT on the trace domain, then the values on D0 = 7·<omega>.
fn lde_of<S: Shape>(columns: &[Vec<Felt>]) -> Vec<Vec<Felt>> {
    columns
        .iter()
        .map(|c| {
            let mut k = c.clone();
            ntt::intt(&mut k, S::OMEGA_TRACE);
            ntt::coset_evaluate(&k, S::LDE_LOG2, SHIFT)
        })
        .collect()
}

/// The points of D0, natural order.
fn points<S: Shape>() -> Vec<Felt> {
    let mut xs = Vec::with_capacity(S::LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..S::LDE_SIZE {
        xs.push(x);
        x *= S::OMEGA_LDE;
    }
    xs
}

/// The cap of a salted pair tree whose leaf j holds `lo(j)` ‖ `hi(j)`, with
/// the documented salt derivation from `seed`.
fn salted_cap<S: Shape>(tree: u8, seed: &[u8; 32], lo_hi: impl Fn(usize) -> (Vec<u8>, Vec<u8>)) -> Vec<u8> {
    let leaves = (0..S::PAIR_LEAVES)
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

fn trace_cap_of<S: Shape>(lde: &[Vec<Felt>], seed: &[u8; 32]) -> Vec<u8> {
    salted_cap::<S>(tree_id::TRACE, seed, |j| (trace_row(lde, j), trace_row(lde, j + S::PAIR_LEAVES)))
}

shape_tests!(
    the_trace_commitment_is_the_witness_rows_and_the_documented_draws,
    the_quotient_commitment_is_the_split_of_q_with_the_documented_randomizers,
    the_fri_commitments_are_the_documented_trees_of_the_folds_of_d_hat,
    perturbing_only_the_mask_row_draws_moves_the_trace_commitment,
    perturbing_only_the_randomizer_draws_moves_the_quotient_commitment_and_nothing_drawn_before,
    no_caller_can_supply_a_mask_row,
    an_air_that_leaves_fewer_than_the_minimum_mask_rows_is_refused,
);

fn the_trace_commitment_is_the_witness_rows_and_the_documented_draws<S: Fixture>() {
    let proof = prove_main::<S>(N, RUN).expect("honest proof");
    let d = replay_draws::<S>();
    assert!(statement_salt(&proof) == d.statement_salt, "the statement salt is drawn before anything else");

    let lde = lde_of::<S>(&d.columns);
    assert!(trace_cap(&proof) == trace_cap_of::<S>(&lde, &d.seed), "witness rows + drawn mask rows + R, salted");
    // Every opened row is a row of that LDE.
    let ch = challenges::<S>(&proof);
    let p = ProofView::<S>::new(&proof).unwrap();
    for (q, &pos) in ch.positions.as_ref().iter().enumerate() {
        let j = pos as usize % S::PAIR_LEAVES;
        assert!(p.query(q).trace_lo_bytes() == trace_row(&lde, j), "query {q}, x_j");
        assert!(p.query(q).trace_hi_bytes() == trace_row(&lde, j + S::PAIR_LEAVES), "query {q}, -x_j");
    }

    // Positive control: the same columns with the mask rows left at zero give
    // another cap, so the comparison above sees the mask rows.
    let w = test_witness_rows::<S>();
    let mut zeroed = d.columns.clone();
    for c in zeroed.iter_mut().take(S::CONSTRAINED_COLUMNS) {
        c[w..].fill(Felt::ZERO);
    }
    assert!(trace_cap(&proof) != trace_cap_of::<S>(&lde_of::<S>(&zeroed), &d.seed), "control: zero mask rows");
}

/// SPEC §6.2, written out: q in blocks of m coefficients (the top block takes
/// the rest), then ĉ_0 = q_0 + X^m·t_1, ĉ_i = q_i - t_i + X^m·t_(i+1),
/// ĉ_7 = q_7 - t_7. Each chunk has n coefficients.
fn split<S: Shape>(q: &[Ext], t: &[Vec<Ext>]) -> Vec<Vec<Ext>> {
    let (m, k) = (S::QUOTIENT_STRIDE, QUOTIENT_SEGMENTS);
    let mut chunks = vec![vec![Ext::ZERO; S::TRACE_LEN]; k];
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

fn horner(coeffs: &[Ext], z: Ext) -> Ext {
    coeffs.iter().rev().fold(Ext::ZERO, |acc, c| acc * z + *c)
}

/// q's coefficients from the AIR at the proof's alphas, interpolated and bounded
/// (SPEC §6.4 step 6).
fn composition_of<S: Fixture>(lde: &[Vec<Felt>], xs: &[Felt], ch: &Challenges<S>) -> Vec<Ext> {
    let view = TraceLde::<S>::new(&lde[..S::CONSTRAINED_COLUMNS], xs).expect("w_c columns on D0");
    let pi = S::main_pi(N).to_felts().unwrap();
    let mut q = ntt::coset_interpolate_ext(&<S::Main as AirProver>::composition_on_lde(&view, &ch.alphas, &pi), SHIFT);
    assert!(q[S::COMPOSITION_DEGREE_BOUND..].iter().all(|c| c.is_zero()), "q has degree < the bound");
    q.truncate(S::COMPOSITION_DEGREE_BOUND);
    q
}

fn the_quotient_commitment_is_the_split_of_q_with_the_documented_randomizers<S: Fixture>() {
    let proof = prove_main::<S>(N, RUN).expect("honest proof");
    let d = replay_draws::<S>();
    let ch = challenges::<S>(&proof);

    let lde = lde_of::<S>(&d.columns);
    let xs = points::<S>();
    let q = composition_of::<S>(&lde, &xs, &ch);

    // The chunks with the drawn t_i: their values at z are the header's ...
    let chunks = split::<S>(&q, &d.t);
    let at_z: Vec<u8> = chunks.iter().flat_map(|c| horner(c, ch.z).to_bytes()).collect();
    assert!(chunks_at_z::<S>(&proof) == at_z, "ĉ_j(z) of the split with the drawn randomizers");
    // ... and their LDE, with the drawn salts, is the quotient cap.
    let chunk_lde: Vec<Vec<Ext>> = chunks.iter().map(|c| ntt::coset_evaluate_ext(c, S::LDE_LOG2, SHIFT)).collect();
    let qrow = |p: usize| -> Vec<u8> { chunk_lde.iter().flat_map(|c| c[p].to_bytes()).collect() };
    let cap = salted_cap::<S>(tree_id::QUOTIENT, &d.seed, |j| (qrow(j), qrow(j + S::PAIR_LEAVES)));
    assert!(quotient_cap(&proof) == cap, "the quotient cap commits the randomized chunks");

    // Positive control: the same split without the randomizers gives other
    // values at z for every chunk.
    let zero_t = vec![vec![Ext::ZERO; S::QUOTIENT_RANDOMIZER_LEN]; QUOTIENT_SEGMENTS - 1];
    let plain = split::<S>(&q, &zero_t);
    let frame = ProofView::<S>::new(&proof).unwrap().ood_frame().unwrap();
    for (j, c) in plain.iter().enumerate() {
        assert_ne!(horner(c, ch.z), frame.quot[j], "chunk {j} without its randomizers");
    }
}

/// The unsalted FRI leaf of committed layer `i`, with the tree id of SPEC §4
/// written out (1 + i), not taken from the crate.
fn fri_leaf(i: usize, lo: &Ext, hi: &Ext) -> [u8; 32] {
    H::hashv(&[&[0x00, 1 + i as u8], &lo.to_bytes(), &hi.to_bytes()])
}

fn fri_cap(i: usize, layer: &[Ext]) -> Vec<u8> {
    let half = layer.len() / 2;
    CapTree::build::<H>((0..half).map(|pos| fri_leaf(i, &layer[pos], &layer[pos + half])).collect()).cap_bytes()
}

fn the_fri_commitments_are_the_documented_trees_of_the_folds_of_d_hat<S: Fixture>() {
    let proof = prove_main::<S>(N, RUN).expect("honest proof");
    let d = replay_draws::<S>();
    let ch = challenges::<S>(&proof);
    let p = ProofView::<S>::new(&proof).unwrap();

    // The committed polynomials, recomputed from the draws: the trace-tree
    // columns and the 8 randomized chunks on D0.
    let lde = lde_of::<S>(&d.columns);
    let xs = points::<S>();
    let q = composition_of::<S>(&lde, &xs, &ch);
    let chunk_lde: Vec<Vec<Ext>> =
        split::<S>(&q, &d.t).iter().map(|c| ntt::coset_evaluate_ext(c, S::LDE_LOG2, SHIFT)).collect();

    // D̂ = D + R at every point of D0, by the verifier's own per-point formula
    // (one inversion per point, where the prover batches them).
    let frame = p.ood_frame().unwrap();
    let pre = DeepPrecomp::new(ch.z, S::OMEGA_TRACE, &frame, &ch.deep).unwrap();
    let mut row = S::Row::filled(Felt::ZERO);
    let d_hat: Vec<Ext> = (0..S::LDE_SIZE)
        .map(|pos| {
            for (c, v) in row.as_mut().iter_mut().enumerate() {
                *v = lde[c][pos];
            }
            let quot: [Ext; QUOTIENT_SEGMENTS] = core::array::from_fn(|j| chunk_lde[j][pos]);
            deep_at::<S>(&pre, &ch.deep, xs[pos], &row, &quot).expect("x is off {z, z·g}")
        })
        .collect();

    // Fold 0 with beta_0, then for each committed layer: its cap, then the fold
    // with beta_i. The point of position pos in layer i is (7·omega^pos)^(2^i).
    let fold = |layer: &[Ext], i: usize, beta: Ext| -> Vec<Ext> {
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
        assert_eq!(layer.len(), S::LDE_SIZE >> i);
        assert!(p.fri_cap(i) == fri_cap(i, &layer), "layer {i}: the cap commits the fold, under tree id {}", 1 + i);
        let next = fold(&layer, i, ch.betas[i]);
        layers.push(core::mem::replace(&mut layer, next));
    }
    // Layer 5 (FINAL_DOMAIN points on 7^32·<g>) in coefficient form is the
    // final polynomial: FINAL_POLY_LEN coefficients, the others zero.
    assert_eq!(layer.len(), S::FINAL_DOMAIN);
    let coeffs = ntt::coset_interpolate_ext(&layer, SHIFT.exp(1u64 << FRI_FOLDS));
    assert!(coeffs[S::FINAL_POLY_LEN..].iter().all(|c| c.is_zero()), "layer 5 has degree < FINAL_POLY_LEN");
    assert_eq!(&coeffs[..S::FINAL_POLY_LEN], p.final_poly().unwrap().as_ref(), "the final polynomial is layer 5");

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

/// A main proof of (N, RUN) whose felt draws in `ranges` are each increased by 1.
fn proof_with_draws_moved<S: Fixture>(ranges: Vec<Range<usize>>) -> (Vec<u8>, usize) {
    let moved = move |i: usize, v: Felt| if ranges.iter().any(|r| r.contains(&i)) { v + Felt::ONE } else { v };
    let mut rng = Rewrite::new(main_rng::<S>(N, RUN), 0..usize::MAX, moved);
    let proof = prove_main_with::<S, _>(N, &mut rng).expect("any randomness gives a valid proof");
    (proof, rng.felts_drawn())
}

fn perturbing_only_the_mask_row_draws_moves_the_trace_commitment<S: Fixture>() {
    let honest = prove_main::<S>(N, RUN).expect("honest proof");
    let b = S::MASK_ROWS_MIN;
    let mask = mask_row_draws::<S>();
    let mid = S::CONSTRAINED_COLUMNS / 2;
    let cases: Vec<(String, Vec<Range<usize>>)> = vec![
        ("every mask row".into(), one(mask.clone())),
        ("column 0, lowest mask row".into(), one(0..1)),
        ("last column, last mask row".into(), one(mask.end - 1..mask.end)),
        (format!("column {mid}, every mask row"), one(mid * b..(mid + 1) * b)),
    ];
    std::thread::scope(|s| {
        for (name, ranges) in cases {
            let honest = &honest;
            s.spawn(move || {
                let (p, drawn) = proof_with_draws_moved::<S>(ranges);
                assert_eq!(drawn, t_draws::<S>().end, "{name}: prove draws exactly the documented felts");
                assert!(statement_salt(&p) == statement_salt(honest), "{name}");
                assert!(trace_cap(&p) != trace_cap(honest), "{name}: the mask rows are committed");
                assert!(verifies::<S>(&p), "{name}");
            });
        }
    });
}

fn perturbing_only_the_randomizer_draws_moves_the_quotient_commitment_and_nothing_drawn_before<S: Fixture>() {
    let honest = prove_main::<S>(N, RUN).expect("honest proof");
    let t = t_draws::<S>();
    let per_t = 4 * S::QUOTIENT_RANDOMIZER_LEN;
    // The four felts of coefficient `e` of t_(i+1).
    let coeff = |i: usize, e: usize| {
        let s = t.start + per_t * i + 4 * e;
        s..s + 4
    };
    let mut cases: Vec<(String, Vec<Range<usize>>)> = vec![("every randomizer draw".into(), one(t.clone()))];
    for i in 0..QUOTIENT_SEGMENTS - 1 {
        let s = t.start + per_t * i;
        cases.push((format!("t_{} alone", i + 1), one(s..s + per_t)));
    }
    for e in [0, S::QUOTIENT_RANDOMIZER_LEN - 1] {
        cases.push((format!("coefficient {e} of every t_i"), (0..QUOTIENT_SEGMENTS - 1).map(|i| coeff(i, e)).collect()));
    }
    assert_eq!(cases.len(), 10);
    std::thread::scope(|s| {
        for (name, ranges) in cases {
            let honest = &honest;
            s.spawn(move || {
                let (p, drawn) = proof_with_draws_moved::<S>(ranges);
                assert_eq!(drawn, t_draws::<S>().end, "{name}: prove draws exactly the documented felts");
                // Nothing drawn before the randomizers moves ...
                assert!(statement_salt(&p) == statement_salt(honest), "{name}");
                assert!(trace_cap(&p) == trace_cap(honest), "{name}: the randomizers are not in the trace tree");
                // ... and the chunks they randomize do (z moves with the cap).
                assert!(quotient_cap(&p) != quotient_cap(honest), "{name}: the randomizers are committed");
                assert!(chunks_at_z::<S>(&p) != chunks_at_z::<S>(honest), "{name}");
                assert!(verifies::<S>(&p), "{name}");
            });
        }
    });
}

fn no_caller_can_supply_a_mask_row<S: Fixture>() {
    // The trace the caller hands over holds the witness rows only.
    let w = test_witness_rows::<S>();
    assert_eq!(<S::Main as AirProver>::WITNESS_ROWS, w);
    assert_eq!(w, S::SPEC_MAX_WITNESS_ROWS);
    assert!(main_trace::<S>(N).columns.iter().all(|c| c.len() == w));
    let pi = S::main_pi(N);
    let refused = |rows: usize, cols: usize| {
        let mut t = main_trace::<S>(N);
        t.columns.resize(cols, vec![Felt::ZERO; w]);
        for c in t.columns.iter_mut() {
            c.resize(rows, Felt::ONE);
        }
        let input = ProverInput { trace: &t, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
        prove::<S::Main, H, _>(&input, &mut main_rng::<S>(N, RUN)).map(|p| p.len()) == Err(Error::Air)
    };
    // Full columns (mask rows supplied), one row too many or too few, one
    // column too many or too few: refused.
    let wc = S::CONSTRAINED_COLUMNS;
    assert!(refused(S::TRACE_LEN, wc), "a trace with its mask rows filled in");
    assert!(refused(w + 1, wc));
    assert!(refused(w - 1, wc));
    assert!(refused(w, wc + 1));
    assert!(refused(w, wc - 1));
    // Control: the witness rows alone prove.
    assert!(!refused(w, wc));
}

/// The main test AIR declaring one witness row more: MASK_ROWS_MIN - 1 mask
/// rows per column.
struct ShortMaskAir<S: Fixture>(core::marker::PhantomData<S>);

impl<S: Fixture> AirV2 for ShortMaskAir<S> {
    type Shape = S;
    const CIRCUIT_ID: u16 = <S::Main as AirV2>::CIRCUIT_ID;
    const NUM_PUBLIC_INPUTS: usize = <S::Main as AirV2>::NUM_PUBLIC_INPUTS;
    const NUM_CONSTRAINTS: usize = <S::Main as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(z: Ext, cur: &S::Cols, next: &S::Cols, alphas: &S::Alphas, pi: &S::PiFelts) -> Result<Ext, Error> {
        <S::Main as AirV2>::quotient_at_z(z, cur, next, alphas, pi)
    }
}

impl<S: Fixture> AirProver for ShortMaskAir<S> {
    const WITNESS_ROWS: usize = <S::Main as AirProver>::WITNESS_ROWS + 1;
    /// The main AIR's row check on the main AIR's witness rows: the extra row
    /// W this AIR declares is read by no constraint, so the check holds on an
    /// honest trace and `prove`'s refusal is the mask-row guard's alone (the
    /// main AIR's own check, which wants exactly W rows, would refuse first).
    fn rows_hold(trace: &Trace, pi: &S::PiFelts) -> bool {
        let w = <S::Main as AirProver>::WITNESS_ROWS;
        let main = Trace { columns: trace.columns.iter().map(|c| c[..w.min(c.len())].to_vec()).collect() };
        <S::Main as AirProver>::rows_hold(&main, pi)
    }
    fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &S::Alphas, pi: &S::PiFelts) -> Vec<Ext> {
        <S::Main as AirProver>::composition_on_lde(lde, alphas, pi)
    }
}

fn an_air_that_leaves_fewer_than_the_minimum_mask_rows_is_refused<S: Fixture>() {
    assert_eq!(S::TRACE_LEN - <ShortMaskAir<S> as AirProver>::WITNESS_ROWS, S::SPEC_MASK_ROWS_MIN - 1);
    let mut trace = main_trace::<S>(N);
    for c in trace.columns.iter_mut() {
        c.push(Felt::ZERO); // row W: no transition of the test AIR reads it
    }
    let pi = S::main_pi(N);
    // The trace is the AIR's witness rows and its row check holds on them, so
    // the only refusal left in `prove` is the guard on the mask-row count
    // (A4b): without it, this AIR would prove.
    assert!(trace.is_well_formed::<S>(<ShortMaskAir<S> as AirProver>::WITNESS_ROWS));
    assert!(<ShortMaskAir<S> as AirProver>::rows_hold(&trace, &pi.to_felts().unwrap()));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    // Ok(PROOF_BYTES) would mean the proof was made with MASK_ROWS_MIN - 1 mask rows per column.
    let got = prove::<ShortMaskAir<S>, H, _>(&input, &mut main_rng::<S>(N, RUN)).map(|p| p.len());
    assert_eq!(got, Err(Error::Air));
}
