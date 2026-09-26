//! The layer-0 function the verifier evaluates at each opened point (SPEC.md §6.3).
//!
//! Option B of question Q12 (founder decision 2026-09-23): one two-point
//! quotient per constrained column. With U_c the line through (z, T_c(z)) and
//! (z·g, T_c(z·g)):
//!
//!   D(x) = sum_c gamma_c (T_c(x) - U_c(x)) / ((x - z)(x - z·g))
//!        + sum_j delta_j (ĉ_j(x) - ĉ_j(z)) / (x - z)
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
//! no next-row value T(g·x) travels.
//!
//! The verifier (`deep_at`) and the prover (`prover::deep_layer0`) share
//! [`deep_fraction`], so the two cannot compute different functions.

use crate::params::{
    BETA0_INDEX, CONSTRAINED_COLUMNS as WC, NUM_DEEP_COEFFS, QUOTIENT_SEGMENTS as K, TRACE_TREE_WIDTH as WT,
};
use crate::Error;
use p01_ext3::{Ext3, Felt};

/// The out-of-domain frame, as the header carries it.
#[derive(Clone, Copy, Debug)]
pub struct OodFrame {
    /// T_c(z), c = 0..31.
    pub cur: [Ext3; WC],
    /// T_c(z·g), c = 0..31.
    pub next: [Ext3; WC],
    /// ĉ_j(z), j = 0..8.
    pub quot: [Ext3; K],
}

/// The DEEP draw, split in its documented order (SPEC §5 step 6).
#[derive(Clone, Copy, Debug)]
pub struct DeepCoeffs {
    /// One coefficient per constrained column (its two-point quotient).
    pub gamma: [Ext3; WC],
    /// One coefficient per quotient chunk.
    pub delta: [Ext3; K],
    /// The fold-0 challenge, drawn in the same step (params::BETA0_INDEX).
    pub beta0: Ext3,
}

impl DeepCoeffs {
    pub fn from_draw(d: &[Ext3; NUM_DEEP_COEFFS]) -> Self {
        let mut gamma = [Ext3::ZERO; WC];
        let mut delta = [Ext3::ZERO; K];
        gamma.copy_from_slice(&d[..WC]);
        delta.copy_from_slice(&d[WC..WC + K]);
        DeepCoeffs { gamma, delta, beta0: d[BETA0_INDEX] }
    }
}

/// Per-proof values, computed once per fragment:
/// a_z = sum gamma_c T_c(z), b_zg = sum gamma_c T_c(z·g), c_z = sum delta_j ĉ_j(z),
/// and slope = (b_zg - a_z) / (z·g - z), so that sum_c gamma_c U_c(x) =
/// a_z + (x - z)·slope.
/// Cost [D]: 70 extension multiplies and adds and one inversion, ~63k CU (SPEC §11).
#[derive(Clone, Copy, Debug)]
pub struct DeepPrecomp {
    pub z: Ext3,
    pub zg: Ext3,
    pub a_z: Ext3,
    pub b_zg: Ext3,
    pub c_z: Ext3,
    pub slope: Ext3,
}

impl DeepPrecomp {
    /// `g` is the trace-domain generator. Refuses only if z·g = z, which needs
    /// z = 0: impossible for z outside F_p, kept as an error instead of a panic.
    pub fn new(z: Ext3, g: Felt, frame: &OodFrame, co: &DeepCoeffs) -> Result<Self, Error> {
        let mut a_z = Ext3::ZERO;
        let mut b_zg = Ext3::ZERO;
        for ((gc, t), tn) in co.gamma.iter().zip(frame.cur.iter()).zip(frame.next.iter()) {
            a_z += *gc * *t;
            b_zg += *gc * *tn;
        }
        let mut c_z = Ext3::ZERO;
        for (d, q) in co.delta.iter().zip(frame.quot.iter()) {
            c_z += *d * *q;
        }
        let zg = z.mul_base(g);
        let inv = (zg - z).inv().ok_or(Error::DeepDenominatorZero)?;
        Ok(DeepPrecomp { z, zg, a_z, b_zg, c_z, slope: (b_zg - a_z) * inv })
    }
}

/// R at a base-field point: the row's three mask felts are its coordinates
/// (c0, c1, c2) in the basis 1, x, x^2 of `p01-ext3`.
#[inline]
pub fn mask_at(row: &[Felt; WT]) -> Ext3 {
    Ext3::new(row[WC], row[WC + 1], row[WC + 2])
}

/// D at `x` as a fraction (numerator, denominator), from the opened trace-tree
/// row (only its 31 constrained felts are read) and the 8 chunk values:
///
///   num = (A(x) - a_z - (x - z)·slope) + (C(x) - c_z)·(x - z·g)
///   den = (x - z)(x - z·g)
///
/// with A(x) = sum gamma_c T_c(x) and C(x) = sum delta_j ĉ_j(x). Then
/// sum_c gamma_c (T_c(x) - U_c(x)) = A(x) - a_z - (x - z)·slope, and D = num / den.
#[inline]
pub fn deep_fraction(pre: &DeepPrecomp, co: &DeepCoeffs, x: Felt, row: &[Felt; WT], quot: &[Ext3; K]) -> (Ext3, Ext3) {
    let mut a = Ext3::ZERO;
    for (g, t) in co.gamma.iter().zip(row[..WC].iter()) {
        a += g.mul_base(*t);
    }
    let mut cq = Ext3::ZERO;
    for (d, q) in co.delta.iter().zip(quot.iter()) {
        cq += *d * *q;
    }
    let xe = Ext3::from_base(x);
    let d1 = xe - pre.z;
    let d2 = xe - pre.zg;
    let num = (a - pre.a_z - d1 * pre.slope) + (cq - pre.c_z) * d2;
    (num, d1 * d2)
}

/// D̂ = D + R at one base-field point `x`, from the opened trace-tree row and
/// quotient values. Cost [D]: ~29.7k CU per point on SBF, ~59.5k per query
/// (SPEC §11): one 31-term extension-by-base inner product (~7.0k), 12
/// extension multiplies (~8.0k), ~46 extension adds (~1.7k) and one
/// `Ext3::inv` (~13.1k, of which Felt::inv is 10.6k). SPEC §11 lists the
/// optimisations left open (batch inversion over a fragment's 18 points).
pub fn deep_at(
    pre: &DeepPrecomp,
    co: &DeepCoeffs,
    x: Felt,
    row: &[Felt; WT],
    quot: &[Ext3; K],
) -> Result<Ext3, Error> {
    let (num, den) = deep_fraction(pre, co, x, row, quot);
    let inv = den.inv().ok_or(Error::DeepDenominatorZero)?;
    Ok(num * inv + mask_at(row))
}
