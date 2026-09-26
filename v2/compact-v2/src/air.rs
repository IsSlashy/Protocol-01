//! What phase 2 needs from an AIR (WP5 implements it for C6v2 and C7v2; the
//! prover's half is `prover::AirProver`, and `test_air.rs` is a worked example
//! of both).
//!
//! Phase 2 checks one identity at the out-of-domain point z:
//!
//!   sum_{i<k} z^(i·m) q̂_i(z)  ==  A::quotient_at_z(z, T(z), T(z·g), alphas, pi)
//!
//! where m = 951 is the stride of the randomized split (SPEC.md §6) and the
//! right-hand side is the composition polynomial q at z: sum_i alpha_i C_i(z) /
//! Z_i(z) over the transition constraints (each divided by its own zerofier,
//! gated so the mask rows are free) plus the boundary terms that bind the
//! public inputs (v1's [C2] fold). Everything is F_p^3 arithmetic; periodic
//! columns (Poseidon2 round constants, selectors) are public and evaluated at z
//! by the AIR.
//!
//! What the hiding construction asks of the AIR (SPEC.md §12.2, §16):
//! - it reads rows at offsets 0 and 1 only (T(X) and T(g·X));
//! - every constrained column has at least 150 mask rows that no transition
//!   or boundary constraint reads, so the AIR holds for every value of them;
//! - the composition polynomial has degree < 7,681 (params::COMPOSITION_DEGREE_BOUND);
//! - it never reads the three mask columns, which are not AIR columns.

use crate::params::{CONSTRAINED_COLUMNS, NUM_COMPOSITION_COEFFS, PI_FELTS};
use crate::Error;
use p01_ext3::{Ext3, Felt};

pub trait AirV2 {
    /// `params::CIRCUIT_INSERT` or `params::CIRCUIT_SPEND`.
    const CIRCUIT_ID: u16;
    /// Public inputs actually used; the rest of the PI_FELTS slots must be zero.
    const NUM_PUBLIC_INPUTS: usize;
    /// Constraints actually combined (<= NUM_COMPOSITION_COEFFS).
    const NUM_CONSTRAINTS: usize;

    /// The composition polynomial q at z, from the OOD frame of the
    /// constrained columns.
    fn quotient_at_z(
        z: Ext3,
        cur: &[Ext3; CONSTRAINED_COLUMNS],
        next: &[Ext3; CONSTRAINED_COLUMNS],
        alphas: &[Ext3; NUM_COMPOSITION_COEFFS],
        pi: &[Felt; PI_FELTS],
    ) -> Result<Ext3, Error>;
}
