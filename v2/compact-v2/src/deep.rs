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
//! c runs over the w_c constrained columns only; j over the k randomized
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
//! coefficient is an independent F_p^4 element (audit F02, transcript SPEC §3).
//! Only rows at x and -x are opened: the constraints are checked at z alone, so
//! no next-row value T(g·x) travels.
//!
//! The verifier (`deep_at`) and the prover (`prover::deep_layer0`) share
//! [`deep_fraction`], so the two cannot compute different functions. Every
//! type here is generic over the proof shape (`shape::Shape`).

use crate::params::QUOTIENT_SEGMENTS as K;
use crate::params::MASK_COLUMNS;
use crate::shape::{FixedArray, Shape};
use crate::Error;
use crate::{Ext, Felt};

/// The out-of-domain frame, as the header carries it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OodFrame<S: Shape> {
    /// T_c(z), c = 0..w_c.
    pub cur: S::Cols,
    /// T_c(z·g), c = 0..w_c.
    pub next: S::Cols,
    /// ĉ_j(z), j = 0..k.
    pub quot: [Ext; K],
}

impl<S: Shape> OodFrame<S> {
    /// Every value zero (the decoder fills it).
    pub fn zero() -> Self {
        OodFrame { cur: S::Cols::filled(Ext::ZERO), next: S::Cols::filled(Ext::ZERO), quot: [Ext::ZERO; K] }
    }
}

/// The DEEP draw, split in its documented order (SPEC §5 step 6).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeepCoeffs<S: Shape> {
    /// One coefficient per constrained column (its two-point quotient).
    pub gamma: S::Cols,
    /// One coefficient per quotient chunk.
    pub delta: [Ext; K],
    /// The fold-0 challenge, drawn in the same step (`S::BETA0_INDEX`).
    pub beta0: Ext,
}

impl<S: Shape> DeepCoeffs<S> {
    pub fn from_draw(draw: &S::DeepDraw) -> Self {
        let mut c = DeepCoeffs { gamma: S::Cols::filled(Ext::ZERO), delta: [Ext::ZERO; K], beta0: Ext::ZERO };
        c.fill_from_draw(draw);
        c
    }

    /// [`DeepCoeffs::from_draw`] into an existing value (no copy of the whole
    /// struct through the stack: SBF frames are 4 KB).
    pub fn fill_from_draw(&mut self, draw: &S::DeepDraw) {
        let d = draw.as_ref();
        let wc = S::CONSTRAINED_COLUMNS;
        self.gamma.as_mut().copy_from_slice(&d[..wc]);
        self.delta.copy_from_slice(&d[wc..wc + K]);
        self.beta0 = d[S::BETA0_INDEX];
    }
}

/// Per-proof values, computed once per fragment:
/// a_z = sum gamma_c T_c(z), b_zg = sum gamma_c T_c(z·g), c_z = sum delta_j ĉ_j(z),
/// and slope = (b_zg - a_z) / (z·g - z), so that sum_c gamma_c U_c(x) =
/// a_z + (x - z)·slope.
/// Cost: 2·w_c + k extension multiplies and adds and one inversion; SPEC
/// §11 gives the measured compute units of a whole fragment of V61.
#[derive(Clone, Copy, Debug)]
pub struct DeepPrecomp {
    pub z: Ext,
    pub zg: Ext,
    pub a_z: Ext,
    pub b_zg: Ext,
    pub c_z: Ext,
    pub slope: Ext,
}

impl DeepPrecomp {
    /// `g` is the trace-domain generator. Refuses only if z·g = z, which needs
    /// z = 0: impossible for z outside F_p, kept as an error instead of a panic.
    pub fn new<S: Shape>(z: Ext, g: Felt, frame: &OodFrame<S>, co: &DeepCoeffs<S>) -> Result<Self, Error> {
        let mut a_z = Ext::ZERO;
        let mut b_zg = Ext::ZERO;
        for ((gc, t), tn) in co.gamma.as_ref().iter().zip(frame.cur.as_ref().iter()).zip(frame.next.as_ref().iter()) {
            a_z += *gc * *t;
            b_zg += *gc * *tn;
        }
        let mut c_z = Ext::ZERO;
        for (d, q) in co.delta.iter().zip(frame.quot.iter()) {
            c_z += *d * *q;
        }
        let zg = z.mul_base(g);
        let inv = (zg - z).inv().ok_or(Error::DeepDenominatorZero)?;
        Ok(DeepPrecomp { z, zg, a_z, b_zg, c_z, slope: (b_zg - a_z) * inv })
    }
}

/// R at a base-field point: the row's four mask felts are its coordinates
/// (c0, c1, c2, c3) in the basis 1, x, x^2, x^3 of `p01-ext4`.
#[inline]
pub fn mask_at<S: Shape>(row: &S::Row) -> Ext {
    let r = row.as_ref();
    let wc = S::CONSTRAINED_COLUMNS;
    Ext::new(r[wc], r[wc + 1], r[wc + 2], r[wc + 3])
}
const _: () = assert!(MASK_COLUMNS == 4, "mask_at reads exactly the four coordinates of R");

/// D at `x` as a fraction (numerator, denominator), from the opened trace-tree
/// row (only its w_c constrained felts are read) and the k chunk values:
///
///   num = (A(x) - a_z - (x - z)·slope) + (C(x) - c_z)·(x - z·g)
///   den = (x - z)(x - z·g)
///
/// with A(x) = sum gamma_c T_c(x) and C(x) = sum delta_j ĉ_j(x). Then
/// sum_c gamma_c (T_c(x) - U_c(x)) = A(x) - a_z - (x - z)·slope, and D = num / den.
#[inline]
pub fn deep_fraction<S: Shape>(
    pre: &DeepPrecomp,
    co: &DeepCoeffs<S>,
    x: Felt,
    row: &S::Row,
    quot: &[Ext; K],
) -> (Ext, Ext) {
    (deep_numerator::<S>(pre, co, x, row, quot), deep_denominator(pre, x))
}

/// The denominator of [`deep_fraction`], (x - z)(x - z·g): it depends on x
/// alone, so a fragment can invert all of its points' denominators at once
/// (Montgomery's trick, SPEC §11 "Batch inversion").
#[inline]
pub fn deep_denominator(pre: &DeepPrecomp, x: Felt) -> Ext {
    let xe = Ext::from_base(x);
    (xe - pre.z) * (xe - pre.zg)
}

/// The numerator of [`deep_fraction`].
#[inline]
pub fn deep_numerator<S: Shape>(
    pre: &DeepPrecomp,
    co: &DeepCoeffs<S>,
    x: Felt,
    row: &S::Row,
    quot: &[Ext; K],
) -> Ext {
    let mut a = Ext::ZERO;
    for (g, t) in co.gamma.as_ref().iter().zip(row.as_ref()[..S::CONSTRAINED_COLUMNS].iter()) {
        a += g.mul_base(*t);
    }
    let mut cq = Ext::ZERO;
    for (d, q) in co.delta.iter().zip(quot.iter()) {
        cq += *d * *q;
    }
    let xe = Ext::from_base(x);
    let d1 = xe - pre.z;
    let d2 = xe - pre.zg;
    (a - pre.a_z - d1 * pre.slope) + (cq - pre.c_z) * d2
}

/// D̂ = D + R at one base-field point `x`, from the opened trace-tree row and
/// quotient values. Work per point: one w_c-term extension-by-base inner
/// product, k + 3 extension multiplies, the extension adds and one `Ext::inv`
/// ([`deep_at_inv`] takes the inverse from a fragment's batch inversion
/// instead). SPEC §11 gives the measured compute units of a whole fragment
/// of V61.
pub fn deep_at<S: Shape>(
    pre: &DeepPrecomp,
    co: &DeepCoeffs<S>,
    x: Felt,
    row: &S::Row,
    quot: &[Ext; K],
) -> Result<Ext, Error> {
    let (num, den) = deep_fraction::<S>(pre, co, x, row, quot);
    let inv = den.inv().ok_or(Error::DeepDenominatorZero)?;
    Ok(num * inv + mask_at::<S>(row))
}

/// [`deep_at`] with the inverse of [`deep_denominator`] at `x` supplied by the
/// caller (a fragment's batch inversion, `verify::verify_fragment_in`).
pub fn deep_at_inv<S: Shape>(
    pre: &DeepPrecomp,
    co: &DeepCoeffs<S>,
    x: Felt,
    row: &S::Row,
    quot: &[Ext; K],
    den_inv: Ext,
) -> Ext {
    deep_numerator::<S>(pre, co, x, row, quot) * den_inv + mask_at::<S>(row)
}
