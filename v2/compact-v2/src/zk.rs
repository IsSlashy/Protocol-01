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
//! F_p^3 \ F_p) counts e = 3, because the Galois closure of z has 3 points
//! (HK24 Lemma 1). The quotient chunks and R have coefficients in F_p^3, so
//! their counts are in F_p^3 units, with no closure factor. Counts are upper
//! bounds: coinciding points only lower them.
//!
//! The counts are derived constants of `shape::Shape` (`S::N_D`,
//! `S::MASK_ROWS_MIN`, `S::MAX_WITNESS_ROWS`, `S::QUOTIENT_RANDOMIZER_MIN`,
//! `S::QUOTIENT_FREE_DIMS`, `S::QUOTIENT_RANDOMIZER_DIMS`, `S::MASK_POLY_DIMS`,
//! `S::MASK_OPENED_DIMS`, `S::SALTED_LEAVES`, `S::VIEW_DIMS`). They state what
//! the AIR (WP5) and the prover must provide and what WP7 must measure; they
//! prove nothing by themselves.

pub use crate::shape::N_F;

use crate::params::{ProfileR, ProfileV36, ProfileV48, EXT_DEGREE};
use crate::shape::Shape;

/// Per query, a constrained column is opened at x_j and -x_j ...
pub const OPENED_PER_QUERY: usize = 2;
/// ... and fixed without being opened at g·x_j and -g·x_j: the recombined
/// quotient at ±x_j equals C(T(±x_j), T(±g·x_j)) / Z(±x_j), and the view
/// contains it.
pub const IMPLIED_PER_QUERY: usize = 2;
/// T_c(z) and T_c(z·g): 3 base dimensions each.
pub const OOD_DIMS_PER_COLUMN: usize = 2 * EXT_DEGREE;

/// The same count as `S::MASK_ROWS_MIN`, per query: 2 opened + 2 implied
/// points, plus the OOD frame.
pub const fn mask_rows_per_query_count<S: Shape>() -> usize {
    (OPENED_PER_QUERY + IMPLIED_PER_QUERY) * S::NUM_QUERIES + OOD_DIMS_PER_COLUMN
}

// Pins: SPEC.md §12.3 states these numbers.
// Profile R.
const _: () = assert!(ProfileR::MASK_ROWS_MIN == 150);
const _: () = assert!(ProfileR::MASK_ROWS_MIN == mask_rows_per_query_count::<ProfileR>());
const _: () = assert!(ProfileR::MAX_WITNESS_ROWS == 874);
const _: () = assert!(ProfileR::QUOTIENT_RANDOMIZER_MIN == 73);
const _: () = assert!(ProfileR::QUOTIENT_RANDOMIZER_LEN >= ProfileR::QUOTIENT_RANDOMIZER_MIN);
const _: () = assert!(ProfileR::QUOTIENT_FREE_DIMS == 1_533);
const _: () = assert!(ProfileR::QUOTIENT_RANDOMIZER_DIMS >= ProfileR::QUOTIENT_FREE_DIMS);
// R fills the whole FRI degree bound: the decoupling lemma needs it uniform on
// all of it, not only on the points it is opened at.
const _: () = assert!(ProfileR::MASK_POLY_DIMS == EXT_DEGREE * ProfileR::FRI_DEGREE_BOUND);
const _: () = assert!(ProfileR::MASK_POLY_DIMS == 3_072 && ProfileR::MASK_OPENED_DIMS == 216);
const _: () = assert!(ProfileR::SALTED_LEAVES == 32_768);
const _: () = assert!(ProfileR::VIEW_DIMS == 4_914);
// Profile V48 at w_c = 61 [WP5], q = 48: 4q + 6 = 198 mask rows, h_p = 97.
const _: () = assert!(ProfileV48::MASK_ROWS_MIN == 198);
const _: () = assert!(ProfileV48::MASK_ROWS_MIN == mask_rows_per_query_count::<ProfileV48>());
const _: () = assert!(ProfileV48::MAX_WITNESS_ROWS == 3_898);
const _: () = assert!(ProfileV48::QUOTIENT_RANDOMIZER_MIN == 97);
const _: () = assert!(ProfileV48::QUOTIENT_RANDOMIZER_LEN >= ProfileV48::QUOTIENT_RANDOMIZER_MIN);
const _: () = assert!(ProfileV48::QUOTIENT_FREE_DIMS == 2_037);
const _: () = assert!(ProfileV48::QUOTIENT_RANDOMIZER_DIMS >= ProfileV48::QUOTIENT_FREE_DIMS);
const _: () = assert!(ProfileV48::MASK_POLY_DIMS == EXT_DEGREE * ProfileV48::FRI_DEGREE_BOUND);
const _: () = assert!(ProfileV48::MASK_POLY_DIMS == 12_288 && ProfileV48::MASK_OPENED_DIMS == 288);
const _: () = assert!(ProfileV48::SALTED_LEAVES == 131_072);
const _: () = assert!(ProfileV48::VIEW_DIMS == 9_798);
// Profile V36 at w_c = 61 [WP5], q = 36: profile R's q-dependent counts
// (b = 150, h_p = 73) at n = 4,096.
const _: () = assert!(ProfileV36::MASK_ROWS_MIN == 150);
const _: () = assert!(ProfileV36::MASK_ROWS_MIN == mask_rows_per_query_count::<ProfileV36>());
const _: () = assert!(ProfileV36::MAX_WITNESS_ROWS == 3_946);
const _: () = assert!(ProfileV36::QUOTIENT_RANDOMIZER_MIN == 73);
const _: () = assert!(ProfileV36::QUOTIENT_RANDOMIZER_LEN >= ProfileV36::QUOTIENT_RANDOMIZER_MIN);
const _: () = assert!(ProfileV36::QUOTIENT_FREE_DIMS == 1_533);
const _: () = assert!(ProfileV36::QUOTIENT_RANDOMIZER_DIMS >= ProfileV36::QUOTIENT_FREE_DIMS);
const _: () = assert!(ProfileV36::MASK_POLY_DIMS == EXT_DEGREE * ProfileV36::FRI_DEGREE_BOUND);
const _: () = assert!(ProfileV36::MASK_POLY_DIMS == 12_288 && ProfileV36::MASK_OPENED_DIMS == 216);
const _: () = assert!(ProfileV36::SALTED_LEAVES == 131_072);
const _: () = assert!(ProfileV36::VIEW_DIMS == 7_542);
