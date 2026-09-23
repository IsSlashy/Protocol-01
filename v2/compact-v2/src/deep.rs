//! The layer-0 function the verifier evaluates at each opened point (SPEC.md §6).
//!
//!   D(x) = sum_c gamma_c  (T_c(x) - T_c(z))   / (x - z)
//!        + sum_c gamma'_c (T_c(x) - T_c(z·g)) / (x - z·g)
//!        + sum_j delta_j  (q̂_j(x) - q̂_j(z))  / (x - z)
//!   D̂(x) = D(x) + R(x)
//!
//! c runs over the 31 constrained columns only; j over the 8 randomized
//! quotient chunks. R is the FRI mask polynomial (HK24 Protocol 2, Lemma 2,
//! https://eprint.iacr.org/2024/1037): its three coordinates are the last three
//! felts of every trace-tree row, it has no out-of-domain value and no DEEP
//! term, and it enters with coefficient 1. Because R is uniform on the whole
//! FRI degree bound, D̂ is uniform on the polynomials that match the opened
//! values, whatever D is: that is what makes the FRI part of the view
//! simulatable without the witness (SPEC §12).
//!
//! D̂ is never committed. The verifier computes it at x_j and -x_j from the
//! trace-tree and quotient openings, and that pair is FRI layer 0. Every
//! coefficient is an independent F_p^3 element (audit F02, transcript SPEC §3).
//! Only rows at x and -x are opened: the constraints are checked at z alone, so
//! no next-row value T(g·x) travels. This is option A of question Q12 (SPEC
//! §15); option B replaces the two sums over c by one two-point quotient.

use crate::params::{
    BETA0_INDEX, CONSTRAINED_COLUMNS as WC, NUM_DEEP_COEFFS, QUOTIENT_SEGMENTS as K, TRACE_TREE_WIDTH as WT,
};
use crate::Error;
use p01_ext3::{Ext3, Felt};

/// The out-of-domain frame, as the header carries it.
#[derive(Clone, Copy, Debug)]
pub struct OodFrame {
    pub cur: [Ext3; WC],
    pub next: [Ext3; WC],
    pub quot: [Ext3; K],
}

#[derive(Clone, Copy, Debug)]
pub struct DeepCoeffs {
    pub gamma: [Ext3; WC],
    pub gamma_next: [Ext3; WC],
    pub delta: [Ext3; K],
    /// The fold-0 challenge, drawn in the same step (params::BETA0_INDEX).
    pub beta0: Ext3,
}

impl DeepCoeffs {
    pub fn from_draw(d: &[Ext3; NUM_DEEP_COEFFS]) -> Self {
        let mut gamma = [Ext3::ZERO; WC];
        let mut gamma_next = [Ext3::ZERO; WC];
        let mut delta = [Ext3::ZERO; K];
        gamma.copy_from_slice(&d[..WC]);
        gamma_next.copy_from_slice(&d[WC..2 * WC]);
        delta.copy_from_slice(&d[2 * WC..2 * WC + K]);
        DeepCoeffs { gamma, gamma_next, delta, beta0: d[BETA0_INDEX] }
    }
}

/// Per-proof sums, computed once per fragment:
/// a_z = sum gamma_c T_c(z), b_zg = sum gamma'_c T_c(z·g), c_z = sum delta_j q̂_j(z).
/// Cost [D]: 70 extension multiplies and adds, ~49k CU.
#[derive(Clone, Copy, Debug)]
pub struct DeepPrecomp {
    pub z: Ext3,
    pub zg: Ext3,
    pub a_z: Ext3,
    pub b_zg: Ext3,
    pub c_z: Ext3,
}

impl DeepPrecomp {
    pub fn new(z: Ext3, g: Felt, frame: &OodFrame, co: &DeepCoeffs) -> Self {
        let mut a_z = Ext3::ZERO;
        let mut b_zg = Ext3::ZERO;
        for (g0, t) in co.gamma.iter().zip(frame.cur.iter()) {
            a_z += *g0 * *t;
        }
        for (g1, t) in co.gamma_next.iter().zip(frame.next.iter()) {
            b_zg += *g1 * *t;
        }
        let mut c_z = Ext3::ZERO;
        for (d, q) in co.delta.iter().zip(frame.quot.iter()) {
            c_z += *d * *q;
        }
        DeepPrecomp { z, zg: z.mul_base(g), a_z, b_zg, c_z }
    }
}

/// R at a base-field point: the row's three mask felts are its coordinates
/// (c0, c1, c2) in the basis 1, x, x^2 of `p01-ext3`.
#[inline]
pub fn mask_at(row: &[Felt; WT]) -> Ext3 {
    Ext3::new(row[WC], row[WC + 1], row[WC + 2])
}

/// D̂ = D + R at one base-field point `x`, from the opened trace-tree row and
/// quotient values. Cost [D]: ~38.0k CU per point on SBF, ~76k per query
/// (SPEC §11): the two 31-term extension-by-base inner products (~14.1k),
/// 12 extension multiplies (~8.0k), ~78 extension adds (~2.9k) and one
/// `Ext3::inv` (~13.1k, of which Felt::inv is 10.6k). SPEC §11 lists the
/// optimisations left open.
pub fn deep_at(
    pre: &DeepPrecomp,
    co: &DeepCoeffs,
    x: Felt,
    row: &[Felt; WT],
    quot: &[Ext3; K],
) -> Result<Ext3, Error> {
    let mut a = Ext3::ZERO;
    let mut b = Ext3::ZERO;
    for ((g0, g1), t) in co.gamma.iter().zip(co.gamma_next.iter()).zip(row[..WC].iter()) {
        a += g0.mul_base(*t);
        b += g1.mul_base(*t);
    }
    let mut cq = Ext3::ZERO;
    for (d, q) in co.delta.iter().zip(quot.iter()) {
        cq += *d * *q;
    }
    let xe = Ext3::from_base(x);
    let d1 = xe - pre.z;
    let d2 = xe - pre.zg;
    // One inversion per point for both denominators.
    // TODO(WP6): batch the 18 inversions of a fragment (Montgomery's trick:
    // 3 multiplies each plus one inversion), ~2.0k CU per point instead of
    // ~13.1k, i.e. ~-22k per query (SPEC §11).
    let num = (a - pre.a_z + cq - pre.c_z) * d2 + (b - pre.b_zg) * d1;
    let inv = (d1 * d2).inv().ok_or(Error::DeepDenominatorZero)?;
    Ok(num * inv + mask_at(row))
}
