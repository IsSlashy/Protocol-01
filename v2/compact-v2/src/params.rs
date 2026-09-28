//! The constants of the compact-v2 format, and the three shapes it implements.
//!
//! The constants that do not depend on the shape open the file: the extension
//! degree, the blowup, the k quotient chunks, the FRI folds and cap, the
//! grinding bits, the leaf salt, the upload chunk and record sizes, the
//! header version and the circuit ids. Then the three profiles, each given by
//! the descriptor of `shape::Shape` and pinned at the end of this file:
//!
//! - **profile R** (founder decision D1, 2026-09-23; WP4): the C6v2 / C7v2
//!   shape, byte for byte the format WP4 committed (`tests/profile_r_bytes.rs`
//!   holds honest and faulty R proofs to the SHA-256 of the committed code's);
//! - **profile V48** (founder decision D-V2, 2026-09-26; WP4b): the value
//!   join-split (VJS) shape of SPEC-DELTA-V2-VALUE §1.2. Its w_c is WP5's to
//!   fix ([`V48_CONSTRAINED_COLUMNS`], [WP5]); q follows w_c by the calculator
//!   rule of D-V2 ([`v48_queries`]), and the fragments follow q ([`v48_fragments`]);
//! - **profile V36** (founder decision D-V19, 2026-09-27; WP4b): the tested
//!   fallback of V48, used only if the WP10 latency gate fails with V48 and
//!   the free levers of SPEC-DELTA-V2-VALUE §8. It is the V48 descriptor with
//!   q = 36 ([`V36_QUERIES`]) and the fragments that follow it: the same AIR,
//!   the same statements and the same header and query layout, with its own
//!   shape field and air_id. Its soundness figures are the calculator's
//!   (SPEC.md §19.5); they are below the quantum target of D-V2.
//!
//! The hiding construction (SPEC.md §12) follows Haböck and Al Kindi, IACR
//! ePrint 2024/1037, §4.1 and Theorem 7 (https://eprint.iacr.org/2024/1037),
//! for every shape: row masks on the constrained columns, a randomized split
//! of the quotient, a FRI mask polynomial R opened only at the FRI query
//! points, and salted trace and quotient leaves.
//!
//! `tools/security-levels/tests/v2_format.rs` reads the pins at the end of
//! this file (`ProfileR::NAME == value`, `ProfileV48::NAME == value`,
//! `ProfileV36::NAME == value`, and the shape-independent `NAME == value`)
//! and holds the calculator's profiles R, V48 and V36 to them.

use crate::shape::{sealed, shape_is_valid, storage_matches, Shape};
use crate::verify::FragmentReceipt;
use p01_ext3::{Ext3, Felt};
use p01_transcript_v2::Params;

/// Extension degree of the challenge field F_p^3.
pub const EXT_DEGREE: usize = 3;

/// Blowup 32, FRI rate 1/32.
pub const BLOWUP_LOG2: u32 = 5;
pub const BLOWUP: usize = 1 << BLOWUP_LOG2;

/// Mask columns: the three base-field coordinates of the FRI mask polynomial
/// R = R_0 + R_1·x + R_2·x^2 in F_p^3[X], degree < n (the basis of `p01-ext3`).
/// Every row comes from the CSPRNG. No constraint reads them, they have no
/// out-of-domain value and no DEEP term, and they are opened only at the FRI
/// query points.
pub const MASK_COLUMNS: usize = EXT_DEGREE;

/// k quotient chunks, each an F_p^3-valued polynomial of degree < n, for every
/// shape. [WP5: k = 9 would make it a shape parameter.]
pub const QUOTIENT_SEGMENTS: usize = 8;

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
/// Statement circuit ids. Profile R serves C6v2 (insert) and C7v2 (spend);
/// profiles V48 and V36 serve the value join-split alone.
pub const CIRCUIT_INSERT: u16 = 6;
pub const CIRCUIT_SPEND: u16 = 7;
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

// ---- profile R (WP4): the C6v2 / C7v2 shape --------------------------------

/// Profile R: n = 1,024, w_c = 31, q = 36 in 4 fragments of 9, 16 public-input
/// felts, 64 composition coefficients, no records (SPEC §2). [WP5: w_c, k and
/// C stay the design's until the C6v2 / C7v2 AIRs exist.]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct ProfileR;

impl sealed::Sealed for ProfileR {}

impl Shape for ProfileR {
    const LABEL: &'static str = "R";
    const SHAPE_ID: u16 = 1;
    const AIR_ID: u16 = 1;
    const TRACE_LEN_LOG2: u32 = 10;
    const CONSTRAINED_COLUMNS: usize = 31;
    const NUM_QUERIES: usize = 36;
    const NUM_FRAGMENTS: usize = 4;
    const PI_FELTS: usize = 16;
    const NUM_COMPOSITION_COEFFS: usize = 64;
    const RECORDS: usize = 0;
    type Cols = [Ext3; 31];
    type Row = [Felt; 34];
    type Alphas = [Ext3; 64];
    type DeepDraw = [Ext3; 40];
    type Positions = [u64; 36];
    type PiFelts = [Felt; 16];
    type PiLimbs = [u64; 16];
    type FinalPoly = [Ext3; 32];
    type Receipts = [FragmentReceipt; 4];
}

// ---- profile V48 (WP4b): the value join-split shape --------------------------

/// [WP5] w_c of the VJS AIR: SPEC-DELTA-V2-VALUE §1.2's estimate (61; 60 if
/// WP5 places the output zero flag in the kind column of the output slots).
/// WP5 fixes it; q, the fragments and every derived pin below follow it.
pub const V48_CONSTRAINED_COLUMNS: usize = 61;

/// The calculator rule of founder decision D-V2 (SPEC-DELTA-V2-VALUE §2.1,
/// log synthesis-11): the smallest q whose quantum Johnson BCIKS20 line
/// reaches 64 is 48 for w_c 60 to 63 and 49 for w_c 64 to 68.
/// `tools/security-levels/tests/v2_format.rs` recomputes it with the
/// calculator at the pinned w_c, and `tests/shapes.rs` checks this function
/// against the rule's table.
pub const fn v48_queries(w_c: usize) -> usize {
    if w_c >= 64 {
        49
    } else {
        48
    }
}

/// Fragments of at most 6 queries (SPEC-DELTA-V2-VALUE §2.2: with batch
/// inversion about 0.87M CU per fragment [E]; WP6 measures): 8 × 6 at q = 48,
/// 9 (8 × 6 + 1) at q = 49.
pub const V48_QUERIES_PER_FRAGMENT_MAX: usize = 6;

pub const fn v48_fragments(q: usize) -> usize {
    q.div_ceil(V48_QUERIES_PER_FRAGMENT_MAX)
}

const V48_Q: usize = v48_queries(V48_CONSTRAINED_COLUMNS);
const V48_TRACE_LEN_LOG2: u32 = 12;

/// Profile V48: n = 4,096, w_c from WP5, q by the calculator rule, 40
/// public-input felts (index 37 V_min, 38 the tree index g, 39 the era: no
/// padding left since the ninth-round revision of SPEC-DELTA-V2-VALUE §1.2
/// and §5.1), 256 composition coefficients [E], the committed 32-byte salt
/// format, a final polynomial of 128 coefficients, and 2 output records after
/// the proof in the buffer (SPEC-DELTA-V2-VALUE §1.2, §4.3, §5.1).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct ProfileV48;

impl sealed::Sealed for ProfileV48 {}

impl Shape for ProfileV48 {
    const LABEL: &'static str = "V48";
    const SHAPE_ID: u16 = 2;
    const AIR_ID: u16 = 2;
    const TRACE_LEN_LOG2: u32 = V48_TRACE_LEN_LOG2;
    const CONSTRAINED_COLUMNS: usize = V48_CONSTRAINED_COLUMNS;
    const NUM_QUERIES: usize = V48_Q;
    const NUM_FRAGMENTS: usize = v48_fragments(V48_Q);
    const PI_FELTS: usize = 40;
    const NUM_COMPOSITION_COEFFS: usize = 256;
    const RECORDS: usize = 2;
    type Cols = [Ext3; V48_CONSTRAINED_COLUMNS];
    type Row = [Felt; V48_CONSTRAINED_COLUMNS + MASK_COLUMNS];
    type Alphas = [Ext3; 256];
    type DeepDraw = [Ext3; V48_CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS + 1];
    type Positions = [u64; V48_Q];
    type PiFelts = [Felt; 40];
    type PiLimbs = [u64; 40];
    type FinalPoly = [Ext3; (1 << V48_TRACE_LEN_LOG2) >> FRI_FOLDS];
    type Receipts = [FragmentReceipt; v48_fragments(V48_Q)];
}

// ---- profile V36 (WP4b): the fallback of founder decision D-V19 ---------------

/// q of profile V36 (founder decision D-V19, 2026-09-27; SPEC-DELTA-V2-VALUE
/// §1.2 and §2.1, row V36 = VJS-61-s32). It is fixed, not given by the rule
/// of D-V2: V36 trades soundness for 10 fewer chunks and 2 fewer fragments,
/// and is used only if the WP10 latency gate fails with V48.
pub const V36_QUERIES: usize = 36;

/// Profile V36: the V48 descriptor (n = 4,096, w_c from WP5, 40 public-input
/// felts, 256 composition coefficients [E], a final polynomial of 128
/// coefficients, 2 output records, the committed 32-byte salt format) with
/// q = 36 in 6 fragments of 6. Its air_id (3) differs from V48's because the
/// transcript's parameters, the query count among them, are fixed per
/// (version, air_id) and absorbed nowhere else (p01-transcript-v2, `Params`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct ProfileV36;

impl sealed::Sealed for ProfileV36 {}

impl Shape for ProfileV36 {
    const LABEL: &'static str = "V36";
    const SHAPE_ID: u16 = 3;
    const AIR_ID: u16 = 3;
    const TRACE_LEN_LOG2: u32 = V48_TRACE_LEN_LOG2;
    const CONSTRAINED_COLUMNS: usize = V48_CONSTRAINED_COLUMNS;
    const NUM_QUERIES: usize = V36_QUERIES;
    const NUM_FRAGMENTS: usize = v48_fragments(V36_QUERIES);
    const PI_FELTS: usize = 40;
    const NUM_COMPOSITION_COEFFS: usize = 256;
    const RECORDS: usize = 2;
    type Cols = [Ext3; V48_CONSTRAINED_COLUMNS];
    type Row = [Felt; V48_CONSTRAINED_COLUMNS + MASK_COLUMNS];
    type Alphas = [Ext3; 256];
    type DeepDraw = [Ext3; V48_CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS + 1];
    type Positions = [u64; V36_QUERIES];
    type PiFelts = [Felt; 40];
    type PiLimbs = [u64; 40];
    type FinalPoly = [Ext3; (1 << V48_TRACE_LEN_LOG2) >> FRI_FOLDS];
    type Receipts = [FragmentReceipt; v48_fragments(V36_QUERIES)];
}

// ---- pins -------------------------------------------------------------------------
// SPEC.md §2 and SPEC-DELTA-V2-VALUE §1.2 state these numbers; a change to a
// parameter must move them. tools/security-levels/tests/v2_format.rs reads
// every `NAME == integer` inside the `const _: () = assert!(...);` lines.

// Shape-independent.
const _: () = assert!(EXT_DEGREE == 3 && QUOTIENT_SEGMENTS == 8 && FRI_FOLDS == 5 && FRI_COMMITTED_LAYERS == 4);
const _: () = assert!(GRINDING_BITS == 16 && BLOWUP == 32 && LEAF_SALT_BYTES == 32 && COMMITMENT_BYTES == 1_024);
const _: () = assert!(MASK_COLUMNS == EXT_DEGREE && CAP_NODES == 32);

// Profile R: e, n, |D0|, q, w_c, k, r, fragments, L (the calculator's profile R).
const _: () = assert!(ProfileR::TRACE_LEN == 1_024 && ProfileR::LDE_SIZE == 32_768);
const _: () = assert!(ProfileR::NUM_QUERIES == 36 && ProfileR::CONSTRAINED_COLUMNS == 31);
const _: () = assert!(ProfileR::TRACE_TREE_WIDTH == 34 && ProfileR::FINAL_DOMAIN == 1_024 && ProfileR::FINAL_POLY_LEN == 32);
const _: () = assert!(ProfileR::QUOTIENT_RANDOMIZER_LEN == 73 && ProfileR::QUOTIENT_STRIDE == 951);
const _: () = assert!(ProfileR::COMPOSITION_DEGREE_BOUND == 7_681 && ProfileR::NUM_COMPOSITION_COEFFS == 64);
const _: () = assert!(ProfileR::NUM_OOD_EVALS == 70 && ProfileR::NUM_DEEP_COEFFS == 40 && ProfileR::BATCHED_FUNCTIONS == 40);
const _: () = assert!(ProfileR::NUM_FRAGMENTS == 4 && ProfileR::QUERIES_PER_FRAGMENT == 9 && ProfileR::PI_FELTS == 16);
const _: () = assert!(ProfileR::SHAPE_ID == 1 && ProfileR::AIR_ID == 1 && ProfileR::RECORDS == 0);
const _: () = assert!(shape_is_valid::<ProfileR>() && storage_matches::<ProfileR>());

// Profile V48 at w_c = 61 [WP5]: the same list (the calculator's profile V48).
const _: () = assert!(ProfileV48::TRACE_LEN == 4_096 && ProfileV48::LDE_SIZE == 131_072);
const _: () = assert!(ProfileV48::NUM_QUERIES == 48 && ProfileV48::CONSTRAINED_COLUMNS == 61);
const _: () = assert!(ProfileV48::TRACE_TREE_WIDTH == 64 && ProfileV48::FINAL_DOMAIN == 4_096 && ProfileV48::FINAL_POLY_LEN == 128);
const _: () = assert!(ProfileV48::QUOTIENT_RANDOMIZER_LEN == 97 && ProfileV48::QUOTIENT_STRIDE == 3_999);
const _: () = assert!(ProfileV48::COMPOSITION_DEGREE_BOUND == 32_089 && ProfileV48::NUM_COMPOSITION_COEFFS == 256);
const _: () = assert!(ProfileV48::NUM_OOD_EVALS == 130 && ProfileV48::NUM_DEEP_COEFFS == 70 && ProfileV48::BATCHED_FUNCTIONS == 70);
const _: () = assert!(ProfileV48::NUM_FRAGMENTS == 8 && ProfileV48::QUERIES_PER_FRAGMENT == 6 && ProfileV48::PI_FELTS == 40);
const _: () = assert!(ProfileV48::SHAPE_ID == 2 && ProfileV48::AIR_ID == 2 && ProfileV48::RECORDS == 2);
const _: () = assert!(shape_is_valid::<ProfileV48>() && storage_matches::<ProfileV48>());

// Profile V36 at w_c = 61 [WP5]: the same list (the calculator's profile V36).
const _: () = assert!(ProfileV36::TRACE_LEN == 4_096 && ProfileV36::LDE_SIZE == 131_072);
const _: () = assert!(ProfileV36::NUM_QUERIES == 36 && ProfileV36::CONSTRAINED_COLUMNS == 61);
const _: () = assert!(ProfileV36::TRACE_TREE_WIDTH == 64 && ProfileV36::FINAL_DOMAIN == 4_096 && ProfileV36::FINAL_POLY_LEN == 128);
const _: () = assert!(ProfileV36::QUOTIENT_RANDOMIZER_LEN == 73 && ProfileV36::QUOTIENT_STRIDE == 4_023);
const _: () = assert!(ProfileV36::COMPOSITION_DEGREE_BOUND == 32_257 && ProfileV36::NUM_COMPOSITION_COEFFS == 256);
const _: () = assert!(ProfileV36::NUM_OOD_EVALS == 130 && ProfileV36::NUM_DEEP_COEFFS == 70 && ProfileV36::BATCHED_FUNCTIONS == 70);
const _: () = assert!(ProfileV36::NUM_FRAGMENTS == 6 && ProfileV36::QUERIES_PER_FRAGMENT == 6 && ProfileV36::PI_FELTS == 40);
const _: () = assert!(ProfileV36::SHAPE_ID == 3 && ProfileV36::AIR_ID == 3 && ProfileV36::RECORDS == 2);
const _: () = assert!(shape_is_valid::<ProfileV36>() && storage_matches::<ProfileV36>());

#[cfg(test)]
mod tests {
    //! Profile V48 at w_c = 64, where WP5 may land: the calculator rule gives
    //! q = 49, in 9 fragments of at most 6 queries (the last one holds one).
    //! A shape for these tests only (its header id and air_id 0xFFFF are no
    //! verifier's, and no other shape's);
    //! it shows that the descriptor takes that case, with the sizes of
    //! SPEC-DELTA-V2-VALUE §2.1, row VJS-64-s32-q49 (179,520 bytes, 182,208
    //! with the two records, 48 chunks).
    use super::*;
    use crate::shape::fragment_queries;

    const W: usize = 64;
    const Q: usize = v48_queries(W);

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
    pub(crate) struct V48At64;

    impl sealed::Sealed for V48At64 {}

    impl Shape for V48At64 {
        const LABEL: &'static str = "V48 at w_c = 64 (tests only)";
        const SHAPE_ID: u16 = 0xFFFF;
        const AIR_ID: u16 = 0xFFFF;
        const TRACE_LEN_LOG2: u32 = 12;
        const CONSTRAINED_COLUMNS: usize = W;
        const NUM_QUERIES: usize = Q;
        const NUM_FRAGMENTS: usize = v48_fragments(Q);
        const PI_FELTS: usize = 40;
        const NUM_COMPOSITION_COEFFS: usize = 256;
        const RECORDS: usize = 2;
        type Cols = [Ext3; W];
        type Row = [Felt; W + MASK_COLUMNS];
        type Alphas = [Ext3; 256];
        type DeepDraw = [Ext3; W + QUOTIENT_SEGMENTS + 1];
        type Positions = [u64; Q];
        type PiFelts = [Felt; 40];
        type PiLimbs = [u64; 40];
        type FinalPoly = [Ext3; 128];
        type Receipts = [FragmentReceipt; v48_fragments(Q)];
    }

    #[test]
    fn at_64_columns_the_rule_gives_49_queries_in_9_fragments_of_at_most_6() {
        let () = V48At64::CHECK;
        assert!(shape_is_valid::<V48At64>() && storage_matches::<V48At64>());
        assert_eq!((V48At64::NUM_QUERIES, V48At64::NUM_FRAGMENTS, V48At64::QUERIES_PER_FRAGMENT), (49, 9, 6));
        for f in 0..8 {
            assert_eq!(fragment_queries::<V48At64>(f), (6 * f, 6 * f + 6), "fragment {f}");
        }
        assert_eq!(fragment_queries::<V48At64>(8), (48, 49), "the last fragment holds one query");
        // SPEC-DELTA-V2-VALUE §2.1, row VJS-64-s32-q49.
        assert_eq!(V48At64::PROOF_BYTES, 179_520);
        assert_eq!(V48At64::PAYLOAD_BYTES, 182_208);
        assert_eq!(V48At64::NUM_CHUNKS, 48);
        // SPEC §12.3 at q = 49: 4q + 6 mask rows, h_p = 2q + 1.
        assert_eq!((V48At64::MASK_ROWS_MIN, V48At64::QUOTIENT_RANDOMIZER_LEN), (202, 99));
        assert_eq!(V48At64::COMPOSITION_DEGREE_BOUND, 7 * (4_096 - 99) + 4_096);
    }

    /// The same shape end to end: an honest proof of the VJS-shaped test AIR
    /// verifies in its 9 fragments (the last one checks query 48 alone) and
    /// in phase 2.
    #[cfg(feature = "test-air")]
    #[test]
    fn a_proof_at_64_columns_verifies_in_its_9_fragments() {
        use crate::prover::{prove, Csprng, ProverInput};
        use crate::shape::FixedArray;
        use crate::statement::{digest_for_proof, PublicStatement};
        use crate::test_air::{build_trace, test_num_pi, HashDrbg, TestAir};
        use crate::verify::{verify_fragment, verify_proof};
        use p01_transcript_v2::Sha2Backend as H;

        let npi = test_num_pi(CIRCUIT_VJS);
        let mut limbs = [0u64; 40];
        for (i, l) in limbs.iter_mut().enumerate().take(npi) {
            *l = 1 + i as u64;
        }
        let pi = PublicStatement::<V48At64>::new(CIRCUIT_VJS, limbs);
        let mut rng = HashDrbg::new([0x64; 32]);
        let mut secret = alloc::vec![Felt::ZERO; W - npi];
        rng.fill_felts(&mut secret);
        let trace = build_trace::<V48At64, CIRCUIT_VJS>(&pi, &secret).expect("witness");
        let (deployment, submitter) = ([0xD5; 32], [0x5B; 32]);
        let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &deployment, submitter: &submitter };
        let proof = prove::<TestAir<V48At64, CIRCUIT_VJS>, H, _>(&input, &mut rng).expect("honest proof");
        assert_eq!(proof.len(), 179_520);
        let digest = digest_for_proof::<V48At64, H>(&proof, &pi, &deployment, &submitter).unwrap();
        for f in 0..9 {
            assert!(verify_fragment::<V48At64, H>(&digest, &proof, f).is_ok(), "fragment {f}");
        }
        assert!(verify_fragment::<V48At64, H>(&digest, &proof, 9).is_err());
        // A flip in query 48 is refused by fragment 8 and by no other.
        let mut t = proof.clone();
        let off = crate::layout::query_offset::<V48At64>(48) + 7;
        t[off] ^= 0x10;
        assert!(verify_fragment::<V48At64, H>(&digest, &t, 8).is_err());
        assert!(verify_fragment::<V48At64, H>(&digest, &t, 7).is_ok());
        let receipts = <V48At64 as Shape>::Receipts::filled(FragmentReceipt::EMPTY);
        assert_eq!(receipts.as_ref().len(), 9);
        assert_eq!(
            verify_proof::<TestAir<V48At64, CIRCUIT_VJS>, H>(&proof, &pi, &deployment, &submitter).map(|v| v.0),
            Ok(CIRCUIT_VJS)
        );
    }
}
