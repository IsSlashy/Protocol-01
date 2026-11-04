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
use crate::params::ProfileV61;
use crate::shape::{fragment_queries, Shape};

pub const FELT_BYTES: usize = 8;
pub const EXT_BYTES: usize = p01_transcript_v2::EXT_BYTES;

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
/// Siblings on a layer-`i` path (V61: 10, 9, 8, 7).
pub const fn fri_path_len<S: Shape>(i: usize) -> usize {
    (fri_tree_depth::<S>(i) - CAP_HEIGHT) as usize
}

// ---- one query (shape-independent part) -----------------------------------------
/// The trace-tree row at pair index j (the point x_j) opens every query. A row
/// is the w_c constrained felts, then the 4 mask felts (the coordinates of R
/// at that point); the row at -x_j follows (`S::Q_TRACE_HI`).
pub const Q_TRACE_LO: usize = 0;
/// A leaf salt (SPEC §4). Not a field element: no canonicity check.
pub const SALT_BYTES: usize = LEAF_SALT_BYTES;
/// The k chunk values at one point, 32 bytes each.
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
// Profile V61: SPEC.md §7 and §19.
const _: () = assert!(EXT_BYTES == 32 && FELT_BYTES == 8);
const _: () = assert!(ProfileV61::HEADER_BYTES == 14_448);
const _: () = assert!(ProfileV61::Q_TRACE_SALT == 1_040 && ProfileV61::Q_QUOT_SALT == 1_936 && ProfileV61::Q_FRI == 2_320);
const _: () = assert!(ProfileV61::QUERY_BYTES == 3_536);
const _: () = assert!(ProfileV61::PROOF_BYTES == 230_144);
const _: () = assert!(fragment_range::<ProfileV61>(1).1 - fragment_range::<ProfileV61>(1).0 == 14_144);
const _: () = assert!(FRI_COMMITTED_LAYERS == 4 && ProfileV61::NUM_CHUNKS == 61 && ProfileV61::NUM_CHUNKS <= 64); // the buffer's chunk bitmap is a u64
