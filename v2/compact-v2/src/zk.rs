//! The counts the hiding theorem of SPEC.md §12 rests on, for each shape.
//!
//! Construction: Haböck and Al Kindi, IACR ePrint 2024/1037 (revision of
//! 2025-02-20), §4.1 and Theorem 7, https://eprint.iacr.org/2024/1037, with
//! two changes that keep every committed polynomial below degree n (SPEC
//! §12.2): row masks on the constrained columns in place of the off-domain
//! randomizer v_H·r, and the stride m = n - h_p for the quotient split.
//!
//! Counting unit: one base-field dimension. For a column with coefficients in
//! F_p, a value at a point of D0 counts 1, and a value at z or z·g (points of
//! F_p^4 \ F_p) counts e = 4, because the Galois closure of z has at most 4
//! points (HK24 Lemma 1; 2 if z falls in the subfield F_p^2, which only lowers
//! the count). The quotient chunks and R have coefficients in F_p^4, so their
//! counts are in F_p^4 units, with no closure factor. Counts are upper bounds:
//! coinciding points only lower them.
//!
//! The counts are derived constants of `shape::Shape` (`S::N_D`,
//! `S::MASK_ROWS_MIN`, `S::MAX_WITNESS_ROWS`, `S::QUOTIENT_RANDOMIZER_MIN`,
//! `S::QUOTIENT_FREE_DIMS`, `S::QUOTIENT_RANDOMIZER_DIMS`, `S::MASK_POLY_DIMS`,
//! `S::MASK_OPENED_DIMS`, `S::SALTED_LEAVES`, `S::VIEW_DIMS`). They state what
//! the AIR (WP5) and the prover must provide and what WP7 must measure; they
//! prove nothing by themselves.

pub use crate::shape::N_F;

use crate::params::{ProfileV61, EXT_DEGREE};
use crate::shape::Shape;

/// Per query, a constrained column is opened at x_j and -x_j ...
pub const OPENED_PER_QUERY: usize = 2;
/// ... and fixed without being opened at g·x_j and -g·x_j: the recombined
/// quotient at ±x_j equals C(T(±x_j), T(±g·x_j)) / Z(±x_j), and the view
/// contains it.
pub const IMPLIED_PER_QUERY: usize = 2;
/// T_c(z) and T_c(z·g): 4 base dimensions each.
pub const OOD_DIMS_PER_COLUMN: usize = 2 * EXT_DEGREE;

/// The same count as `S::MASK_ROWS_MIN`, per query: 2 opened + 2 implied
/// points, plus the OOD frame.
pub const fn mask_rows_per_query_count<S: Shape>() -> usize {
    (OPENED_PER_QUERY + IMPLIED_PER_QUERY) * S::NUM_QUERIES + OOD_DIMS_PER_COLUMN
}

// Pins: SPEC.md §12.3 states these numbers.
// Profile V61, q = 61, e = 4: 4q + 8 = 252 mask rows, h_p = 2q + 1 = 123.
const _: () = assert!(ProfileV61::MASK_ROWS_MIN == 252);
const _: () = assert!(ProfileV61::MASK_ROWS_MIN == mask_rows_per_query_count::<ProfileV61>());
const _: () = assert!(ProfileV61::MAX_WITNESS_ROWS == 3_844);
const _: () = assert!(ProfileV61::QUOTIENT_RANDOMIZER_MIN == 123);
const _: () = assert!(ProfileV61::QUOTIENT_RANDOMIZER_LEN >= ProfileV61::QUOTIENT_RANDOMIZER_MIN);
const _: () = assert!(ProfileV61::QUOTIENT_FREE_DIMS == 3_444);
const _: () = assert!(ProfileV61::QUOTIENT_RANDOMIZER_DIMS >= ProfileV61::QUOTIENT_FREE_DIMS);
// R fills the whole FRI degree bound: the decoupling lemma needs it uniform on
// all of it, not only on the points it is opened at.
const _: () = assert!(ProfileV61::MASK_POLY_DIMS == EXT_DEGREE * ProfileV61::FRI_DEGREE_BOUND);
const _: () = assert!(ProfileV61::MASK_POLY_DIMS == 16_384 && ProfileV61::MASK_OPENED_DIMS == 488);
const _: () = assert!(ProfileV61::SALTED_LEAVES == 131_072);
const _: () = assert!(ProfileV61::VIEW_DIMS == 13_842);
