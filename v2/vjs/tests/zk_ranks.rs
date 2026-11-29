//! WP7 V2, V3 and V5 (compact-v2 SPEC 12.7) and the Galois-closure step of
//! Theorem H, on the VJS AIR at V61 (n = 4,096, F_p^4) and real query layouts (the
//! challenges of real VJS proofs, okinds 0, 1 and 2, plus one layout with a
//! forced coincidence). The mask rows, R and the chunk randomizers are
//! measured from the prover's own draw functions with a counting CSPRNG, not
//! taken from constants. Each rank test has a control that must lose rank.
#![cfg(feature = "prover")]
mod common;
mod zk;

use std::collections::BTreeSet;

use common::*;
use p01_compact_v2::params::QUOTIENT_SEGMENTS;
use p01_compact_v2::prover::{draw_chunk_randomizers, draw_mask_columns, draw_mask_rows, randomized_split, AirProver, Csprng, Trace};
use p01_compact_v2::shape::Shape;
use p01_compact_v2::verify::Challenges;
use p01_compact_v2::{Ext, Felt};
use p01_transcript_v2::Sha2Backend;
use zk::*;

/// Felts 1, 2, 3, ... in draw order.
struct Counter(u64);
impl Csprng for Counter {
    fn fill_felts(&mut self, out: &mut [Felt]) {
        for f in out.iter_mut() {
            self.0 += 1;
            *f = Felt::from_canonical(self.0).unwrap();
        }
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        out.iter_mut().for_each(|b| *b = 0xA5);
    }
}

const N: usize = <S as Shape>::TRACE_LEN;
const W: usize = <A as AirProver>::WITNESS_ROWS;

/// The rows of each constrained column the prover fills from the CSPRNG.
fn measured_mask_rows() -> Vec<usize> {
    let trace = Trace { columns: vec![vec![Felt::ZERO; W]; WC] };
    let cols = draw_mask_rows::<S, _>(&trace, W, &mut Counter(0));
    let sets: Vec<Vec<usize>> = cols.iter().map(|c| (0..N).filter(|&r| !c[r].is_zero()).collect()).collect();
    assert!(sets.iter().all(|s| *s == sets[0]), "every column has the same mask rows");
    assert_eq!(sets.len(), WC);
    sets[0].clone()
}

fn real_layouts() -> Vec<(String, Challenges<S>)> {
    let mut v: Vec<(String, Challenges<S>)> = [("payment", payment()), ("claim", claim()), ("envelope_draw", envelope_draw())]
        .into_iter()
        .map(|(n, sc)| {
            let pr = prove_h::<Sha2Backend>(&honest(&sc), &mut rng(&format!("v2-{n}")));
            (n.to_string(), challenges_h::<Sha2Backend>(&pr, &sc.p))
        })
        .collect();
    let sc = payment();
    oracle::set(Some(program("v2-coincidence", Some(positions_with_coincidence(4_321)), 1)));
    let pr = prove_h::<Prog>(&honest(&sc), &mut rng("v2-coincidence"));
    v.push(("forced coincidence".into(), challenges_h::<Prog>(&pr, &sc.p)));
    oracle::set(None);
    #[cfg(feature = "stock-transfer")]
    v.push(("stock assignment".into(), stock_layout()));
    v
}

#[cfg(feature = "stock-transfer")]
fn stock_layout() -> Challenges<S> {
    use p01_compact_v2::proof::ProofView;
    use p01_compact_v2::prover::{prove, ProverInput};
    use p01_compact_v2::statement::digest_for_proof;
    use p01_compact_v2::verify::replay_transcript;
    use p01_vjs::stock_transfer::prover::{build, owner_key, StockTransferWitness};
    use p01_vjs::stock_transfer::{stock_scope, StockTransferAir};

    assert_eq!(<StockTransferAir as AirProver>::WITNESS_ROWS, W);
    let mut f = Felts::new("stock rank test");
    let note = StockTransferWitness {
        spending_key: f.arr(),
        lot_serial: f.arr(),
        old_blind: f.arr(),
        new_owner: owner_key(f.arr()),
        new_blind: f.arr(),
        index: 1,
        siblings: core::array::from_fn(|_| f.arr()),
    };
    let scope = stock_scope::<Sha2Backend>(&DEPLOYMENT, 1);
    let (assignment, trace) = build(&note, scope, f.arr()).unwrap();
    let public = assignment.public();
    let input = ProverInput { trace: &trace, public_inputs: &public, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let proof = prove::<StockTransferAir, Sha2Backend, _>(&input, &mut rng("stock-ranks")).unwrap();
    let digest = digest_for_proof::<S, Sha2Backend>(&proof, &public, &DEPLOYMENT, &SUBMITTER).unwrap();
    replay_transcript::<S, Sha2Backend>(&digest, &ProofView::new(&proof).unwrap()).unwrap()
}

fn rank_base(mut m: Vec<Vec<Felt>>) -> usize {
    let cols = m.first().map_or(0, |r| r.len());
    let mut r = 0;
    for c in 0..cols {
        let Some(p) = (r..m.len()).find(|&i| !m[i][c].is_zero()) else { continue };
        m.swap(r, p);
        let inv = m[r][c].inv().unwrap();
        let pivot = m[r].clone();
        for (i, row) in m.iter_mut().enumerate() {
            if i != r && !row[c].is_zero() {
                let f = row[c] * inv;
                row.iter_mut().zip(pivot.iter()).for_each(|(a, b)| *a -= f * *b);
            }
        }
        r += 1;
    }
    r
}

fn rank_ext(mut m: Vec<Vec<Ext>>) -> usize {
    let cols = m.first().map_or(0, |r| r.len());
    let mut r = 0;
    for c in 0..cols {
        let Some(p) = (r..m.len()).find(|&i| !m[i][c].is_zero()) else { continue };
        m.swap(r, p);
        let inv = m[r][c].inv().unwrap();
        let pivot = m[r].clone();
        for (i, row) in m.iter_mut().enumerate() {
            if i != r && !row[c].is_zero() {
                let f = row[c] * inv;
                row.iter_mut().zip(pivot.iter()).for_each(|(a, b)| *a -= f * *b);
            }
        }
        r += 1;
    }
    r
}

/// L_r(u) = (w^r / n)(u^n - 1)/(u - w^r): the weight of trace row r in T(u).
fn lagrange(u: Ext, r: usize) -> Ext {
    let wr = <S as Shape>::OMEGA_TRACE.exp(r as u64);
    let n_inv = Felt::from_canonical(N as u64).unwrap().inv().unwrap();
    (u.exp_u64(N as u64) - Ext::ONE).mul_base(wr * n_inv) * (u - Ext::from_base(wr)).inv().unwrap()
}

/// The F_p-linear map from the mask-row values of one column to its values
/// at the closure of {z, z·g} ∪ {±x_j} ∪ {±g·x_j}: one row per base point,
/// four per extension point (the coordinates of T(u) in F_p^4). Returns
/// (matrix, dims).
fn closure_matrix(ch: &Challenges<S>, mask: &[usize]) -> (Vec<Vec<Felt>>, usize) {
    let open = opened(ch.positions.as_ref());
    let base: BTreeSet<usize> = open.iter().flat_map(|&i| [i, (i + B) % L]).collect();
    let mut m = Vec::new();
    for &i in &base {
        m.push(mask.iter().map(|&r| lagrange(Ext::from_base(x_of(i)), r).coeffs()[0]).collect());
    }
    for u in [ch.z, ch.z.mul_base(<S as Shape>::OMEGA_TRACE)] {
        let l: Vec<[Felt; 4]> = mask.iter().map(|&r| lagrange(u, r).coeffs()).collect();
        for k in 0..4 {
            m.push(l.iter().map(|c| c[k]).collect());
        }
    }
    let dims = m.len();
    (m, dims)
}

#[test]
fn v2_each_column_s_mask_rows_reach_full_rank_at_the_galois_closure_of_real_layouts() {
    let mask = measured_mask_rows();
    assert_eq!(mask, (W..N).collect::<Vec<_>>(), "the mask rows are W..n");
    assert_eq!(mask.len(), <S as Shape>::MASK_ROWS_MIN, "b = 252 at V61");
    for (name, ch) in real_layouts() {
        let (m, dims) = closure_matrix(&ch, &mask);
        assert!(dims <= 4 * <S as Shape>::NUM_QUERIES + 2 * 4);
        let r = rank_base(m.clone());
        // Control: one mask row fewer (b = 251) must lose rank when dims = 252.
        let short: Vec<Vec<Felt>> = m.iter().map(|row| row[1..].to_vec()).collect();
        let r_short = rank_base(short);
        println!("V2 {name}: closure dims {dims}, rank {r} with b = {}; control b = {}: rank {r_short}", mask.len(), mask.len() - 1);
        assert_eq!(r, dims, "{name}: the mask rows must cover the closure (A4b, HK24 Lemma 1)");
        if dims == mask.len() {
            assert!(r_short < dims, "{name}: control must lose rank");
        }
        // The Galois-closure step on the real z: the 8 extension points (4
        // conjugates of z, 4 of z·g) are pairwise distinct and none lies in H.
        let zg = ch.z.mul_base(<S as Shape>::OMEGA_TRACE);
        let pts = [
            ch.z,
            ch.z.frobenius(),
            ch.z.frobenius2(),
            ch.z.frobenius3(),
            zg,
            zg.frobenius(),
            zg.frobenius2(),
            zg.frobenius3(),
        ];
        for (i, a) in pts.iter().enumerate() {
            assert!(!a.is_base() && a.exp_u64(N as u64) != Ext::ONE, "{name}: closure point in H or in F_p");
            assert!(pts[i + 1..].iter().all(|b| a != b), "{name}: two closure points coincide");
        }
    }
}

#[test]
fn v3_the_chunk_randomizers_reach_full_rank_at_z_and_the_opened_points_and_the_split_is_triangular() {
    let t = draw_chunk_randomizers::<S, _>(&mut Counter(0));
    assert_eq!(t.len(), QUOTIENT_SEGMENTS - 1);
    let hp: Vec<usize> = t.iter().map(|ti| ti.iter().filter(|c| !c.is_zero()).count()).collect();
    assert!(hp.iter().all(|&h| h == <S as Shape>::QUOTIENT_RANDOMIZER_MIN), "measured h_p {hp:?}, minimum 123");
    let h = hp[0];
    let layouts = real_layouts();
    for (name, ch) in layouts.iter() {
        let mut pts = vec![ch.z];
        for i in opened(ch.positions.as_ref()) {
            pts.push(Ext::from_base(x_of(i)));
        }
        let vand = |cols: usize| -> Vec<Vec<Ext>> {
            pts.iter().map(|p| (0..cols).map(|e| p.exp_u64(e as u64)).collect()).collect()
        };
        let r = rank_ext(vand(h));
        let r_short = rank_ext(vand(h - 1));
        println!("V3 {name}: {} points, Vandermonde rank {r} at h_p = {h}; control h_p = {}: rank {r_short}", pts.len(), h - 1);
        assert_eq!(r, pts.len());
        if pts.len() == h {
            assert!(r_short < pts.len(), "{name}: control must lose rank");
        }
    }
    // The split is triangular with diagonal p^m: t_i = X^e moves chunk i by
    // p^(m+e) and chunk i+1 by -p^e, nothing else.
    let z = layouts[0].1.z;
    let m = <S as Shape>::QUOTIENT_STRIDE as u64;
    let q = vec![Ext::ZERO; 1];
    for (i, e) in [(0usize, 0usize), (3, 50), (6, 122)] {
        let mut t = vec![vec![Ext::ZERO; <S as Shape>::QUOTIENT_RANDOMIZER_LEN]; QUOTIENT_SEGMENTS - 1];
        t[i][e] = Ext::ONE;
        let c = randomized_split::<S>(&q, &t).unwrap();
        let at: Vec<Ext> = c.iter().map(|ck| ck.iter().rev().fold(Ext::ZERO, |a, x| a * z + *x)).collect();
        for (k, v) in at.iter().enumerate() {
            let want = if k == i { z.exp_u64(m + e as u64) } else if k == i + 1 { -z.exp_u64(e as u64) } else { Ext::ZERO };
            assert_eq!(*v, want, "chunk {k} for t_{i} = X^{e}");
        }
        assert!(c.iter().all(|ck| ck.len() == N));
    }
}

#[test]
fn v5_r_is_drawn_whole_and_does_not_depend_on_the_witness() {
    // Provenance: all 4n entries of R are the CSPRNG's draws, in order.
    let r = draw_mask_columns::<S, _>(&mut Counter(0));
    let flat: Vec<u64> = r.iter().flatten().map(|f| f.as_u64()).collect();
    assert_eq!(flat, (1..=4 * N as u64).collect::<Vec<_>>(), "no row of R fixed");
    // Two witnesses, one challenge tuple, one CSPRNG stream: R's opened felts
    // are equal and the constrained felts are not; another stream moves R.
    oracle::set(Some(program("v5", None, 2)));
    let (a, b) = (payment(), claim());
    let pa = prove_h::<Prog>(&honest(&a), &mut rng("v5"));
    let pb = prove_h::<Prog>(&honest(&b), &mut rng("v5"));
    let pc = prove_h::<Prog>(&honest(&a), &mut rng("v5-other"));
    let pos = challenges_h::<Prog>(&pa, &a.p).positions;
    assert_eq!(pos, challenges_h::<Prog>(&pb, &b.p).positions);
    let (oa, ob, oc) = (openings(&pa, &pos), openings(&pb, &pos), openings(&pc, &pos));
    let mut same_r = 0;
    for (i, x) in oa.iter() {
        assert_eq!(x.row[WC..], ob[i].row[WC..], "R at x_{i} must not depend on the witness");
        assert_ne!(x.row[..WC], ob[i].row[..WC], "control: the witnesses differ at x_{i}");
        assert!(x.row[WC..].iter().zip(oc[i].row[WC..].iter()).all(|(u, v)| u != v), "control: a fresh stream moves R");
        same_r += 1;
    }
    println!("V5: R drawn whole ({} felts); {same_r} opened rows, R equal across two witnesses, moved by a fresh stream", flat.len());
}
