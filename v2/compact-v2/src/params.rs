//! The constants of the compact-v2 format, and the shape it implements.
//!
//! The constants that do not depend on the shape open the file: the extension
//! degree, the blowup, the k quotient chunks, the FRI folds and cap, the
//! grinding bits, the leaf salt, the upload chunk and record sizes, the
//! header version and the circuit id. Then the shape, given by the descriptor
//! of `shape::Shape` and pinned at the end of this file:
//!
//! - **profile V61** (lane ext4, 2026-11-03): the value join-split (VJS) shape
//!   at the SHA-256 ceiling. The quartic extension F_p^4 = F_p[x]/(x^4 - 7)
//!   (`p01-ext4`), blowup 32, q = 61 queries ([`V61_QUERIES`], the smallest q
//!   whose quantum Johnson BCIKS20 line reaches 256/3 at g = 20, the
//!   calculator rule) and 20 grinding bits; the VJS AIR's 61 constrained
//!   columns, 40 public-input felts and 2 output records, as for V48 before it.
//!   The fragments follow q and the compute units measured per fragment
//!   ([`V61_QUERIES_PER_FRAGMENT_MAX`]).
//!
//! Profiles R (C6v2 / C7v2, WP4), V48 (the VJS shape over F_p^3, WP4b) and V36
//! (the fallback of V48 with 36 queries, D-V19) were removed with the move to
//! F_p^4: nothing deployed read R or V36, the circuits of R were superseded by
//! the VJS before they had an AIR, and the quantum line of V36 is below even
//! the target of V48. The calculator keeps profile R as the record of the D1
//! decision (`tools/security-levels/src/params.rs`).
//!
//! The hiding construction (SPEC.md §12) follows Haböck and Al Kindi, IACR
//! ePrint 2024/1037, §4.1 and Theorem 7 (https://eprint.iacr.org/2024/1037):
//! row masks on the constrained columns, a randomized split of the quotient,
//! a FRI mask polynomial R opened only at the FRI query points, and salted
//! trace and quotient leaves.
//!
//! `tools/security-levels/tests/v2_format.rs` reads the pins at the end of
//! this file (`ProfileV61::NAME == value` and the shape-independent
//! `NAME == value`) and holds the calculator's profile V61 to them.

use crate::shape::{sealed, shape_is_valid, storage_matches, Shape};
use crate::verify::FragmentReceipt;
use crate::{Ext, Felt};
use p01_transcript_v2::Params;

/// Extension degree of the challenge field F_p^4 (`p01_transcript_v2::Ext`).
pub const EXT_DEGREE: usize = p01_transcript_v2::EXT_DEGREE;

/// Blowup 32, FRI rate 1/32.
pub const BLOWUP_LOG2: u32 = 5;
pub const BLOWUP: usize = 1 << BLOWUP_LOG2;

/// Mask columns: the four base-field coordinates of the FRI mask polynomial
/// R = R_0 + R_1·x + R_2·x^2 + R_3·x^3 in F_p^4[X], degree < n (the basis of
/// `p01-ext4`).
/// Every row comes from the CSPRNG. No constraint reads them, they have no
/// out-of-domain value and no DEEP term, and they are opened only at the FRI
/// query points.
pub const MASK_COLUMNS: usize = EXT_DEGREE;

/// k quotient chunks, each an F_p^4-valued polynomial of degree < n, for every
/// shape. [WP5: k = 9 would make it a shape parameter.]
pub const QUOTIENT_SEGMENTS: usize = 8;

/// g = 20 grinding bits (FRONTIER.md §4 of the ext4 lane, 2026-11-03).
pub const GRINDING_BITS: u8 = p01_transcript_v2::GRINDING_BITS_V2;

/// Merkle cap height: every committed tree is cut 5 levels below its root, and
/// the 32 nodes of that level travel in the header.
pub const CAP_HEIGHT: u32 = 5;
pub const CAP_NODES: usize = 1 << CAP_HEIGHT;
pub const NODE_BYTES: usize = 32;
/// Bytes of one commitment (a cap), as absorbed by the transcript.
pub const COMMITMENT_BYTES: usize = NODE_BYTES * CAP_NODES;
/// Salt in every leaf of the trace and quotient trees (SPEC §4, §12.5).
/// FRI leaves carry none. The 64-byte option of founder decision D-V3 is
/// rejected at launch and not implemented.
pub const LEAF_SALT_BYTES: usize = 32;

/// FRI: 5 folds of arity 2. Fold 0 turns the layer-0 function D̂ = D + R
/// (never committed) into layer 1; layers 1..=4 are committed; fold 4 lands on
/// the final domain, where the prover sends the polynomial in coefficient form.
pub const FRI_COMMITTED_LAYERS: usize = 4;
pub const FRI_FOLDS: usize = FRI_COMMITTED_LAYERS + 1;

/// Coset shift of the LDE domain: 7, the multiplicative generator of F_p^*.
pub const LDE_COSET_SHIFT: u64 = 7;

/// Proof bytes per upload transaction: the transaction-v1 payload the web
/// client already uses (`apps/web/lib/privacy/pool/txv1.ts`, V1_CHUNK_SIZE).
pub const CHUNK_BYTES: usize = 3_840;
/// One output record of the value pool (SPEC-DELTA-V2-VALUE §4.3): detection
/// tag 16, ML-KEM-768 ciphertext 1,088, X25519 ephemeral key 32, body 208.
pub const RECORD_BYTES: usize = 1_344;
/// The largest public-input count a shape may have: the statement digest
/// encodes the public inputs in a stack buffer of this many felts.
pub const MAX_PI_FELTS: usize = 64;

/// Header version.
pub const VERSION: u16 = 2;
/// Statement circuit id: profile V61 serves the value join-split alone. (6
/// and 7 were C6v2 and C7v2 of the removed profile R; they are not reused.)
pub const CIRCUIT_VJS: u16 = 8;

/// The transcript shape of every proof of shape `S`.
pub const fn transcript_params<S: Shape>() -> Params {
    Params {
        commitment_bytes: COMMITMENT_BYTES,
        num_composition_coeffs: S::NUM_COMPOSITION_COEFFS,
        num_ood_evals: S::NUM_OOD_EVALS,
        num_deep_coeffs: S::NUM_DEEP_COEFFS,
        num_fri_layers: FRI_COMMITTED_LAYERS as u32,
        fri_final_poly_len: S::FINAL_POLY_LEN,
        grinding_bits: GRINDING_BITS,
        num_queries: S::NUM_QUERIES,
        lde_domain_size: S::LDE_SIZE as u64,
    }
}

// ---- profile V61 (lane ext4): the value join-split shape over F_p^4 -----------

/// w_c of the VJS AIR (`v2/vjs/src/layout.rs`, W_C).
pub const V61_CONSTRAINED_COLUMNS: usize = 61;

/// q: the smallest query count whose quantum Johnson BCIKS20 line
/// (`calc::quantum_bits`, CMS19, capped by BHT on SHA-256) reaches the SHA-256
/// ceiling 256/3 = 85.33 bits at e = 4, blowup 32, g = 20 (FRONTIER.md §3,
/// sweep of 2026-11-03). `tools/security-levels/tests/v2_format.rs`
/// recomputes it with the calculator at the pinned shape.
pub const V61_QUERIES: usize = 61;

/// The most queries one VerifyFragment transaction checks: the largest count
/// whose worst-case compute units, measured in litesvm on every test flow,
/// stay under the margin rule 1,399,850 / 1.46 = 958,801 CU (SPEC.md §11).
pub const V61_QUERIES_PER_FRAGMENT_MAX: usize = 4;

pub const fn v61_fragments(q: usize) -> usize {
    q.div_ceil(V61_QUERIES_PER_FRAGMENT_MAX)
}

const V61_FRAGMENTS: usize = v61_fragments(V61_QUERIES);
const V61_TRACE_LEN_LOG2: u32 = 12;

/// Profile V61: n = 4,096, w_c = 61, q = 61, 40 public-input felts (index 37
/// V_min, 38 the tree index g, 39 the era), 256 composition coefficients,
/// the 32-byte leaf salt, a final polynomial of 128 coefficients, and 2
/// output records after the proof in the buffer (SPEC-DELTA-V2-VALUE §1.2,
/// §4.3, §5.1). Its shape field and air_id (4) are new: a proof of the F_p^3
/// shape V48 (2) is refused by the length and header checks before anything
/// else.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct ProfileV61;

impl sealed::Sealed for ProfileV61 {}

impl Shape for ProfileV61 {
    const LABEL: &'static str = "V61";
    const SHAPE_ID: u16 = 4;
    const AIR_ID: u16 = 4;
    const TRACE_LEN_LOG2: u32 = V61_TRACE_LEN_LOG2;
    const CONSTRAINED_COLUMNS: usize = V61_CONSTRAINED_COLUMNS;
    const NUM_QUERIES: usize = V61_QUERIES;
    const NUM_FRAGMENTS: usize = V61_FRAGMENTS;
    const PI_FELTS: usize = 40;
    const NUM_COMPOSITION_COEFFS: usize = 256;
    const RECORDS: usize = 2;
    type Cols = [Ext; V61_CONSTRAINED_COLUMNS];
    type Row = [Felt; V61_CONSTRAINED_COLUMNS + MASK_COLUMNS];
    type Alphas = [Ext; 256];
    type DeepDraw = [Ext; V61_CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS + 1];
    type Positions = [u64; V61_QUERIES];
    type PiFelts = [Felt; 40];
    type PiLimbs = [u64; 40];
    type FinalPoly = [Ext; (1 << V61_TRACE_LEN_LOG2) >> FRI_FOLDS];
    type Receipts = [FragmentReceipt; V61_FRAGMENTS];
}

// ---- pins -------------------------------------------------------------------------
// SPEC.md §2 states these numbers; a change to a parameter must move them.
// tools/security-levels/tests/v2_format.rs reads every `NAME == integer`
// inside the `const _: () = assert!(...);` lines.

// Shape-independent.
const _: () = assert!(EXT_DEGREE == 4 && QUOTIENT_SEGMENTS == 8 && FRI_FOLDS == 5 && FRI_COMMITTED_LAYERS == 4);
const _: () = assert!(GRINDING_BITS == 20 && BLOWUP == 32 && LEAF_SALT_BYTES == 32 && COMMITMENT_BYTES == 1_024);
const _: () = assert!(MASK_COLUMNS == EXT_DEGREE && CAP_NODES == 32);

// Profile V61: e, n, |D0|, q, w_c, k, r, fragments, L (the calculator's profile V61).
const _: () = assert!(ProfileV61::TRACE_LEN == 4_096 && ProfileV61::LDE_SIZE == 131_072);
const _: () = assert!(ProfileV61::NUM_QUERIES == 61 && ProfileV61::CONSTRAINED_COLUMNS == 61);
const _: () = assert!(ProfileV61::TRACE_TREE_WIDTH == 65 && ProfileV61::FINAL_DOMAIN == 4_096 && ProfileV61::FINAL_POLY_LEN == 128);
const _: () = assert!(ProfileV61::QUOTIENT_RANDOMIZER_LEN == 123 && ProfileV61::QUOTIENT_STRIDE == 3_973);
const _: () = assert!(ProfileV61::COMPOSITION_DEGREE_BOUND == 31_907 && ProfileV61::NUM_COMPOSITION_COEFFS == 256);
const _: () = assert!(ProfileV61::NUM_OOD_EVALS == 130 && ProfileV61::NUM_DEEP_COEFFS == 70 && ProfileV61::BATCHED_FUNCTIONS == 70);
const _: () = assert!(ProfileV61::NUM_FRAGMENTS == 16 && ProfileV61::QUERIES_PER_FRAGMENT == 4 && ProfileV61::PI_FELTS == 40);
const _: () = assert!(ProfileV61::SHAPE_ID == 4 && ProfileV61::AIR_ID == 4 && ProfileV61::RECORDS == 2);
const _: () = assert!(shape_is_valid::<ProfileV61>() && storage_matches::<ProfileV61>());
