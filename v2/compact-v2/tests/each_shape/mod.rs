//! Runs a generic test body on each proof shape, and states, as literal
//! numbers, what SPEC.md says of each shape (WP4b). No feature is needed.
//!
//! `shape_tests!(name, ...)` turns each generic `fn name<S: Expect>()` into a
//! module `name` with one test per shape (`name::profile_r`, ...), so a failure
//! names the shape. The numbers of [`Expect`] are written here from SPEC.md §2,
//! §4, §7, §10 and §12.3: for profile R the committed WP4 values, for profile
//! V48 the same rules applied by hand at n = 4,096, w_c = 61, q = 48, and for
//! profile V36 (the fallback of founder decision D-V19) at n = 4,096, w_c = 61,
//! q = 36 (SPEC.md §19, and SPEC-DELTA-V2-VALUE §1.2 and §2.1 for the proof
//! length, the buffer and the chunks). None is computed from the crate.
#![allow(dead_code)]

use p01_compact_v2::params::{ProfileR, ProfileV36, ProfileV48};
use p01_compact_v2::Shape;

#[macro_export]
macro_rules! shape_tests {
    ($($name:ident),* $(,)?) => {
        $(
            mod $name {
                #[test]
                fn profile_r() {
                    super::$name::<p01_compact_v2::params::ProfileR>()
                }
                #[test]
                fn profile_v48() {
                    super::$name::<p01_compact_v2::params::ProfileV48>()
                }
                #[test]
                fn profile_v36() {
                    super::$name::<p01_compact_v2::params::ProfileV36>()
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

impl Expect for ProfileR {
    const SPEC_TRACE_LEN: usize = 1_024;
    const SPEC_LDE_SIZE: usize = 32_768;
    const SPEC_CONSTRAINED_COLUMNS: usize = 31;
    const SPEC_TRACE_TREE_WIDTH: usize = 34;
    const SPEC_NUM_QUERIES: usize = 36;
    const SPEC_NUM_FRAGMENTS: usize = 4;
    const SPEC_QUERIES_PER_FRAGMENT: usize = 9;
    const SPEC_PI_FELTS: usize = 16;
    const SPEC_NUM_COMPOSITION_COEFFS: usize = 64;
    const SPEC_QUOTIENT_RANDOMIZER_LEN: usize = 73;
    const SPEC_QUOTIENT_STRIDE: usize = 951;
    const SPEC_COMPOSITION_DEGREE_BOUND: usize = 7_681;
    const SPEC_FINAL_DOMAIN: usize = 1_024;
    const SPEC_FINAL_POLY_LEN: usize = 32;
    const SPEC_NUM_OOD_EVALS: usize = 70;
    const SPEC_NUM_DEEP_COEFFS: usize = 40;
    const SPEC_SHAPE_ID: u16 = 1;
    const SPEC_AIR_ID: u16 = 1;
    const SPEC_HEADER_BYTES: usize = 8_640;
    const SPEC_QUERY_BYTES: usize = 2_496;
    const SPEC_PROOF_BYTES: usize = 98_496;
    const SPEC_ROW_BYTES: usize = 272;
    const SPEC_QUERY_OFFSETS: [usize; 6] = [544, 576, 864, 1_248, 1_280, 1_568];
    const SPEC_H_FRI_CAPS: [usize; 4] = [3_768, 4_792, 5_816, 6_840];
    const SPEC_H_FINAL_POLY: usize = 7_864;
    const SPEC_H_POW_NONCE: usize = 8_632;
    const SPEC_LAYER0_PATH_LEN: usize = 9;
    const SPEC_FRI_PATH_LENS: [usize; 4] = [8, 7, 6, 5];
    const SPEC_FRAGMENT_BYTES: usize = 22_464;
    const SPEC_LAYER0_TREE_DEPTH: usize = 14;
    const SPEC_TRACE_LEAF_BYTES: usize = 578;
    const SPEC_FRI_TREES: [(usize, usize, usize); 4] = [(8_192, 13, 8), (4_096, 12, 7), (2_048, 11, 6), (1_024, 10, 5)];
    const SPEC_RECORDS: usize = 0;
    const SPEC_PAYLOAD_BYTES: usize = 98_496;
    const SPEC_NUM_CHUNKS: usize = 26;
    const SPEC_LAST_CHUNK_BYTES: usize = 2_496;
    const SPEC_BUFFER_ACCOUNT_BYTES: usize = 98_560;
    const SPEC_MASK_ROWS_MIN: usize = 150;
    const SPEC_MAX_WITNESS_ROWS: usize = 874;
    const SPEC_QUOTIENT_FREE_DIMS: usize = 1_533;
    const SPEC_MASK_POLY_DIMS: usize = 3_072;
    const SPEC_MASK_OPENED_DIMS: usize = 216;
    const SPEC_SALTED_LEAVES: usize = 32_768;
    const SPEC_VIEW_DIMS: usize = 4_914;
    const SPEC_DIMS_PER_QUERY: usize = 128;
    const SPEC_TEST_COMPOSITION_DEGREE: usize = 7_311;
}

/// Profile V48 at w_c = 61 [WP5], q = 48.
impl Expect for ProfileV48 {
    const SPEC_TRACE_LEN: usize = 4_096;
    const SPEC_LDE_SIZE: usize = 131_072;
    const SPEC_CONSTRAINED_COLUMNS: usize = 61;
    const SPEC_TRACE_TREE_WIDTH: usize = 64;
    const SPEC_NUM_QUERIES: usize = 48;
    const SPEC_NUM_FRAGMENTS: usize = 8;
    const SPEC_QUERIES_PER_FRAGMENT: usize = 6;
    const SPEC_PI_FELTS: usize = 40;
    const SPEC_NUM_COMPOSITION_COEFFS: usize = 256;
    const SPEC_QUOTIENT_RANDOMIZER_LEN: usize = 97;
    const SPEC_QUOTIENT_STRIDE: usize = 3_999;
    const SPEC_COMPOSITION_DEGREE_BOUND: usize = 32_089;
    const SPEC_FINAL_DOMAIN: usize = 4_096;
    const SPEC_FINAL_POLY_LEN: usize = 128;
    const SPEC_NUM_OOD_EVALS: usize = 130;
    const SPEC_NUM_DEEP_COEFFS: usize = 70;
    const SPEC_SHAPE_ID: u16 = 2;
    const SPEC_AIR_ID: u16 = 2;
    const SPEC_HEADER_BYTES: usize = 12_384;
    const SPEC_QUERY_BYTES: usize = 3_360;
    const SPEC_PROOF_BYTES: usize = 173_664;
    const SPEC_ROW_BYTES: usize = 512;
    const SPEC_QUERY_OFFSETS: [usize; 6] = [1_024, 1_056, 1_408, 1_792, 1_824, 2_176];
    const SPEC_H_FRI_CAPS: [usize; 4] = [5_208, 6_232, 7_256, 8_280];
    const SPEC_H_FINAL_POLY: usize = 9_304;
    const SPEC_H_POW_NONCE: usize = 12_376;
    const SPEC_LAYER0_PATH_LEN: usize = 11;
    const SPEC_FRI_PATH_LENS: [usize; 4] = [10, 9, 8, 7];
    const SPEC_FRAGMENT_BYTES: usize = 20_160;
    const SPEC_LAYER0_TREE_DEPTH: usize = 16;
    const SPEC_TRACE_LEAF_BYTES: usize = 1_058;
    const SPEC_FRI_TREES: [(usize, usize, usize); 4] = [(32_768, 15, 10), (16_384, 14, 9), (8_192, 13, 8), (4_096, 12, 7)];
    const SPEC_RECORDS: usize = 2;
    const SPEC_PAYLOAD_BYTES: usize = 176_352;
    const SPEC_NUM_CHUNKS: usize = 46;
    const SPEC_LAST_CHUNK_BYTES: usize = 3_552;
    const SPEC_BUFFER_ACCOUNT_BYTES: usize = 176_416;
    const SPEC_MASK_ROWS_MIN: usize = 198;
    const SPEC_MAX_WITNESS_ROWS: usize = 3_898;
    const SPEC_QUOTIENT_FREE_DIMS: usize = 2_037;
    const SPEC_MASK_POLY_DIMS: usize = 12_288;
    const SPEC_MASK_OPENED_DIMS: usize = 288;
    const SPEC_SALTED_LEAVES: usize = 131_072;
    const SPEC_VIEW_DIMS: usize = 9_798;
    const SPEC_DIMS_PER_QUERY: usize = 188;
    const SPEC_TEST_COMPOSITION_DEGREE: usize = 28_863;
}

/// Profile V36 (founder decision D-V19, 2026-09-27): the V48 AIR at w_c = 61
/// [WP5] with q = 36, in 6 fragments of 6. Only q moves from V48, so the
/// header, the query layout, the trees and the leaves are V48's; the proof
/// holds 36 queries (12,384 + 36 × 3,360), and the q-dependent hiding counts
/// are profile R's (b = 4q + 6 = 150, h_p = 2q + 1 = 73), at n = 4,096.
impl Expect for ProfileV36 {
    const SPEC_TRACE_LEN: usize = 4_096;
    const SPEC_LDE_SIZE: usize = 131_072;
    const SPEC_CONSTRAINED_COLUMNS: usize = 61;
    const SPEC_TRACE_TREE_WIDTH: usize = 64;
    const SPEC_NUM_QUERIES: usize = 36;
    const SPEC_NUM_FRAGMENTS: usize = 6;
    const SPEC_QUERIES_PER_FRAGMENT: usize = 6;
    const SPEC_PI_FELTS: usize = 40;
    const SPEC_NUM_COMPOSITION_COEFFS: usize = 256;
    const SPEC_QUOTIENT_RANDOMIZER_LEN: usize = 73;
    const SPEC_QUOTIENT_STRIDE: usize = 4_023;
    const SPEC_COMPOSITION_DEGREE_BOUND: usize = 32_257;
    const SPEC_FINAL_DOMAIN: usize = 4_096;
    const SPEC_FINAL_POLY_LEN: usize = 128;
    const SPEC_NUM_OOD_EVALS: usize = 130;
    const SPEC_NUM_DEEP_COEFFS: usize = 70;
    const SPEC_SHAPE_ID: u16 = 3;
    const SPEC_AIR_ID: u16 = 3;
    const SPEC_HEADER_BYTES: usize = 12_384;
    const SPEC_QUERY_BYTES: usize = 3_360;
    const SPEC_PROOF_BYTES: usize = 133_344;
    const SPEC_ROW_BYTES: usize = 512;
    const SPEC_QUERY_OFFSETS: [usize; 6] = [1_024, 1_056, 1_408, 1_792, 1_824, 2_176];
    const SPEC_H_FRI_CAPS: [usize; 4] = [5_208, 6_232, 7_256, 8_280];
    const SPEC_H_FINAL_POLY: usize = 9_304;
    const SPEC_H_POW_NONCE: usize = 12_376;
    const SPEC_LAYER0_PATH_LEN: usize = 11;
    const SPEC_FRI_PATH_LENS: [usize; 4] = [10, 9, 8, 7];
    const SPEC_FRAGMENT_BYTES: usize = 20_160;
    const SPEC_LAYER0_TREE_DEPTH: usize = 16;
    const SPEC_TRACE_LEAF_BYTES: usize = 1_058;
    const SPEC_FRI_TREES: [(usize, usize, usize); 4] = [(32_768, 15, 10), (16_384, 14, 9), (8_192, 13, 8), (4_096, 12, 7)];
    const SPEC_RECORDS: usize = 2;
    const SPEC_PAYLOAD_BYTES: usize = 136_032;
    const SPEC_NUM_CHUNKS: usize = 36;
    const SPEC_LAST_CHUNK_BYTES: usize = 1_632;
    const SPEC_BUFFER_ACCOUNT_BYTES: usize = 136_096;
    const SPEC_MASK_ROWS_MIN: usize = 150;
    const SPEC_MAX_WITNESS_ROWS: usize = 3_946;
    const SPEC_QUOTIENT_FREE_DIMS: usize = 1_533;
    const SPEC_MASK_POLY_DIMS: usize = 12_288;
    const SPEC_MASK_OPENED_DIMS: usize = 216;
    const SPEC_SALTED_LEAVES: usize = 131_072;
    const SPEC_VIEW_DIMS: usize = 7_542;
    const SPEC_DIMS_PER_QUERY: usize = 188;
    const SPEC_TEST_COMPOSITION_DEGREE: usize = 28_815;
}
