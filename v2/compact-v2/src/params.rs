//! Profile R (founder decision D1, 2026-09-23) as the C6v2 / C7v2 shape.
//! One shape for insert and spend (decision D6): every constant here is shared,
//! so the two circuits differ in no byte count, no chunk count and no fragment.
//!
//! The hiding construction (SPEC.md §12) follows Haböck and Al Kindi, IACR
//! ePrint 2024/1037, §4.1 and Theorem 7 (https://eprint.iacr.org/2024/1037):
//! row masks on the constrained columns, a randomized split of the quotient,
//! a FRI mask polynomial R opened only at the FRI query points, and salted
//! trace and quotient leaves. Two choices keep every committed polynomial
//! below degree n, so the FRI bound stays n: the row mask replaces the paper's
//! off-domain randomizer, and the split uses the stride m = n - h_p.
//!
//! Values marked [WP5] are placeholders the AIR work must confirm; changing one
//! moves the layout constants, which `const` asserts and `tests/skeleton.rs` pin.
//! `tools/security-levels/tests/v2_format.rs` reads the pins at the end of
//! this file and holds the calculator's profile R to them.

use p01_transcript_v2::Params;

/// Extension degree of the challenge field F_p^3.
pub const EXT_DEGREE: usize = 3;

/// n = 2^10 trace rows (DESIGN-V2 §2; the depth-22 path is in the circuit). [WP5]
pub const TRACE_LEN_LOG2: u32 = 10;
pub const TRACE_LEN: usize = 1 << TRACE_LEN_LOG2;

/// Blowup 32, FRI rate 1/32.
pub const BLOWUP_LOG2: u32 = 5;
pub const BLOWUP: usize = 1 << BLOWUP_LOG2;

/// |D0| = 32,768, the LDE domain (a coset of the order-2^15 subgroup).
pub const LDE_LOG2: u32 = TRACE_LEN_LOG2 + BLOWUP_LOG2;
pub const LDE_SIZE: usize = 1 << LDE_LOG2;
/// Pair leaves of a layer-0 tree: leaf j holds positions j and j + |D0|/2.
pub const PAIR_LEAVES: usize = LDE_SIZE / 2;

/// q = 36 queries, drawn with replacement (p01-transcript-v2 SPEC §3).
pub const NUM_QUERIES: usize = 36;

/// Constrained columns: the AIR's committed base-field columns. Each carries
/// at least `zk::MASK_ROWS_MIN` = 150 mask rows. DESIGN-V2 has 31; its 2 lift
/// columns are gone, because the randomized quotient split replaces them
/// (SPEC §12). [WP5]
pub const CONSTRAINED_COLUMNS: usize = 31;
/// Mask columns: the three base-field coordinates of the FRI mask polynomial
/// R = R_0 + R_1·x + R_2·x^2 in F_p^3[X], degree < n (the basis of `p01-ext3`).
/// Every row comes from the CSPRNG. No constraint reads them, they have no
/// out-of-domain value and no DEEP term, and they are opened only at the FRI
/// query points. They take the place of DESIGN-V2's 3 randomizer columns.
pub const MASK_COLUMNS: usize = EXT_DEGREE;
/// Base-field values in one trace-tree row: the constrained columns, then the
/// mask columns.
pub const TRACE_TREE_WIDTH: usize = CONSTRAINED_COLUMNS + MASK_COLUMNS;

/// k quotient chunks, each an F_p^3-valued polynomial of degree < n. [WP5]
pub const QUOTIENT_SEGMENTS: usize = 8;
/// h_p: F_p^3 coefficients of each chunk randomizer t_i. HK24 eq. (9) asks
/// h_p >= n_F + n_D = 1 + 2q = 73: the chunks are opened at z and at the 2q
/// points of the query pairs.
pub const QUOTIENT_RANDOMIZER_LEN: usize = 2 * NUM_QUERIES + 1;
/// m, the stride of the split q = sum_{i<k} X^(i·m) q_i. With m = n - h_p,
/// every randomized chunk q_i - t_(i-1) + X^m·t_i keeps degree < n.
pub const QUOTIENT_STRIDE: usize = TRACE_LEN - QUOTIENT_RANDOMIZER_LEN;
/// The composition polynomial must have degree < (k - 1)·m + n = 7,681: the
/// top block keeps n coefficients, the others m. [WP5]
pub const COMPOSITION_DEGREE_BOUND: usize = (QUOTIENT_SEGMENTS - 1) * QUOTIENT_STRIDE + TRACE_LEN;

/// Composition coefficients drawn for BOTH circuits (the transcript shape must
/// not depend on the circuit). An AIR with fewer constraints ignores the rest.
/// Equal to the calculator's assumption A3 (C <= 64).
pub const NUM_COMPOSITION_COEFFS: usize = 64;

/// g = 16 grinding bits.
pub const GRINDING_BITS: u8 = p01_transcript_v2::GRINDING_BITS_V2;

/// Merkle cap height: every committed tree is cut 5 levels below its root, and
/// the 32 nodes of that level travel in the header.
pub const CAP_HEIGHT: u32 = 5;
pub const CAP_NODES: usize = 1 << CAP_HEIGHT;
pub const NODE_BYTES: usize = 32;
/// Bytes of one commitment (a cap), as absorbed by the transcript.
pub const COMMITMENT_BYTES: usize = NODE_BYTES * CAP_NODES;
/// Salt in every leaf of the trace and quotient trees (SPEC §4, §12.5).
/// FRI leaves carry none.
pub const LEAF_SALT_BYTES: usize = 32;

/// FRI: 5 folds of arity 2. Fold 0 turns the layer-0 function D̂ = D + R
/// (never committed) into layer 1; layers 1..=4 are committed; fold 4 lands on
/// the final domain, where the prover sends the polynomial in coefficient form.
pub const FRI_COMMITTED_LAYERS: usize = 4;
pub const FRI_FOLDS: usize = FRI_COMMITTED_LAYERS + 1;
/// Size of the final domain: 32,768 / 2^5 = 1,024.
pub const FINAL_DOMAIN: usize = LDE_SIZE >> FRI_FOLDS;
/// Coefficients of the final polynomial: n / 2^5 = 32 (degree < 32).
/// The rate this enforces is FINAL_POLY_LEN / FINAL_DOMAIN = 1/32.
pub const FINAL_POLY_LEN: usize = TRACE_LEN >> FRI_FOLDS;
/// The degree bound FRI enforces on layer 0: 32 · 2^5 = 1,024 = n. The mask R
/// is uniform on exactly this space (HK24 Lemma 2).
pub const FRI_DEGREE_BOUND: usize = FINAL_POLY_LEN << FRI_FOLDS;

/// OOD values: T_c(z) and T_c(z·g) for the constrained columns, then the
/// chunks at z. The mask columns have none.
pub const NUM_OOD_EVALS: usize = 2 * CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS;
/// DEEP coefficients, option B of question Q12 (founder decision 2026-09-23:
/// one two-point quotient per constrained column, SPEC §6.3): gamma_c for the
/// 31 constrained columns, delta_j for the 8 chunks, then beta_0, the fold-0
/// challenge (SPEC §5: no commitment sits between the DEEP coefficients and
/// fold 0, so one draw yields both). R enters with coefficient 1, which is not
/// drawn. Option A (separate gamma_c and gamma'_c) would have drawn 71.
pub const NUM_DEEP_COEFFS: usize = CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS + 1;
/// Index of beta_0 inside the DEEP draw.
pub const BETA0_INDEX: usize = NUM_DEEP_COEFFS - 1;
/// L, the functions batched into the FRI layer-0 function D̂ = D + R, as the
/// calculator counts them (SPEC §13): the 31 two-point column quotients, the
/// 8 chunk quotients, and R, the affine offset with coefficient 1 (HK24 eq.
/// (2)). `tools/security-levels` reads this pin.
pub const BATCHED_FUNCTIONS: usize = CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS + 1;

/// Verification fragments and their query groups (queries 9f .. 9f + 8, in
/// transcript draw order).
pub const NUM_FRAGMENTS: usize = 4;
pub const QUERIES_PER_FRAGMENT: usize = NUM_QUERIES / NUM_FRAGMENTS;

/// Public inputs, padded to one count for both circuits (C6v2 uses 13 and
/// three zeros; C7v2 uses 16). Padding must be zero.
pub const PI_FELTS: usize = 16;

/// Coset shift of the LDE domain: 7, the multiplicative generator of F_p^*.
pub const LDE_COSET_SHIFT: u64 = 7;

/// Header fields.
pub const VERSION: u16 = 2;
/// The one v2 shape: profile R, C6v2 / C7v2. It is not a circuit id.
pub const SHAPE_R: u16 = 1;
/// Statement digest fields (p01-transcript-v2 SPEC §1).
pub const AIR_ID: u16 = 1;
pub const CIRCUIT_INSERT: u16 = 6;
pub const CIRCUIT_SPEND: u16 = 7;

/// The transcript shape of every v2 proof.
pub const fn transcript_params() -> Params {
    Params {
        commitment_bytes: COMMITMENT_BYTES,
        num_composition_coeffs: NUM_COMPOSITION_COEFFS,
        num_ood_evals: NUM_OOD_EVALS,
        num_deep_coeffs: NUM_DEEP_COEFFS,
        num_fri_layers: FRI_COMMITTED_LAYERS as u32,
        fri_final_poly_len: FINAL_POLY_LEN,
        grinding_bits: GRINDING_BITS,
        num_queries: NUM_QUERIES,
        lde_domain_size: LDE_SIZE as u64,
    }
}

const _: () = assert!(NUM_QUERIES.is_multiple_of(NUM_FRAGMENTS));
const _: () = assert!(GRINDING_BITS == 16);
const _: () = assert!(FINAL_DOMAIN == 1024 && FINAL_POLY_LEN == 32);
const _: () = assert!(FINAL_DOMAIN / FINAL_POLY_LEN == BLOWUP);
// Every committed tree must have at least CAP_NODES pair leaves.
const _: () = assert!((LDE_SIZE >> (FRI_COMMITTED_LAYERS + 1)) >= CAP_NODES);
// Trace columns, mask columns and randomized chunks all have degree < n, and
// FRI enforces exactly n on layer 0: the rate stays 1/32 with the hiding
// construction in place.
const _: () = assert!(FRI_DEGREE_BOUND == TRACE_LEN);
const _: () = assert!(QUOTIENT_RANDOMIZER_LEN == 73 && QUOTIENT_STRIDE == 951);
const _: () = assert!(QUOTIENT_STRIDE + QUOTIENT_RANDOMIZER_LEN == TRACE_LEN);
const _: () = assert!(COMPOSITION_DEGREE_BOUND == 7_681);
const _: () = assert!(MASK_COLUMNS == EXT_DEGREE && TRACE_TREE_WIDTH == 34);
const _: () = assert!(NUM_OOD_EVALS == 70 && NUM_DEEP_COEFFS == 40);
// The shape `tools/security-levels` models as profile R (tests/v2_format.rs
// there reads these lines): e, n, |D0|, q, w_c, k, r, fragments, L.
const _: () = assert!(EXT_DEGREE == 3 && TRACE_LEN == 1_024 && LDE_SIZE == 32_768);
const _: () = assert!(NUM_QUERIES == 36 && CONSTRAINED_COLUMNS == 31 && QUOTIENT_SEGMENTS == 8);
const _: () = assert!(FRI_FOLDS == 5 && NUM_FRAGMENTS == 4 && QUERIES_PER_FRAGMENT == 9);
const _: () = assert!(BATCHED_FUNCTIONS == 40);
