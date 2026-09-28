//! What phase 2 needs from an AIR (WP5 implements it: the VJS AIR of profiles
//! V48 and V36; the prover's half is `prover::AirProver`, and `test_air.rs` is
//! a worked example of both, for every shape).
//!
//! Phase 2 checks one identity at the out-of-domain point z:
//!
//!   sum_{i<k} z^(i·m) q̂_i(z)  ==  A::quotient_at_z(z, T(z), T(z·g), alphas, pi)
//!
//! where m = `S::QUOTIENT_STRIDE` is the stride of the randomized split (SPEC.md
//! §6; 951 for R, 3,999 for V48, 4,023 for V36) and the right-hand side is the composition
//! polynomial q at z: sum_i alpha_i C_i(z) / Z_i(z) over the transition
//! constraints (each divided by its own zerofier, gated so the mask rows are
//! free) plus the boundary terms that bind the public inputs (v1's [C2] fold).
//! Everything is F_p^3 arithmetic; periodic columns (Poseidon2 round
//! constants, selectors) are public and evaluated at z by the AIR.
//!
//! What the hiding construction asks of the AIR (SPEC.md §12.2, §16):
//! - it reads rows at offsets 0 and 1 only (T(X) and T(g·X));
//! - every constrained column has at least `S::MASK_ROWS_MIN` mask rows (150
//!   for R, 198 for V48, 150 for V36) that no transition or boundary constraint reads, so
//!   the AIR holds for every value of them;
//! - the composition polynomial has degree < `S::COMPOSITION_DEGREE_BOUND`
//!   (7,681 for R, 32,089 for V48, 32,257 for V36);
//! - it never reads the three mask columns, which are not AIR columns.

use crate::shape::Shape;
use crate::Error;
use p01_ext3::Ext3;

pub trait AirV2 {
    /// The proof shape this AIR's proofs have.
    type Shape: Shape;
    /// The statement's circuit id: `params::CIRCUIT_INSERT` or
    /// `params::CIRCUIT_SPEND` for profile R, `params::CIRCUIT_VJS` for V48
    /// and V36.
    const CIRCUIT_ID: u16;
    /// Public inputs actually used; the rest of the `PI_FELTS` slots must be zero.
    const NUM_PUBLIC_INPUTS: usize;
    /// Constraints actually combined (<= `NUM_COMPOSITION_COEFFS`).
    const NUM_CONSTRAINTS: usize;

    /// The composition polynomial q at z, from the OOD frame of the
    /// constrained columns.
    fn quotient_at_z(
        z: Ext3,
        cur: &<Self::Shape as Shape>::Cols,
        next: &<Self::Shape as Shape>::Cols,
        alphas: &<Self::Shape as Shape>::Alphas,
        pi: &<Self::Shape as Shape>::PiFelts,
    ) -> Result<Ext3, Error>;
}
