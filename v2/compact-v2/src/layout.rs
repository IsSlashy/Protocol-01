//! The wire format, byte by byte (SPEC.md §7). Every offset is a constant:
//! the proof has one length, and nothing in it is variable or deduplicated.
//!
//! Proof = HEADER ‖ query 0 ‖ … ‖ query 35. Queries are in transcript draw
//! order, so fragment f owns the contiguous byte range of queries 9f .. 9f + 8.

use crate::params::*;

pub const FELT_BYTES: usize = 8;
pub const EXT_BYTES: usize = 24;

pub const MAGIC: [u8; 4] = *b"P1V2";

// ---- header -------------------------------------------------------------
pub const H_MAGIC: usize = 0;
pub const H_VERSION: usize = 4;
pub const H_SHAPE: usize = 6;
pub const H_SALT: usize = 8;
pub const H_TRACE_CAP: usize = 40;
pub const H_QUOTIENT_CAP: usize = H_TRACE_CAP + COMMITMENT_BYTES;
/// T_c(z) for the 31 constrained columns, T_c(z·g) for the same, then the 8
/// chunks at z. The mask columns have no out-of-domain value.
pub const H_OOD: usize = H_QUOTIENT_CAP + COMMITMENT_BYTES;
pub const OOD_BYTES: usize = NUM_OOD_EVALS * EXT_BYTES;
pub const H_FRI_CAPS: usize = H_OOD + OOD_BYTES;
pub const H_FINAL_POLY: usize = H_FRI_CAPS + FRI_COMMITTED_LAYERS * COMMITMENT_BYTES;
pub const FINAL_POLY_BYTES: usize = FINAL_POLY_LEN * EXT_BYTES;
pub const H_POW_NONCE: usize = H_FINAL_POLY + FINAL_POLY_BYTES;
pub const HEADER_BYTES: usize = H_POW_NONCE + 8;

/// Offset of the cap of committed FRI layer `i` (1-based, 1..=4).
pub const fn h_fri_cap(i: usize) -> usize {
    H_FRI_CAPS + (i - 1) * COMMITMENT_BYTES
}

// ---- Merkle depths --------------------------------------------------------
/// Depth of the trace and quotient trees: |D0|/2 pair leaves, 2^14.
pub const LAYER0_TREE_DEPTH: u32 = LDE_LOG2 - 1;
/// Siblings on a trace or quotient path, from leaf to cap: 14 - 5 = 9.
pub const LAYER0_PATH_LEN: usize = (LAYER0_TREE_DEPTH - CAP_HEIGHT) as usize;

/// Evaluations of committed FRI layer `i` (1..=4): |D0| / 2^i.
pub const fn fri_layer_size(i: usize) -> usize {
    LDE_SIZE >> i
}
/// Depth of layer `i`'s tree (pair leaves): log2(|D0|) - 1 - i.
pub const fn fri_tree_depth(i: usize) -> u32 {
    LDE_LOG2 - 1 - i as u32
}
/// Siblings on a layer-`i` path: 8, 7, 6, 5 for i = 1..4.
pub const fn fri_path_len(i: usize) -> usize {
    (fri_tree_depth(i) - CAP_HEIGHT) as usize
}

// ---- one query --------------------------------------------------------------
/// Trace-tree row at pair index j (the point x_j), then at j + |D0|/2 (the
/// point -x_j). A row is the 31 constrained felts, then the 3 mask felts
/// (the coordinates of R at that point).
pub const Q_TRACE_LO: usize = 0;
pub const ROW_BYTES: usize = TRACE_TREE_WIDTH * FELT_BYTES;
pub const Q_TRACE_HI: usize = ROW_BYTES;
/// The trace leaf's salt (SPEC §4). Not a field element: no canonicity check.
pub const SALT_BYTES: usize = LEAF_SALT_BYTES;
pub const Q_TRACE_SALT: usize = Q_TRACE_HI + ROW_BYTES;
pub const Q_TRACE_PATH: usize = Q_TRACE_SALT + SALT_BYTES;
pub const PATH0_BYTES: usize = LAYER0_PATH_LEN * NODE_BYTES;
/// Quotient chunks 0..7 at x_j, then at -x_j (F_p^3, 24 bytes each), then the
/// quotient leaf's salt.
pub const Q_QUOT_LO: usize = Q_TRACE_PATH + PATH0_BYTES;
pub const QROW_BYTES: usize = QUOTIENT_SEGMENTS * EXT_BYTES;
pub const Q_QUOT_HI: usize = Q_QUOT_LO + QROW_BYTES;
pub const Q_QUOT_SALT: usize = Q_QUOT_HI + QROW_BYTES;
pub const Q_QUOT_PATH: usize = Q_QUOT_SALT + SALT_BYTES;
/// Start of the FRI openings: per committed layer, the sibling value (the one
/// the verifier does not compute) and its path.
pub const Q_FRI: usize = Q_QUOT_PATH + PATH0_BYTES;

/// Offset, inside a query, of the sibling of committed layer `i` (1..=4).
pub const fn q_fri_sibling(i: usize) -> usize {
    let mut off = Q_FRI;
    let mut l = 1;
    while l < i {
        off += EXT_BYTES + fri_path_len(l) * NODE_BYTES;
        l += 1;
    }
    off
}
/// Offset, inside a query, of the path of committed layer `i`.
pub const fn q_fri_path(i: usize) -> usize {
    q_fri_sibling(i) + EXT_BYTES
}
pub const QUERY_BYTES: usize = q_fri_sibling(FRI_COMMITTED_LAYERS + 1);

// ---- whole proof, fragments, chunks ----------------------------------------
pub const PROOF_BYTES: usize = HEADER_BYTES + NUM_QUERIES * QUERY_BYTES;
pub const FRAGMENT_BYTES: usize = QUERIES_PER_FRAGMENT * QUERY_BYTES;

/// Offset of query `q` in the proof.
pub const fn query_offset(q: usize) -> usize {
    HEADER_BYTES + q * QUERY_BYTES
}
/// Byte range [start, end) of fragment `f`'s queries.
pub const fn fragment_range(f: usize) -> (usize, usize) {
    let start = HEADER_BYTES + f * FRAGMENT_BYTES;
    (start, start + FRAGMENT_BYTES)
}

/// Proof bytes per upload transaction: the transaction-v1 payload the web
/// client already uses (`apps/web/lib/privacy/pool/txv1.ts`, V1_CHUNK_SIZE).
pub const CHUNK_BYTES: usize = 3_840;
pub const NUM_CHUNKS: usize = PROOF_BYTES.div_ceil(CHUNK_BYTES);
/// Byte range [start, end) of chunk `c`. Chunk c always lands at c·CHUNK_BYTES.
pub const fn chunk_range(c: usize) -> (usize, usize) {
    let start = c * CHUNK_BYTES;
    let end = if start + CHUNK_BYTES < PROOF_BYTES { start + CHUNK_BYTES } else { PROOF_BYTES };
    (start, end)
}

// Pins: SPEC.md §7 states these numbers; a change to a parameter must move them.
const _: () = assert!(HEADER_BYTES == 8_640);
const _: () = assert!(Q_TRACE_SALT == 544 && Q_QUOT_SALT == 1_248 && Q_FRI == 1_568);
const _: () = assert!(QUERY_BYTES == 2_496);
const _: () = assert!(PROOF_BYTES == 98_496);
const _: () = assert!(FRAGMENT_BYTES == 22_464);
const _: () = assert!(NUM_CHUNKS == 26);
const _: () = assert!(NUM_CHUNKS <= 64); // the buffer's chunk bitmap is a u64
