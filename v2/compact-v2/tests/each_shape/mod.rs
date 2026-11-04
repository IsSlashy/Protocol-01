//! Runs a generic test body on each proof shape, and states, as literal
//! numbers, what SPEC.md says of each shape (WP4b; lane ext4 for V61).
//! No feature is needed.
//!
//! `shape_tests!(name, ...)` turns each generic `fn name<S: Expect>()` into a
//! module `name` with one test per shape (`name::profile_v61`), so a failure
//! names the shape. The numbers of [`Expect`] are written here from SPEC.md
//! §2, §4, §7, §10 and §12.3, applied by hand at n = 4,096, w_c = 61, q = 61,
//! e = 4 (SPEC.md §19, and SPEC-DELTA-V2-VALUE §1.2 and §2.1 for the
//! buffer and the chunks). None is computed from the crate. Profiles R, V48
//! and V36 left with the move to F_p^4 (`params.rs`).
#![allow(dead_code)]

use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::Shape;

#[macro_export]
macro_rules! shape_tests {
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

/// What SPEC.md states of a shape, as literal numbers.
pub trait Expect: Shape {
    // SPEC §2
    const SPEC_TRACE_LEN: usize;
    const SPEC_LDE_SIZE: usize;
    const SPEC_CONSTRAINED_COLUMNS: usize;
    const SPEC_TRACE_TREE_WIDTH: usize;
    const SPEC_NUM_QUERIES: usize;
    const SPEC_NUM_FRAGMENTS: usize;
    const SPEC_QUERIES_PER_FRAGMENT: usize;
    const SPEC_PI_FELTS: usize;
    const SPEC_NUM_COMPOSITION_COEFFS: usize;
    const SPEC_QUOTIENT_RANDOMIZER_LEN: usize;
    const SPEC_QUOTIENT_STRIDE: usize;
    const SPEC_COMPOSITION_DEGREE_BOUND: usize;
    const SPEC_FINAL_DOMAIN: usize;
    const SPEC_FINAL_POLY_LEN: usize;
    const SPEC_NUM_OOD_EVALS: usize;
    const SPEC_NUM_DEEP_COEFFS: usize;
    const SPEC_SHAPE_ID: u16;
    const SPEC_AIR_ID: u16;
    // SPEC §7
    const SPEC_HEADER_BYTES: usize;
    const SPEC_QUERY_BYTES: usize;
    const SPEC_PROOF_BYTES: usize;
    const SPEC_ROW_BYTES: usize;
    /// (Q_TRACE_SALT, Q_TRACE_PATH, Q_QUOT_LO, Q_QUOT_SALT, Q_QUOT_PATH, Q_FRI)
    const SPEC_QUERY_OFFSETS: [usize; 6];
    /// The header offsets of the FRI caps of layers 1..=4, the final polynomial and the nonce.
    const SPEC_H_FRI_CAPS: [usize; 4];
    const SPEC_H_FINAL_POLY: usize;
    const SPEC_H_POW_NONCE: usize;
    const SPEC_LAYER0_PATH_LEN: usize;
    const SPEC_FRI_PATH_LENS: [usize; 4];
    /// Bytes of a full fragment (QUERIES_PER_FRAGMENT queries).
    const SPEC_FRAGMENT_BYTES: usize;
    // SPEC §4
    /// Depth of the trace and quotient trees (|D0|/2 pair leaves).
    const SPEC_LAYER0_TREE_DEPTH: usize;
    /// Bytes hashed for one trace leaf: 2 + 32 + 2·ROW_BYTES.
    const SPEC_TRACE_LEAF_BYTES: usize;
    /// Per committed FRI layer: pair leaves, depth, siblings per path.
    const SPEC_FRI_TREES: [(usize, usize, usize); 4];
    // SPEC §10
    const SPEC_RECORDS: usize;
    const SPEC_PAYLOAD_BYTES: usize;
    const SPEC_NUM_CHUNKS: usize;
    const SPEC_LAST_CHUNK_BYTES: usize;
    const SPEC_BUFFER_ACCOUNT_BYTES: usize;
    // SPEC §12.3
    const SPEC_MASK_ROWS_MIN: usize;
    const SPEC_MAX_WITNESS_ROWS: usize;
    const SPEC_QUOTIENT_FREE_DIMS: usize;
    const SPEC_MASK_POLY_DIMS: usize;
    const SPEC_MASK_OPENED_DIMS: usize;
    const SPEC_SALTED_LEAVES: usize;
    const SPEC_VIEW_DIMS: usize;
    /// Base-field dimensions one query adds to the view.
    const SPEC_DIMS_PER_QUERY: usize;
    // The test AIR (`test_air.rs`) at this shape
    const SPEC_TEST_COMPOSITION_DEGREE: usize;
}

/// Profile V61 (lane ext4, 2026-11-03): the VJS AIR at w_c = 61 [WP5] over
/// F_p^4, q = 61 in 16 fragments of at most 4. Every number is worked out by
/// hand from the rules of SPEC.md §2, §4, §7, §10 and §12.3 at n = 4,096,
/// w_c = 61, q = 61, e = 4 (32-byte extension values, 4 mask columns):
/// header 2,088 + 130 × 32 + 4 × 1,024 + 128 × 32 + 8; query 2 × 520 + 32 +
/// 11 × 32 + 2 × 256 + 32 + 11 × 32 + (32 + 10 × 32) + (32 + 9 × 32) +
/// (32 + 8 × 32) + (32 + 7 × 32); mask rows 4q + 2e = 252; h_p = 2q + 1.
impl Expect for ProfileV61 {
    const SPEC_TRACE_LEN: usize = 4_096;
    const SPEC_LDE_SIZE: usize = 131_072;
    const SPEC_CONSTRAINED_COLUMNS: usize = 61;
    const SPEC_TRACE_TREE_WIDTH: usize = 65;
    const SPEC_NUM_QUERIES: usize = 61;
    const SPEC_NUM_FRAGMENTS: usize = 16;
    const SPEC_QUERIES_PER_FRAGMENT: usize = 4;
    const SPEC_PI_FELTS: usize = 40;
    const SPEC_NUM_COMPOSITION_COEFFS: usize = 256;
    const SPEC_QUOTIENT_RANDOMIZER_LEN: usize = 123;
    const SPEC_QUOTIENT_STRIDE: usize = 3_973;
    const SPEC_COMPOSITION_DEGREE_BOUND: usize = 31_907;
    const SPEC_FINAL_DOMAIN: usize = 4_096;
    const SPEC_FINAL_POLY_LEN: usize = 128;
    const SPEC_NUM_OOD_EVALS: usize = 130;
    const SPEC_NUM_DEEP_COEFFS: usize = 70;
    const SPEC_SHAPE_ID: u16 = 4;
    const SPEC_AIR_ID: u16 = 4;
    const SPEC_HEADER_BYTES: usize = 14_448;
    const SPEC_QUERY_BYTES: usize = 3_536;
    const SPEC_PROOF_BYTES: usize = 230_144;
    const SPEC_ROW_BYTES: usize = 520;
    const SPEC_QUERY_OFFSETS: [usize; 6] = [1_040, 1_072, 1_424, 1_936, 1_968, 2_320];
    const SPEC_H_FRI_CAPS: [usize; 4] = [6_248, 7_272, 8_296, 9_320];
    const SPEC_H_FINAL_POLY: usize = 10_344;
    const SPEC_H_POW_NONCE: usize = 14_440;
    const SPEC_LAYER0_PATH_LEN: usize = 11;
    const SPEC_FRI_PATH_LENS: [usize; 4] = [10, 9, 8, 7];
    const SPEC_FRAGMENT_BYTES: usize = 14_144;
    const SPEC_LAYER0_TREE_DEPTH: usize = 16;
    const SPEC_TRACE_LEAF_BYTES: usize = 1_074;
    const SPEC_FRI_TREES: [(usize, usize, usize); 4] = [(32_768, 15, 10), (16_384, 14, 9), (8_192, 13, 8), (4_096, 12, 7)];
    const SPEC_RECORDS: usize = 2;
    const SPEC_PAYLOAD_BYTES: usize = 232_832;
    const SPEC_NUM_CHUNKS: usize = 61;
    const SPEC_LAST_CHUNK_BYTES: usize = 2_432;
    const SPEC_BUFFER_ACCOUNT_BYTES: usize = 232_896;
    const SPEC_MASK_ROWS_MIN: usize = 252;
    const SPEC_MAX_WITNESS_ROWS: usize = 3_844;
    const SPEC_QUOTIENT_FREE_DIMS: usize = 3_444;
    const SPEC_MASK_POLY_DIMS: usize = 16_384;
    const SPEC_MASK_OPENED_DIMS: usize = 488;
    const SPEC_SALTED_LEAVES: usize = 131_072;
    const SPEC_VIEW_DIMS: usize = 13_842;
    const SPEC_DIMS_PER_QUERY: usize = 210;
    const SPEC_TEST_COMPOSITION_DEGREE: usize = 28_917;
}
