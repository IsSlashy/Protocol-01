//! The wire format, byte by byte (SPEC.md §7). Every offset is a constant of
//! the shape: a proof has one length, and nothing in it is variable or
//! deduplicated.
//!
//! Proof = HEADER ‖ query 0 ‖ … ‖ query q-1. Queries are in transcript draw
//! order, so fragment f owns the contiguous byte range of its queries.
//!
//! The offsets up to the OOD values do not depend on the shape (the caps have
//! a fixed size); the others are the derived constants of `shape::Shape`
//! (`S::HEADER_BYTES`, `S::QUERY_BYTES`, `S::PROOF_BYTES`, the `S::Q_*` offsets
//! inside a query), and the functions below give the per-layer and per-query
//! ones. Every profile is pinned at the end of this file.

use crate::params::{CHUNK_BYTES, COMMITMENT_BYTES, FRI_COMMITTED_LAYERS, NODE_BYTES, QUOTIENT_SEGMENTS};
use crate::params::{CAP_HEIGHT, LEAF_SALT_BYTES};
use crate::params::{ProfileR, ProfileV36, ProfileV48};
use crate::shape::{fragment_queries, Shape};

pub const FELT_BYTES: usize = 8;
pub const EXT_BYTES: usize = 24;

pub const MAGIC: [u8; 4] = *b"P1V2";

// ---- header (shape-independent part) ------------------------------------------
pub const H_MAGIC: usize = 0;
pub const H_VERSION: usize = 4;
pub const H_SHAPE: usize = 6;
pub const H_SALT: usize = 8;
pub const H_TRACE_CAP: usize = 40;
pub const H_QUOTIENT_CAP: usize = H_TRACE_CAP + COMMITMENT_BYTES;
/// T_c(z) for the constrained columns, T_c(z·g) for the same, then the k
/// chunks at z (`S::OOD_BYTES` long). The mask columns have no OOD value.
pub const H_OOD: usize = H_QUOTIENT_CAP + COMMITMENT_BYTES;

/// Offset of the cap of committed FRI layer `i` (1-based, 1..=4).
pub const fn h_fri_cap<S: Shape>(i: usize) -> usize {
    S::H_FRI_CAPS + (i - 1) * COMMITMENT_BYTES
}

// ---- Merkle depths -------------------------------------------------------------
/// Evaluations of committed FRI layer `i` (1..=4): |D0| / 2^i.
pub const fn fri_layer_size<S: Shape>(i: usize) -> usize {
    S::LDE_SIZE >> i
}
/// Depth of layer `i`'s tree (pair leaves): log2(|D0|) - 1 - i.
pub const fn fri_tree_depth<S: Shape>(i: usize) -> u32 {
    S::LDE_LOG2 - 1 - i as u32
}
/// Siblings on a layer-`i` path (R: 8, 7, 6, 5; V48 and V36: 10, 9, 8, 7).
pub const fn fri_path_len<S: Shape>(i: usize) -> usize {
    (fri_tree_depth::<S>(i) - CAP_HEIGHT) as usize
}

// ---- one query (shape-independent part) -----------------------------------------
/// The trace-tree row at pair index j (the point x_j) opens every query. A row
/// is the w_c constrained felts, then the 3 mask felts (the coordinates of R
/// at that point); the row at -x_j follows (`S::Q_TRACE_HI`).
pub const Q_TRACE_LO: usize = 0;
/// A leaf salt (SPEC §4). Not a field element: no canonicity check.
pub const SALT_BYTES: usize = LEAF_SALT_BYTES;
/// The k chunk values at one point, 24 bytes each.
pub const QROW_BYTES: usize = QUOTIENT_SEGMENTS * EXT_BYTES;

/// Offset, inside a query, of the sibling of committed layer `i` (1..=4).
pub const fn q_fri_sibling<S: Shape>(i: usize) -> usize {
    let mut off = S::Q_FRI;
    let mut l = 1;
    while l < i {
        off += EXT_BYTES + fri_path_len::<S>(l) * NODE_BYTES;
        l += 1;
    }
    off
}
/// Offset, inside a query, of the path of committed layer `i`.
pub const fn q_fri_path<S: Shape>(i: usize) -> usize {
    q_fri_sibling::<S>(i) + EXT_BYTES
}

// ---- whole proof, fragments, chunks ------------------------------------------------
/// Offset of query `q` in the proof.
pub const fn query_offset<S: Shape>(q: usize) -> usize {
    S::HEADER_BYTES + q * S::QUERY_BYTES
}
/// Byte range [start, end) of fragment `f`'s queries.
pub const fn fragment_range<S: Shape>(f: usize) -> (usize, usize) {
    let (a, b) = fragment_queries::<S>(f);
    (query_offset::<S>(a), query_offset::<S>(b))
}

/// Byte range [start, end) of upload chunk `c` in the payload (the proof, then
/// the records). Chunk c always lands at c·CHUNK_BYTES.
pub const fn chunk_range<S: Shape>(c: usize) -> (usize, usize) {
    let start = c * CHUNK_BYTES;
    let end = if start + CHUNK_BYTES < S::PAYLOAD_BYTES { start + CHUNK_BYTES } else { S::PAYLOAD_BYTES };
    (start, end)
}

// Pins: SPEC.md §7 states these numbers; a change to a parameter must move them.
// Profile R, the committed WP4 format.
const _: () = assert!(ProfileR::HEADER_BYTES == 8_640);
const _: () = assert!(ProfileR::Q_TRACE_SALT == 544 && ProfileR::Q_QUOT_SALT == 1_248 && ProfileR::Q_FRI == 1_568);
const _: () = assert!(ProfileR::QUERY_BYTES == 2_496);
const _: () = assert!(ProfileR::PROOF_BYTES == 98_496);
const _: () = assert!(fragment_range::<ProfileR>(1).1 - fragment_range::<ProfileR>(1).0 == 22_464);
const _: () = assert!(ProfileR::NUM_CHUNKS == 26);
const _: () = assert!(FRI_COMMITTED_LAYERS == 4 && ProfileR::NUM_CHUNKS <= 64); // the buffer's chunk bitmap is a u64
// Profile V48 at w_c = 61 [WP5]: SPEC.md §19 and SPEC-DELTA-V2-VALUE §1.2.
const _: () = assert!(ProfileV48::HEADER_BYTES == 12_384);
const _: () = assert!(ProfileV48::Q_TRACE_SALT == 1_024 && ProfileV48::Q_QUOT_SALT == 1_792 && ProfileV48::Q_FRI == 2_176);
const _: () = assert!(ProfileV48::QUERY_BYTES == 3_360);
const _: () = assert!(ProfileV48::PROOF_BYTES == 173_664);
const _: () = assert!(fragment_range::<ProfileV48>(1).1 - fragment_range::<ProfileV48>(1).0 == 20_160);
const _: () = assert!(ProfileV48::NUM_CHUNKS == 46 && ProfileV48::NUM_CHUNKS <= 64);
// Profile V36 at w_c = 61 [WP5]: V48's header and query layout, 36 queries
// (SPEC.md §19.5 and SPEC-DELTA-V2-VALUE §2.1, row V36).
const _: () = assert!(ProfileV36::HEADER_BYTES == 12_384);
const _: () = assert!(ProfileV36::Q_TRACE_SALT == 1_024 && ProfileV36::Q_QUOT_SALT == 1_792 && ProfileV36::Q_FRI == 2_176);
const _: () = assert!(ProfileV36::QUERY_BYTES == 3_360);
const _: () = assert!(ProfileV36::PROOF_BYTES == 133_344);
const _: () = assert!(fragment_range::<ProfileV36>(1).1 - fragment_range::<ProfileV36>(1).0 == 20_160);
const _: () = assert!(ProfileV36::NUM_CHUNKS == 36 && ProfileV36::NUM_CHUNKS <= 64);
