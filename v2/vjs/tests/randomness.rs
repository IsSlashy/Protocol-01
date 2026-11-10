//! compact-v2 SPEC 16 on the real AIR: the prover's randomness is the
//! randomness it commits, for VJS proofs on profile V61 (the tests of
//! compact-v2's `tests/randomness.rs`, with the VJS witness rows in place of
//! the test AIR's):
//!
//! - the trace cap, recomputed from the VJS witness rows and a replay of the
//!   documented draws (statement salt, the mask rows W..n column by column,
//!   R, the randomizers, the seed), is the proof's, and so is every opened row;
//! - the quotient cap and the chunks at z, recomputed from the VJS
//!   composition with the drawn randomizers, are the proof's;
//! - the FRI caps are the unsalted trees of the folds of D̂ = D + R, and the
//!   final polynomial is layer 5;
//! - moving only the mask-row draws moves the trace cap; moving only the
//!   randomizer draws moves the quotient cap and the chunks at z and nothing
//!   drawn before them; every such proof still verifies;
//! - no caller can supply a mask row, and an AIR that leaves fewer than the
//!   shape's minimum mask rows is refused.
//!
//! Each recomputation carries a positive control.
#![cfg(feature = "prover")]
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
use p01_compact_v2::test_air::HashDrbg;
use p01_compact_v2::verify::{replay_transcript, Challenges};
use p01_compact_v2::{Error, Ext, Felt, Shape};
use p01_transcript_v2::{Sha256, Sha2Backend as H};
use p01_vjs::layout::WITNESS_ROWS;
use p01_vjs::VjsAir;

macro_rules! on_v61 {
    ($($name:ident),* $(,)?) => {
        $(
            mod $name {
                #[test]
                fn profile_v61() {
                    super::$name::<p01_compact_v2::params::ProfileV61>()
                }
            }
        )*
    };
}

const TAG: &str = "randomness";

fn source() -> HashDrbg {
    rng(TAG)
}

fn sc() -> Scenario {
    payment()
}

fn trace_cap(p: &[u8]) -> &[u8] {
    &p[H_TRACE_CAP..H_TRACE_CAP + COMMITMENT_BYTES]
}
fn quotient_cap(p: &[u8]) -> &[u8] {
    &p[H_QUOTIENT_CAP..H_QUOTIENT_CAP + COMMITMENT_BYTES]
}
fn statement_salt(p: &[u8]) -> &[u8] {
    &p[H_SALT..H_SALT + 32]
}
fn chunks_at_z<S: Shape>(p: &[u8]) -> &[u8] {
    let off = H_OOD + 2 * S::CONSTRAINED_COLUMNS * EXT_BYTES;
    &p[off..off + QUOTIENT_SEGMENTS * EXT_BYTES]
}

fn proof_with<S: Shape, R: Csprng>(rng: &mut R) -> Result<Vec<u8>, Error> {
    let b = honest(&sc());
    prove_trace::<S>(&b.trace, &b.public, rng)
}

fn challenges<S: Shape>(proof: &[u8]) -> Challenges<S> {
    let st = statement::<S>(&sc().p);
    let digest = digest_for_proof::<S, H>(proof, &st, &DEPLOYMENT, &SUBMITTER).expect("digest");
    replay_transcript::<S, H>(&digest, &ProofView::<S>::new(proof).expect("view")).expect("replay")
}

struct Draws {
    statement_salt: [u8; 32],
    columns: Vec<Vec<Felt>>,
    t: Vec<Vec<Ext>>,
    seed: [u8; 32],
}

fn replay_draws<S: Shape>() -> Draws {
    let mut rng = source();
    let mut statement_salt = [0u8; 32];
    rng.fill_bytes(&mut statement_salt);
    let mut columns: Vec<Vec<Felt>> = Vec::with_capacity(S::TRACE_TREE_WIDTH);
    for mut c in honest(&sc()).trace.columns {
        assert_eq!(c.len(), WITNESS_ROWS, "the caller's trace holds the witness rows only");
        c.resize(S::TRACE_LEN, Felt::ZERO);
        rng.fill_felts(&mut c[WITNESS_ROWS..]);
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

fn points<S: Shape>() -> Vec<Felt> {
    let mut xs = Vec::with_capacity(S::LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..S::LDE_SIZE {
        xs.push(x);
        x *= S::OMEGA_LDE;
    }
    xs
}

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

on_v61!(
    the_trace_commitment_is_the_vjs_witness_rows_and_the_documented_draws,
    the_quotient_commitment_is_the_split_of_the_vjs_composition_with_the_documented_randomizers,
    the_fri_commitments_are_the_documented_trees_of_the_folds_of_d_hat,
    perturbing_only_the_mask_row_draws_moves_the_trace_commitment,
    perturbing_only_the_randomizer_draws_moves_the_quotient_commitment_and_nothing_drawn_before,
    no_caller_can_supply_a_mask_row,
    an_air_that_leaves_fewer_than_the_minimum_mask_rows_is_refused,
);

fn the_trace_commitment_is_the_vjs_witness_rows_and_the_documented_draws<S: Shape>() {
    let proof = proof_with::<S, _>(&mut source()).expect("honest proof");
    let d = replay_draws::<S>();
    assert!(statement_salt(&proof) == d.statement_salt);
    let lde = lde_of::<S>(&d.columns);
    assert!(trace_cap(&proof) == trace_cap_of::<S>(&lde, &d.seed), "witness rows + drawn mask rows + R, salted");
    let ch = challenges::<S>(&proof);
    let p = ProofView::<S>::new(&proof).unwrap();
    for (q, &pos) in ch.positions.as_ref().iter().enumerate() {
        let j = pos as usize % S::PAIR_LEAVES;
        assert!(p.query(q).trace_lo_bytes() == trace_row(&lde, j), "query {q}, x_j");
        assert!(p.query(q).trace_hi_bytes() == trace_row(&lde, j + S::PAIR_LEAVES), "query {q}, -x_j");
    }
    let mut zeroed = d.columns.clone();
    for c in zeroed.iter_mut().take(S::CONSTRAINED_COLUMNS) {
        c[WITNESS_ROWS..].fill(Felt::ZERO);
    }
    assert!(trace_cap(&proof) != trace_cap_of::<S>(&lde_of::<S>(&zeroed), &d.seed), "control: zero mask rows");
}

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

fn composition_of<S: Shape>(lde: &[Vec<Felt>], xs: &[Felt], ch: &Challenges<S>) -> Vec<Ext> {
    let view = TraceLde::<S>::new(&lde[..S::CONSTRAINED_COLUMNS], xs).expect("w_c columns on D0");
    let pi = statement::<S>(&sc().p).to_felts().unwrap();
    let mut q = ntt::coset_interpolate_ext(&<VjsAir<S> as AirProver>::composition_on_lde(&view, &ch.alphas, &pi), SHIFT);
    assert!(q[S::COMPOSITION_DEGREE_BOUND..].iter().all(|c| c.is_zero()), "q has degree < the bound");
    q.truncate(S::COMPOSITION_DEGREE_BOUND);
    q
}

fn the_quotient_commitment_is_the_split_of_the_vjs_composition_with_the_documented_randomizers<S: Shape>() {
    let proof = proof_with::<S, _>(&mut source()).expect("honest proof");
    let d = replay_draws::<S>();
    let ch = challenges::<S>(&proof);
    let lde = lde_of::<S>(&d.columns);
    let xs = points::<S>();
    let q = composition_of::<S>(&lde, &xs, &ch);
    let chunks = split::<S>(&q, &d.t);
    let at_z: Vec<u8> = chunks.iter().flat_map(|c| horner(c, ch.z).to_bytes()).collect();
    assert!(chunks_at_z::<S>(&proof) == at_z, "the chunks at z of the split with the drawn randomizers");
    let chunk_lde: Vec<Vec<Ext>> = chunks.iter().map(|c| ntt::coset_evaluate_ext(c, S::LDE_LOG2, SHIFT)).collect();
    let qrow = |p: usize| -> Vec<u8> { chunk_lde.iter().flat_map(|c| c[p].to_bytes()).collect() };
    let cap = salted_cap::<S>(tree_id::QUOTIENT, &d.seed, |j| (qrow(j), qrow(j + S::PAIR_LEAVES)));
    assert!(quotient_cap(&proof) == cap, "the quotient cap commits the randomized chunks");
    let zero_t = vec![vec![Ext::ZERO; S::QUOTIENT_RANDOMIZER_LEN]; QUOTIENT_SEGMENTS - 1];
    let plain = split::<S>(&q, &zero_t);
    let frame = ProofView::<S>::new(&proof).unwrap().ood_frame().unwrap();
    for (j, c) in plain.iter().enumerate() {
        assert_ne!(horner(c, ch.z), frame.quot[j], "control: chunk {j} without its randomizers");
    }
}

fn fri_leaf(i: usize, lo: &Ext, hi: &Ext) -> [u8; 32] {
    H::hashv(&[&[0x00, 1 + i as u8], &lo.to_bytes(), &hi.to_bytes()])
}

fn fri_cap(i: usize, layer: &[Ext]) -> Vec<u8> {
    let half = layer.len() / 2;
    CapTree::build::<H>((0..half).map(|pos| fri_leaf(i, &layer[pos], &layer[pos + half])).collect()).cap_bytes()
}

fn the_fri_commitments_are_the_documented_trees_of_the_folds_of_d_hat<S: Shape>() {
    let proof = proof_with::<S, _>(&mut source()).expect("honest proof");
    let d = replay_draws::<S>();
    let ch = challenges::<S>(&proof);
    let p = ProofView::<S>::new(&proof).unwrap();
    let lde = lde_of::<S>(&d.columns);
    let xs = points::<S>();
    let q = composition_of::<S>(&lde, &xs, &ch);
    let chunk_lde: Vec<Vec<Ext>> =
        split::<S>(&q, &d.t).iter().map(|c| ntt::coset_evaluate_ext(c, S::LDE_LOG2, SHIFT)).collect();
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
        assert!(p.fri_cap(i) == fri_cap(i, &layer), "layer {i}");
        let next = fold(&layer, i, ch.betas[i]);
        layers.push(core::mem::replace(&mut layer, next));
    }
    let coeffs = ntt::coset_interpolate_ext(&layer, SHIFT.exp(1u64 << FRI_FOLDS));
    assert!(coeffs[S::FINAL_POLY_LEN..].iter().all(|c| c.is_zero()));
    assert_eq!(&coeffs[..S::FINAL_POLY_LEN], p.final_poly().unwrap().as_ref(), "the final polynomial is layer 5");
    for (k, l) in layers.iter().enumerate() {
        let i = k + 1;
        let other = if i < FRI_COMMITTED_LAYERS { i + 1 } else { 1 };
        assert!(p.fri_cap(i) != fri_cap(other, l), "control: layer {i} under the id of layer {other}");
    }
}

/// A deterministic source whose felt draws in `ranges` are moved by one.
struct Moved {
    inner: HashDrbg,
    ranges: Vec<Range<usize>>,
    seen: usize,
}

impl Csprng for Moved {
    fn fill_felts(&mut self, out: &mut [Felt]) {
        self.inner.fill_felts(out);
        for v in out.iter_mut() {
            if self.ranges.iter().any(|r| r.contains(&self.seen)) {
                *v += Felt::ONE;
            }
            self.seen += 1;
        }
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        self.inner.fill_bytes(out);
    }
}

fn mask_draws<S: Shape>() -> Range<usize> {
    0..S::CONSTRAINED_COLUMNS * (S::TRACE_LEN - WITNESS_ROWS)
}
fn t_draws<S: Shape>() -> Range<usize> {
    let r_end = mask_draws::<S>().end + MASK_COLUMNS * S::TRACE_LEN;
    r_end..r_end + 4 * (QUOTIENT_SEGMENTS - 1) * S::QUOTIENT_RANDOMIZER_LEN
}

fn moved_proof<S: Shape>(ranges: Vec<Range<usize>>) -> (Vec<u8>, usize) {
    let mut rng = Moved { inner: source(), ranges, seen: 0 };
    let proof = proof_with::<S, _>(&mut rng).expect("any randomness gives a valid proof");
    (proof, rng.seen)
}

fn verifies<S: Shape>(proof: &[u8]) -> bool {
    verify::<S>(proof, &sc().p).is_ok()
}

/// One range of draws, as the list `moved_proof` takes.
fn one(r: Range<usize>) -> Vec<Range<usize>> {
    vec![r]
}

fn perturbing_only_the_mask_row_draws_moves_the_trace_commitment<S: Shape>() {
    let honest_p = proof_with::<S, _>(&mut source()).unwrap();
    let b = S::TRACE_LEN - WITNESS_ROWS;
    let mask = mask_draws::<S>();
    let mid = S::CONSTRAINED_COLUMNS / 2;
    let cases: Vec<(String, Vec<Range<usize>>)> = vec![
        ("every mask row".into(), vec![mask.clone()]),
        ("column 0, lowest mask row".into(), one(0..1)),
        ("last column, last mask row".into(), one(mask.end - 1..mask.end)),
        (format!("column {mid}, every mask row"), one(mid * b..(mid + 1) * b)),
    ];
    for (name, ranges) in cases {
        let (p, drawn) = moved_proof::<S>(ranges);
        assert_eq!(drawn, t_draws::<S>().end, "{name}: prove draws exactly the documented felts");
        assert!(statement_salt(&p) == statement_salt(&honest_p), "{name}");
        assert!(trace_cap(&p) != trace_cap(&honest_p), "{name}: the mask rows are committed");
        assert!(verifies::<S>(&p), "{name}");
    }
}

fn perturbing_only_the_randomizer_draws_moves_the_quotient_commitment_and_nothing_drawn_before<S: Shape>() {
    let honest_p = proof_with::<S, _>(&mut source()).unwrap();
    let t = t_draws::<S>();
    let per_t = 4 * S::QUOTIENT_RANDOMIZER_LEN;
    let mut cases: Vec<(String, Vec<Range<usize>>)> = vec![("every randomizer draw".into(), vec![t.clone()])];
    for i in [0, QUOTIENT_SEGMENTS - 2] {
        let s = t.start + per_t * i;
        cases.push((format!("t_{} alone", i + 1), one(s..s + per_t)));
    }
    for e in [0, S::QUOTIENT_RANDOMIZER_LEN - 1] {
        cases.push((
            format!("coefficient {e} of every t_i"),
            (0..QUOTIENT_SEGMENTS - 1).map(|i| t.start + per_t * i + 4 * e..t.start + per_t * i + 4 * e + 4).collect(),
        ));
    }
    for (name, ranges) in cases {
        let (p, drawn) = moved_proof::<S>(ranges);
        assert_eq!(drawn, t_draws::<S>().end, "{name}");
        assert!(statement_salt(&p) == statement_salt(&honest_p), "{name}");
        assert!(trace_cap(&p) == trace_cap(&honest_p), "{name}: the randomizers are not in the trace tree");
        assert!(quotient_cap(&p) != quotient_cap(&honest_p), "{name}: the randomizers are committed");
        assert!(chunks_at_z::<S>(&p) != chunks_at_z::<S>(&honest_p), "{name}");
        assert!(verifies::<S>(&p), "{name}");
    }
}

fn no_caller_can_supply_a_mask_row<S: Shape>() {
    assert_eq!(<VjsAir<S> as AirProver>::WITNESS_ROWS, WITNESS_ROWS);
    let b = honest(&sc());
    let st = statement::<S>(&b.public);
    let refused = |rows: usize, cols: usize| {
        let mut t = honest(&sc()).trace;
        t.columns.resize(cols, vec![Felt::ZERO; WITNESS_ROWS]);
        for c in t.columns.iter_mut() {
            c.resize(rows, Felt::ONE);
        }
        let input = ProverInput { trace: &t, public_inputs: &st, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
        prove::<VjsAir<S>, H, _>(&input, &mut source()).map(|p| p.len()) == Err(Error::Air)
    };
    let wc = S::CONSTRAINED_COLUMNS;
    assert!(refused(S::TRACE_LEN, wc), "a trace with its mask rows filled in");
    assert!(refused(WITNESS_ROWS + 1, wc));
    assert!(refused(WITNESS_ROWS - 1, wc));
    assert!(refused(WITNESS_ROWS, wc + 1));
    assert!(refused(WITNESS_ROWS, wc - 1));
    assert!(!refused(WITNESS_ROWS, wc), "control: the witness rows alone prove");
}

/// The VJS AIR declaring as many witness rows as leave one mask row less than
/// the shape's minimum.
struct ShortMask<S: Shape>(core::marker::PhantomData<S>);

impl<S: Shape> AirV2 for ShortMask<S> {
    type Shape = S;
    const CIRCUIT_ID: u16 = <VjsAir<S> as AirV2>::CIRCUIT_ID;
    const NUM_PUBLIC_INPUTS: usize = 40;
    const NUM_CONSTRAINTS: usize = <VjsAir<S> as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(z: Ext, cur: &S::Cols, next: &S::Cols, alphas: &S::Alphas, pi: &S::PiFelts) -> Result<Ext, Error> {
        <VjsAir<S> as AirV2>::quotient_at_z(z, cur, next, alphas, pi)
    }
}

impl<S: Shape> AirProver for ShortMask<S> {
    const WITNESS_ROWS: usize = S::MAX_WITNESS_ROWS + 1;
    fn rows_hold(trace: &Trace, pi: &S::PiFelts) -> bool {
        <VjsAir<S> as AirProver>::rows_hold(trace, pi)
    }
    fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &S::Alphas, pi: &S::PiFelts) -> Vec<Ext> {
        <VjsAir<S> as AirProver>::composition_on_lde(lde, alphas, pi)
    }
}

fn an_air_that_leaves_fewer_than_the_minimum_mask_rows_is_refused<S: Shape>() {
    assert_eq!(S::TRACE_LEN - <ShortMask<S> as AirProver>::WITNESS_ROWS, S::MASK_ROWS_MIN - 1);
    let mut trace = honest(&sc()).trace;
    for c in trace.columns.iter_mut() {
        c.resize(<ShortMask<S> as AirProver>::WITNESS_ROWS, Felt::ZERO);
    }
    let st = statement::<S>(&sc().p);
    // The row check holds (the VJS check reads the first WITNESS_ROWS rows and
    // no constraint reads the extra one): the refusal is the mask-row guard's.
    assert!(<ShortMask<S> as AirProver>::rows_hold(&trace, &st.to_felts().unwrap()));
    let input = ProverInput { trace: &trace, public_inputs: &st, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    assert_eq!(prove::<ShortMask<S>, H, _>(&input, &mut source()).map(|p| p.len()), Err(Error::Air));
    // And the VJS AIR itself keeps at least the minimum on both shapes.
    assert!(S::TRACE_LEN - WITNESS_ROWS >= S::MASK_ROWS_MIN);
    let _ = <VjsAir<S> as AirV2>::CIRCUIT_ID;
    let _ = CIRCUIT_VJS;
}
