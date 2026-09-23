//! The counts the hiding theorem of SPEC.md §12 rests on.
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
//! These constants state what the AIR (WP5) and the prover must provide and
//! what WP7 must measure; they prove nothing by themselves.

use crate::params::*;

/// n_F: out-of-domain points. z only; its translate z·g is the factor 2 of
/// MASK_ROWS_MIN.
pub const N_F: usize = 1;
/// n_D: points of D0 at which every committed polynomial is opened: x_j and
/// -x_j for each query (both slots of the pair leaf).
pub const N_D: usize = 2 * NUM_QUERIES;

/// Per query, a constrained column is opened at x_j and -x_j ...
pub const OPENED_PER_QUERY: usize = 2;
/// ... and fixed without being opened at g·x_j and -g·x_j: the recombined
/// quotient at ±x_j equals C(T(±x_j), T(±g·x_j)) / Z(±x_j), and the view
/// contains it.
pub const IMPLIED_PER_QUERY: usize = 2;
/// T_c(z) and T_c(z·g): 3 base dimensions each.
pub const OOD_DIMS_PER_COLUMN: usize = 2 * EXT_DEGREE;

/// HK24 eq. (10): at least 2(e·n_F + n_D) = 150 mask rows per constrained
/// column, i.e. 4q + 6.
pub const MASK_ROWS_MIN: usize = 2 * (EXT_DEGREE * N_F + N_D);
/// Rows left for the witness at b = MASK_ROWS_MIN, before WP5's gate rows.
pub const MAX_WITNESS_ROWS: usize = TRACE_LEN - MASK_ROWS_MIN;

/// HK24 eq. (9): at least n_F + n_D = 73 F_p^3 coefficients per chunk
/// randomizer t_i (params::QUOTIENT_RANDOMIZER_LEN).
pub const QUOTIENT_RANDOMIZER_MIN: usize = N_F + N_D;
/// Chunk values the split must make uniform: k - 1 free values at each of
/// the n_F + n_D points (the last one is fixed by the recombination),
/// 3 base dimensions each.
pub const QUOTIENT_FREE_DIMS: usize = EXT_DEGREE * (QUOTIENT_SEGMENTS - 1) * (N_F + N_D);
/// Randomness the split draws: (k - 1)·h_p coefficients of F_p^3.
pub const QUOTIENT_RANDOMIZER_DIMS: usize = EXT_DEGREE * (QUOTIENT_SEGMENTS - 1) * QUOTIENT_RANDOMIZER_LEN;

/// The FRI mask R is uniform on F_p^3[X] of degree < FRI_DEGREE_BOUND (HK24
/// Protocol 2, Lemma 2). Its MASK_COLUMNS coordinate columns fill every row.
pub const MASK_POLY_DIMS: usize = MASK_COLUMNS * TRACE_LEN;
/// R is opened at the n_D points of D0 and nowhere else (not at z, not at z·g).
pub const MASK_OPENED_DIMS: usize = EXT_DEGREE * N_D;

/// Salted leaves: every leaf of the trace and quotient trees. The unopened
/// ones enter the random-oracle residual as q_H · SALTED_LEAVES · 2^-256
/// (SPEC §12.5).
pub const SALTED_LEAVES: usize = 2 * PAIR_LEAVES;

/// The IOP view in base-field dimensions, upper bound (no coincidences): the
/// constrained columns' openings and OOD values, R's openings, the chunks at
/// the n_D points and at z, one sibling per committed FRI layer per query,
/// and the final polynomial.
pub const VIEW_DIMS: usize = CONSTRAINED_COLUMNS * (N_D + OOD_DIMS_PER_COLUMN)
    + MASK_OPENED_DIMS
    + EXT_DEGREE * QUOTIENT_SEGMENTS * (N_D + N_F)
    + EXT_DEGREE * (NUM_QUERIES * FRI_COMMITTED_LAYERS + FINAL_POLY_LEN);

const _: () = assert!(MASK_ROWS_MIN == 150);
// The same count, per query: 2 opened + 2 implied points, plus the OOD frame.
const _: () = assert!(MASK_ROWS_MIN == (OPENED_PER_QUERY + IMPLIED_PER_QUERY) * NUM_QUERIES + OOD_DIMS_PER_COLUMN);
const _: () = assert!(MAX_WITNESS_ROWS == 874);
const _: () = assert!(QUOTIENT_RANDOMIZER_MIN == 73);
const _: () = assert!(QUOTIENT_RANDOMIZER_LEN >= QUOTIENT_RANDOMIZER_MIN);
const _: () = assert!(QUOTIENT_FREE_DIMS == 1_533);
const _: () = assert!(QUOTIENT_RANDOMIZER_DIMS >= QUOTIENT_FREE_DIMS);
// R fills the whole FRI degree bound: the decoupling lemma needs it uniform on
// all of it, not only on the points it is opened at.
const _: () = assert!(MASK_POLY_DIMS == EXT_DEGREE * FRI_DEGREE_BOUND);
const _: () = assert!(MASK_POLY_DIMS == 3_072 && MASK_OPENED_DIMS == 216);
const _: () = assert!(SALTED_LEAVES == 32_768);
const _: () = assert!(VIEW_DIMS == 4_914);
