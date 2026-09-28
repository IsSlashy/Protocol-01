//! The shape of a compact-v2 proof (WP4b; SPEC.md §2 and §19).
//!
//! One descriptor fixes every length, every count and the transcript schedule
//! of a proof, so every proof of one shape is identical in form: its length,
//! its upload chunks, its fragments and its phase-2 data. This crate
//! implements three shapes (`params.rs`): profile R (WP4, C6v2 and C7v2, byte
//! for byte the committed WP4 format), profile V48 (WP4b, the value
//! join-split of SPEC-DELTA-V2-VALUE §1.2) and profile V36 (WP4b, V48 with 36
//! queries, the tested fallback of founder decision D-V19).
//!
//! A shape is given by its descriptor: the trace length, the constrained
//! columns, the queries, the fragments, the public-input felts and the
//! composition coefficients drawn, plus the output records its buffer carries
//! and its identifiers. The witness rows follow (n minus the mask rows the
//! queries require, SPEC §12.3). Everything else is derived below, once, as a
//! default associated constant. No profile overrides a derived constant: the
//! trait is sealed, and `params.rs`, `layout.rs`, `zk.rs` and `envelope.rs`
//! pin every derived value of every profile with a compile-time assertion.
//!
//! The storage types are the fixed-length arrays the allocation-free verifier
//! keeps on the stack. Each profile names them with literal lengths, and
//! [`storage_matches`] holds each length to its constant.

use core::fmt::Debug;

use crate::domain::GENERATOR;
use crate::layout::{q_fri_sibling, EXT_BYTES, FELT_BYTES, H_OOD, QROW_BYTES, SALT_BYTES};
use crate::params::{
    BLOWUP, BLOWUP_LOG2, CAP_HEIGHT, CAP_NODES, CHUNK_BYTES, COMMITMENT_BYTES, EXT_DEGREE, FRI_COMMITTED_LAYERS,
    FRI_FOLDS, MASK_COLUMNS, MAX_PI_FELTS, NODE_BYTES, QUOTIENT_SEGMENTS, RECORD_BYTES,
};
use crate::verify::FragmentReceipt;
use p01_ext3::{Ext3, Felt, MODULUS};

/// A fixed-length array used as shape-dependent storage: `[T; N]` for every N.
pub trait FixedArray<T>: Copy + Debug + PartialEq + Eq + AsRef<[T]> + AsMut<[T]> {
    /// N.
    const LEN: usize;
    /// `[v; N]`.
    fn filled(v: T) -> Self;
}

impl<T: Copy + Debug + PartialEq + Eq, const N: usize> FixedArray<T> for [T; N] {
    const LEN: usize = N;
    fn filled(v: T) -> Self {
        [v; N]
    }
}

pub(crate) mod sealed {
    /// Only this crate's profiles implement [`super::Shape`].
    pub trait Sealed {}
}

/// n_F: out-of-domain points, z only; its translate z·g is the factor 2 of
/// the mask-row bound (HK24 eq. (10), SPEC §12.2).
pub const N_F: usize = 1;

/// The descriptor of one proof shape, and everything derived from it.
pub trait Shape: sealed::Sealed + Copy + Debug + Default + PartialEq + Eq + Send + Sync + 'static {
    // ---- identity -------------------------------------------------------------
    /// "R", "V48" or "V36".
    const LABEL: &'static str;
    /// The header's shape field (SPEC §7, offset 6). Not a circuit id: nothing
    /// on the wire names the circuit.
    const SHAPE_ID: u16;
    /// The statement digest's air_id (transcript SPEC §1): the AIR table entry
    /// of this shape. Every shape has its own: the transcript's parameters
    /// (`params::transcript_params`) are fixed per (version, air_id) and
    /// absorbed nowhere else, so the digest is what separates two shapes'
    /// transcripts.
    const AIR_ID: u16;

    // ---- the descriptor ---------------------------------------------------------
    /// log2 of n, the trace rows.
    const TRACE_LEN_LOG2: u32;
    /// w_c, the constrained (AIR) columns. Each carries at least
    /// `MASK_ROWS_MIN` mask rows (SPEC §12).
    const CONSTRAINED_COLUMNS: usize;
    /// q, drawn with replacement (transcript SPEC §3).
    const NUM_QUERIES: usize;
    /// Verification fragments. Fragment f owns queries f·QPF .. min((f + 1)·QPF, q),
    /// QPF = ceil(q / fragments), and none is empty.
    const NUM_FRAGMENTS: usize;
    /// Public-input felts of every statement of this shape (padding must be zero).
    const PI_FELTS: usize;
    /// Composition coefficients drawn for every circuit of the shape (the
    /// transcript shape must not depend on the circuit).
    const NUM_COMPOSITION_COEFFS: usize;
    /// Output records of RECORD_BYTES the buffer carries after the proof
    /// (SPEC-DELTA-V2-VALUE §4.3): 0 for R, 2 for V48 and V36.
    const RECORDS: usize;

    // ---- storage (exact lengths, held to the constants by `storage_matches`) ----
    /// w_c F_p^3 values: T_c(z), T_c(z·g), the gamma_c of the DEEP draw.
    type Cols: FixedArray<Ext3>;
    /// One trace-tree row: w_c constrained felts, then the 3 mask felts of R.
    type Row: FixedArray<Felt>;
    /// The composition coefficients alpha.
    type Alphas: FixedArray<Ext3>;
    /// The DEEP draw: gamma_c (w_c), delta_j (k), beta_0.
    type DeepDraw: FixedArray<Ext3>;
    /// The query positions.
    type Positions: FixedArray<u64>;
    /// The public inputs as felts.
    type PiFelts: FixedArray<Felt>;
    /// The public inputs as u64 limbs (the statement digest's encoding).
    type PiLimbs: FixedArray<u64>;
    /// The final polynomial's coefficients.
    type FinalPoly: FixedArray<Ext3>;
    /// One receipt per fragment.
    type Receipts: FixedArray<FragmentReceipt>;

    // ---- derived: the parameters of SPEC §2 ---------------------------------------
    /// n.
    const TRACE_LEN: usize = 1 << Self::TRACE_LEN_LOG2;
    /// log2 |D0|.
    const LDE_LOG2: u32 = Self::TRACE_LEN_LOG2 + BLOWUP_LOG2;
    /// |D0|, the LDE domain (a coset of the subgroup of that order).
    const LDE_SIZE: usize = 1 << Self::LDE_LOG2;
    /// Pair leaves of a layer-0 tree: leaf j holds positions j and j + |D0|/2.
    const PAIR_LEAVES: usize = Self::LDE_SIZE / 2;
    /// Base-field values in one trace-tree row: the constrained columns, then
    /// the mask columns.
    const TRACE_TREE_WIDTH: usize = Self::CONSTRAINED_COLUMNS + MASK_COLUMNS;
    /// h_p: F_p^3 coefficients of each chunk randomizer t_i. HK24 eq. (9) asks
    /// h_p >= n_F + n_D = 1 + 2q.
    const QUOTIENT_RANDOMIZER_LEN: usize = 2 * Self::NUM_QUERIES + 1;
    /// m, the stride of the split q = sum_{i<k} X^(i·m) q_i; with m = n - h_p
    /// every randomized chunk keeps degree < n.
    const QUOTIENT_STRIDE: usize = Self::TRACE_LEN - Self::QUOTIENT_RANDOMIZER_LEN;
    /// The composition polynomial must have degree < (k - 1)·m + n.
    const COMPOSITION_DEGREE_BOUND: usize = (QUOTIENT_SEGMENTS - 1) * Self::QUOTIENT_STRIDE + Self::TRACE_LEN;
    /// Size of the final domain: |D0| / 2^5.
    const FINAL_DOMAIN: usize = Self::LDE_SIZE >> FRI_FOLDS;
    /// Coefficients of the final polynomial: n / 2^5.
    const FINAL_POLY_LEN: usize = Self::TRACE_LEN >> FRI_FOLDS;
    /// The degree bound FRI enforces on layer 0: FINAL_POLY_LEN · 2^5 = n.
    const FRI_DEGREE_BOUND: usize = Self::FINAL_POLY_LEN << FRI_FOLDS;
    /// OOD values: T_c(z) and T_c(z·g) for the constrained columns, then the
    /// chunks at z. The mask columns have none.
    const NUM_OOD_EVALS: usize = 2 * Self::CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS;
    /// DEEP coefficients (option B of Q12): gamma_c, delta_j, then beta_0.
    const NUM_DEEP_COEFFS: usize = Self::CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS + 1;
    /// Index of beta_0 inside the DEEP draw.
    const BETA0_INDEX: usize = Self::NUM_DEEP_COEFFS - 1;
    /// L, the functions batched into D̂ = D + R as the calculator counts them:
    /// the w_c two-point column quotients, the k chunk quotients, and R.
    const BATCHED_FUNCTIONS: usize = Self::CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS + 1;
    /// Queries per fragment (the last fragment may hold fewer).
    const QUERIES_PER_FRAGMENT: usize = Self::NUM_QUERIES.div_ceil(Self::NUM_FRAGMENTS);
    /// Primitive |D0|-th root of unity: 7^((p - 1)/|D0|).
    const OMEGA_LDE: Felt = GENERATOR.exp((MODULUS - 1) >> Self::LDE_LOG2);
    /// g, the generator of the trace domain H (order n).
    const OMEGA_TRACE: Felt = Self::OMEGA_LDE.exp(BLOWUP as u64);

    // ---- derived: the hiding counts of SPEC §12.3 ------------------------------
    /// n_D: points of D0 at which every committed polynomial is opened (x_j
    /// and -x_j for each query).
    const N_D: usize = 2 * Self::NUM_QUERIES;
    /// HK24 eq. (10): at least 2(e·n_F + n_D) = 4q + 6 mask rows per
    /// constrained column.
    const MASK_ROWS_MIN: usize = 2 * (EXT_DEGREE * N_F + Self::N_D);
    /// The witness rows an AIR may declare: n minus MASK_ROWS_MIN.
    const MAX_WITNESS_ROWS: usize = Self::TRACE_LEN - Self::MASK_ROWS_MIN;
    /// HK24 eq. (9): at least n_F + n_D F_p^3 coefficients per chunk randomizer.
    const QUOTIENT_RANDOMIZER_MIN: usize = N_F + Self::N_D;
    /// Chunk values the split must make uniform: k - 1 free values at each of
    /// the n_F + n_D points, 3 base dimensions each.
    const QUOTIENT_FREE_DIMS: usize = EXT_DEGREE * (QUOTIENT_SEGMENTS - 1) * (N_F + Self::N_D);
    /// Randomness the split draws: (k - 1)·h_p coefficients of F_p^3.
    const QUOTIENT_RANDOMIZER_DIMS: usize = EXT_DEGREE * (QUOTIENT_SEGMENTS - 1) * Self::QUOTIENT_RANDOMIZER_LEN;
    /// R is uniform on F_p^3[X] of degree < FRI_DEGREE_BOUND: its 3 coordinate
    /// columns fill every row.
    const MASK_POLY_DIMS: usize = MASK_COLUMNS * Self::TRACE_LEN;
    /// R is opened at the n_D points of D0 and nowhere else.
    const MASK_OPENED_DIMS: usize = EXT_DEGREE * Self::N_D;
    /// Salted leaves: every leaf of the trace and quotient trees.
    const SALTED_LEAVES: usize = 2 * Self::PAIR_LEAVES;
    /// The IOP view in base-field dimensions, upper bound: the constrained
    /// columns' openings and OOD values, R's openings, the chunks at the n_D
    /// points and at z, one sibling per committed FRI layer per query, and the
    /// final polynomial.
    const VIEW_DIMS: usize = Self::CONSTRAINED_COLUMNS * (Self::N_D + 2 * EXT_DEGREE)
        + Self::MASK_OPENED_DIMS
        + EXT_DEGREE * QUOTIENT_SEGMENTS * (Self::N_D + N_F)
        + EXT_DEGREE * (Self::NUM_QUERIES * FRI_COMMITTED_LAYERS + Self::FINAL_POLY_LEN);

    // ---- derived: the wire format of SPEC §7 ----------------------------------
    /// T_c(z), T_c(z·g), then the chunks at z, 24 bytes each.
    const OOD_BYTES: usize = Self::NUM_OOD_EVALS * EXT_BYTES;
    const H_FRI_CAPS: usize = H_OOD + Self::OOD_BYTES;
    const H_FINAL_POLY: usize = Self::H_FRI_CAPS + FRI_COMMITTED_LAYERS * COMMITMENT_BYTES;
    const FINAL_POLY_BYTES: usize = Self::FINAL_POLY_LEN * EXT_BYTES;
    const H_POW_NONCE: usize = Self::H_FINAL_POLY + Self::FINAL_POLY_BYTES;
    const HEADER_BYTES: usize = Self::H_POW_NONCE + 8;
    /// Depth of the trace and quotient trees: |D0|/2 pair leaves.
    const LAYER0_TREE_DEPTH: u32 = Self::LDE_LOG2 - 1;
    /// Siblings on a trace or quotient path, from leaf to cap.
    const LAYER0_PATH_LEN: usize = (Self::LAYER0_TREE_DEPTH - CAP_HEIGHT) as usize;
    /// One trace-tree row on the wire.
    const ROW_BYTES: usize = Self::TRACE_TREE_WIDTH * FELT_BYTES;
    /// The row at -x_j (the row at x_j sits at offset 0 of a query).
    const Q_TRACE_HI: usize = Self::ROW_BYTES;
    /// The trace leaf's salt (SPEC §4). Not a field element.
    const Q_TRACE_SALT: usize = Self::Q_TRACE_HI + Self::ROW_BYTES;
    const Q_TRACE_PATH: usize = Self::Q_TRACE_SALT + SALT_BYTES;
    const PATH0_BYTES: usize = Self::LAYER0_PATH_LEN * NODE_BYTES;
    /// The k chunks at x_j, then at -x_j, then the quotient leaf's salt.
    const Q_QUOT_LO: usize = Self::Q_TRACE_PATH + Self::PATH0_BYTES;
    const Q_QUOT_HI: usize = Self::Q_QUOT_LO + QROW_BYTES;
    const Q_QUOT_SALT: usize = Self::Q_QUOT_HI + QROW_BYTES;
    const Q_QUOT_PATH: usize = Self::Q_QUOT_SALT + SALT_BYTES;
    /// Start of the FRI openings: per committed layer, the sibling and its path.
    const Q_FRI: usize = Self::Q_QUOT_PATH + Self::PATH0_BYTES;
    const QUERY_BYTES: usize = q_fri_sibling::<Self>(FRI_COMMITTED_LAYERS + 1);
    /// The proof, always this long.
    const PROOF_BYTES: usize = Self::HEADER_BYTES + Self::NUM_QUERIES * Self::QUERY_BYTES;

    // ---- derived: the on-chain envelope of SPEC §10 -------------------------------
    /// What the upload carries: the proof, then the output records.
    const PAYLOAD_BYTES: usize = Self::PROOF_BYTES + Self::RECORDS * RECORD_BYTES;
    /// Upload chunks of CHUNK_BYTES; chunk c always lands at c·CHUNK_BYTES.
    const NUM_CHUNKS: usize = Self::PAYLOAD_BYTES.div_ceil(CHUNK_BYTES);
    /// Bit c set for every chunk c (the buffer's chunk bitmap when complete).
    const CHUNKS_FULL: u64 = if Self::NUM_CHUNKS >= 64 { u64::MAX } else { (1u64 << Self::NUM_CHUNKS) - 1 };

    /// Compile-time validity of the shape, evaluated wherever a generic entry
    /// point is instantiated (every profile also pins it in `params.rs`).
    const CHECK: () = assert!(
        shape_is_valid::<Self>() && storage_matches::<Self>(),
        "a compact-v2 shape breaks an invariant of SPEC §2, §7, §10 or §12"
    );
}

/// The structural invariants every shape must meet.
pub const fn shape_is_valid<S: Shape>() -> bool {
    // Every committed polynomial (constrained columns, mask columns,
    // randomized chunks) has degree < n, and FRI enforces exactly n on layer 0.
    S::FRI_DEGREE_BOUND == S::TRACE_LEN
        && S::QUOTIENT_STRIDE + S::QUOTIENT_RANDOMIZER_LEN == S::TRACE_LEN
        && S::FINAL_DOMAIN / S::FINAL_POLY_LEN == BLOWUP
        // HK24's counts hold (SPEC §12.3).
        && S::QUOTIENT_RANDOMIZER_LEN >= S::QUOTIENT_RANDOMIZER_MIN
        && S::QUOTIENT_RANDOMIZER_DIMS >= S::QUOTIENT_FREE_DIMS
        && S::MASK_POLY_DIMS == EXT_DEGREE * S::FRI_DEGREE_BOUND
        && S::MASK_ROWS_MIN < S::TRACE_LEN
        // Every committed tree has at least CAP_NODES pair leaves.
        && (S::LDE_SIZE >> (FRI_COMMITTED_LAYERS + 1)) >= CAP_NODES
        // A root of unity of order |D0| exists in F_p^*.
        && S::LDE_LOG2 <= 32
        // Every query in exactly one fragment, and no fragment empty.
        && S::NUM_FRAGMENTS >= 1
        && (S::NUM_FRAGMENTS - 1) * S::QUERIES_PER_FRAGMENT < S::NUM_QUERIES
        && S::NUM_FRAGMENTS * S::QUERIES_PER_FRAGMENT >= S::NUM_QUERIES
        // The buffer's chunk bitmap is a u64.
        && S::NUM_CHUNKS <= 64
        && S::PI_FELTS >= 1
        && S::PI_FELTS <= MAX_PI_FELTS
        && S::CONSTRAINED_COLUMNS >= 1
        && S::NUM_COMPOSITION_COEFFS >= 1
}

/// Every storage type has the length its constant states.
pub const fn storage_matches<S: Shape>() -> bool {
    <S::Cols as FixedArray<Ext3>>::LEN == S::CONSTRAINED_COLUMNS
        && <S::Row as FixedArray<Felt>>::LEN == S::TRACE_TREE_WIDTH
        && <S::Alphas as FixedArray<Ext3>>::LEN == S::NUM_COMPOSITION_COEFFS
        && <S::DeepDraw as FixedArray<Ext3>>::LEN == S::NUM_DEEP_COEFFS
        && <S::Positions as FixedArray<u64>>::LEN == S::NUM_QUERIES
        && <S::PiFelts as FixedArray<Felt>>::LEN == S::PI_FELTS
        && <S::PiLimbs as FixedArray<u64>>::LEN == S::PI_FELTS
        && <S::FinalPoly as FixedArray<Ext3>>::LEN == S::FINAL_POLY_LEN
        && <S::Receipts as FixedArray<FragmentReceipt>>::LEN == S::NUM_FRAGMENTS
}

/// The queries of fragment `f`: [start, end).
pub const fn fragment_queries<S: Shape>(f: usize) -> (usize, usize) {
    let start = f * S::QUERIES_PER_FRAGMENT;
    let end = start + S::QUERIES_PER_FRAGMENT;
    (start, if end < S::NUM_QUERIES { end } else { S::NUM_QUERIES })
}

#[cfg(test)]
mod tests {
    //! Descriptors for these tests only, each breaking one invariant that WP5
    //! relies on when it moves w_c (and with it q and the fragments), so that
    //! each such refusing clause is seen to refuse: the fragment rule, the
    //! chunk bound and the public-input bound of [`shape_is_valid`], and every
    //! clause of [`storage_matches`] (the WP4b verification removed two of
    //! them with every test green in round 1, 2026-09-27, and four more in
    //! round 2, 2026-09-28), then the mask-row bound and the lower bounds on
    //! the public inputs, the constrained columns and the composition
    //! coefficients (the WP4b gate removed each of them with every test green,
    //! round 1, 2026-09-28). Every descriptor is V48's at w_c = 61
    //! (n = 4,096, q = 48, 40 public inputs, 256 composition coefficients,
    //! 2 records) except where its name or its parameters say. Header id and
    //! air_id 0xFFFE are no verifier's; nothing here reads `Shape::CHECK`,
    //! which would refuse the broken ones at compile time.
    //!
    //! Three clauses of [`shape_is_valid`] refuse no descriptor that another
    //! clause accepts, at this crate's constants, so no descriptor can break
    //! one of them alone: the cap clause and `LDE_LOG2 <= 32` (the two tests
    //! at the end of this module measure why, and fail if a constant moves so
    //! that the clause starts to decide), and `NUM_FRAGMENTS >= 1` (a
    //! descriptor with no fragment does not compile: `QUERIES_PER_FRAGMENT`
    //! divides by the fragment count, rustc error E0080, with or without the
    //! clause).
    use super::*;
    use crate::params::ProfileV48;

    macro_rules! test_shape {
        ($name:ident, $label:literal, fragments = $f:expr, receipts = $r:expr) => {
            test_shape!($name, $label, queries = 48, fragments = $f, receipts = $r, pi_felts = 40);
        };
        ($name:ident, $label:literal, queries = $q:expr, fragments = $f:expr, receipts = $r:expr, pi_felts = $pi:expr) => {
            #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
            struct $name;
            impl sealed::Sealed for $name {}
            impl Shape for $name {
                const LABEL: &'static str = $label;
                const SHAPE_ID: u16 = 0xFFFE;
                const AIR_ID: u16 = 0xFFFE;
                const TRACE_LEN_LOG2: u32 = 12;
                const CONSTRAINED_COLUMNS: usize = 61;
                const NUM_QUERIES: usize = $q;
                const NUM_FRAGMENTS: usize = $f;
                const PI_FELTS: usize = $pi;
                const NUM_COMPOSITION_COEFFS: usize = 256;
                const RECORDS: usize = 2;
                type Cols = [Ext3; 61];
                type Row = [Felt; 64];
                type Alphas = [Ext3; 256];
                type DeepDraw = [Ext3; 70];
                type Positions = [u64; $q];
                type PiFelts = [Felt; $pi];
                type PiLimbs = [u64; $pi];
                type FinalPoly = [Ext3; 128];
                type Receipts = [FragmentReceipt; $r];
            }
        };
    }

    test_shape!(Control, "V48 at w_c = 61 (tests only)", fragments = 8, receipts = 8);
    test_shape!(EmptyLastFragment, "V48 with 9 fragments (tests only)", fragments = 9, receipts = 9);
    test_shape!(ShortReceipts, "V48 with 7 receipts for 8 fragments (tests only)", fragments = 8, receipts = 7);
    test_shape!(LongReceipts, "V48 with 9 receipts for 8 fragments (tests only)", fragments = 8, receipts = 9);
    test_shape!(Queries68, "V48 with q = 68 in 12 fragments (tests only)", queries = 68, fragments = 12, receipts = 12, pi_felts = 40);
    test_shape!(Queries69, "V48 with q = 69 in 12 fragments (tests only)", queries = 69, fragments = 12, receipts = 12, pi_felts = 40);
    test_shape!(PiFelts64, "V48 with 64 public-input felts (tests only)", queries = 48, fragments = 8, receipts = 8, pi_felts = 64);
    test_shape!(PiFelts65, "V48 with 65 public-input felts (tests only)", queries = 48, fragments = 8, receipts = 8, pi_felts = 65);
    test_shape!(PiFelts1, "V48 with 1 public-input felt (tests only)", queries = 48, fragments = 8, receipts = 8, pi_felts = 1);
    test_shape!(PiFelts0, "V48 with no public-input felt (tests only)", queries = 48, fragments = 8, receipts = 8, pi_felts = 0);

    /// A descriptor with every parameter given, and its storage lengths as
    /// literals worked out by hand: a trace row holds w_c + 3 felts, the DEEP
    /// draw w_c + 8 + 1 values, the final polynomial n / 32 coefficients.
    macro_rules! descriptor {
        ($name:ident, $label:literal, log_n = $t:expr, w_c = $w:expr, q = $q:expr, fragments = $f:expr, pi_felts = $pi:expr,
         coeffs = $a:expr, row = $row:expr, deep = $deep:expr, final_poly = $fin:expr) => {
            #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
            struct $name;
            impl sealed::Sealed for $name {}
            impl Shape for $name {
                const LABEL: &'static str = $label;
                const SHAPE_ID: u16 = 0xFFFE;
                const AIR_ID: u16 = 0xFFFE;
                const TRACE_LEN_LOG2: u32 = $t;
                const CONSTRAINED_COLUMNS: usize = $w;
                const NUM_QUERIES: usize = $q;
                const NUM_FRAGMENTS: usize = $f;
                const PI_FELTS: usize = $pi;
                const NUM_COMPOSITION_COEFFS: usize = $a;
                const RECORDS: usize = 2;
                type Cols = [Ext3; $w];
                type Row = [Felt; $row];
                type Alphas = [Ext3; $a];
                type DeepDraw = [Ext3; $deep];
                type Positions = [u64; $q];
                type PiFelts = [Felt; $pi];
                type PiLimbs = [u64; $pi];
                type FinalPoly = [Ext3; $fin];
                type Receipts = [FragmentReceipt; $f];
            }
        };
    }

    descriptor!(MaskRows62, "n = 256 with q = 62 (tests only)", log_n = 8, w_c = 61, q = 62, fragments = 11, pi_felts = 40,
        coeffs = 256, row = 64, deep = 70, final_poly = 8);
    descriptor!(MaskRows63, "n = 256 with q = 63 (tests only)", log_n = 8, w_c = 61, q = 63, fragments = 11, pi_felts = 40,
        coeffs = 256, row = 64, deep = 70, final_poly = 8);
    descriptor!(Columns1, "V48 with 1 constrained column (tests only)", log_n = 12, w_c = 1, q = 48, fragments = 8, pi_felts = 40,
        coeffs = 256, row = 4, deep = 10, final_poly = 128);
    descriptor!(Columns0, "V48 with no constrained column (tests only)", log_n = 12, w_c = 0, q = 48, fragments = 8, pi_felts = 40,
        coeffs = 256, row = 3, deep = 9, final_poly = 128);
    descriptor!(Coeffs1, "V48 with 1 composition coefficient (tests only)", log_n = 12, w_c = 61, q = 48, fragments = 8,
        pi_felts = 40, coeffs = 1, row = 64, deep = 70, final_poly = 128);
    descriptor!(Coeffs0, "V48 with no composition coefficient (tests only)", log_n = 12, w_c = 61, q = 48, fragments = 8,
        pi_felts = 40, coeffs = 0, row = 64, deep = 70, final_poly = 128);

    /// The positive control: the descriptor of these tests is a valid shape
    /// with V48's derived numbers.
    #[test]
    fn the_control_descriptor_is_a_valid_shape_with_v48s_numbers() {
        let () = Control::CHECK;
        assert!(shape_is_valid::<Control>() && storage_matches::<Control>());
        assert_eq!(
            (Control::PROOF_BYTES, Control::NUM_CHUNKS, Control::QUERIES_PER_FRAGMENT, Control::TRACE_TREE_WIDTH),
            (ProfileV48::PROOF_BYTES, ProfileV48::NUM_CHUNKS, ProfileV48::QUERIES_PER_FRAGMENT, ProfileV48::TRACE_TREE_WIDTH)
        );
        assert_eq!((Control::NUM_DEEP_COEFFS, Control::FINAL_POLY_LEN), (70, 128));
    }

    /// q = 48 in 9 fragments: 6 queries per fragment, so fragments 0 to 7 hold
    /// all 48 and fragment 8 none (the fragment count of q = 49 kept after q
    /// drops back to 48). Its storage is right, and the shape is refused.
    #[test]
    fn a_shape_with_an_empty_fragment_is_refused() {
        assert_eq!(EmptyLastFragment::QUERIES_PER_FRAGMENT, 6);
        assert_eq!(fragment_queries::<EmptyLastFragment>(7), (42, 48));
        assert_eq!(fragment_queries::<EmptyLastFragment>(8), (48, 48), "fragment 8 would verify no query");
        assert!(storage_matches::<EmptyLastFragment>());
        assert!(!shape_is_valid::<EmptyLastFragment>());
    }

    /// A receipt array one short of, or one longer than, the fragments: the
    /// descriptor is valid, and its storage is refused.
    #[test]
    fn a_receipt_array_of_another_length_than_the_fragments_is_refused() {
        assert!(shape_is_valid::<ShortReceipts>() && shape_is_valid::<LongReceipts>());
        assert_eq!(<<ShortReceipts as Shape>::Receipts as FixedArray<FragmentReceipt>>::LEN, 7);
        assert_eq!(<<LongReceipts as Shape>::Receipts as FixedArray<FragmentReceipt>>::LEN, 9);
        assert!(!storage_matches::<ShortReceipts>());
        assert!(!storage_matches::<LongReceipts>());
    }

    /// The buffer's chunk bitmap is a u64: q = 68 fills 64 chunks and is a
    /// valid shape, q = 69 needs 65 and is refused (both in 12 fragments of
    /// at most 6 queries, V48's rule).
    #[test]
    fn a_shape_of_64_chunks_is_valid_and_one_of_65_is_refused() {
        // 12,384 + 3,360 q proof bytes and 2 x 1,344 record bytes, in chunks of 3,840.
        assert_eq!((Queries68::PAYLOAD_BYTES, Queries68::NUM_CHUNKS), (243_552, 64));
        assert_eq!((Queries69::PAYLOAD_BYTES, Queries69::NUM_CHUNKS), (246_912, 65));
        assert_eq!((Queries68::QUERIES_PER_FRAGMENT, Queries69::QUERIES_PER_FRAGMENT), (6, 6));
        assert_eq!(Queries68::CHUNKS_FULL, u64::MAX);
        assert!(shape_is_valid::<Queries68>() && storage_matches::<Queries68>());
        assert!(storage_matches::<Queries69>());
        assert!(!shape_is_valid::<Queries69>());
    }

    /// The statement digest encodes the public inputs in a buffer of
    /// MAX_PI_FELTS = 64 felts: 64 is a valid shape, 65 is refused.
    #[test]
    fn a_shape_of_64_public_input_felts_is_valid_and_one_of_65_is_refused() {
        assert_eq!(MAX_PI_FELTS, 64);
        assert_eq!((PiFelts64::PI_FELTS, PiFelts65::PI_FELTS), (64, 65));
        assert!(shape_is_valid::<PiFelts64>() && storage_matches::<PiFelts64>());
        assert!(storage_matches::<PiFelts65>());
        assert!(!shape_is_valid::<PiFelts65>());
    }

    /// HK24 eq. (10) asks 4q + 6 mask rows in each constrained column of n
    /// rows. At n = 256, q = 62 needs 254 and is a valid shape; q = 63 needs
    /// 258 and is refused. Both are in 11 fragments of at most 6 queries
    /// (V48's rule) and 46 chunks: 9,504 header bytes and 2,592 per query
    /// (paths of 7, then 6, 5, 4 and 3 siblings), plus the 2 records.
    #[test]
    fn a_shape_whose_mask_rows_do_not_fit_in_its_trace_is_refused() {
        assert_eq!((MaskRows62::TRACE_LEN, MaskRows62::MASK_ROWS_MIN, MaskRows63::MASK_ROWS_MIN), (256, 254, 258));
        assert_eq!((MaskRows62::HEADER_BYTES, MaskRows62::QUERY_BYTES), (9_504, 2_592));
        assert_eq!((MaskRows62::PROOF_BYTES, MaskRows63::PROOF_BYTES), (170_208, 172_800));
        assert_eq!((MaskRows62::NUM_CHUNKS, MaskRows63::NUM_CHUNKS), (46, 46));
        assert_eq!((MaskRows62::QUERIES_PER_FRAGMENT, MaskRows63::QUERIES_PER_FRAGMENT), (6, 6));
        assert!(shape_is_valid::<MaskRows62>() && storage_matches::<MaskRows62>());
        assert!(storage_matches::<MaskRows63>());
        assert!(!shape_is_valid::<MaskRows63>());
    }

    /// A statement of no public-input felt is refused; one felt is a valid
    /// shape.
    #[test]
    fn a_shape_without_a_public_input_felt_is_refused() {
        assert_eq!((PiFelts1::PI_FELTS, PiFelts0::PI_FELTS), (1, 0));
        assert!(shape_is_valid::<PiFelts1>() && storage_matches::<PiFelts1>());
        assert!(storage_matches::<PiFelts0>());
        assert!(!shape_is_valid::<PiFelts0>());
    }

    /// A shape of no constrained column (a trace row of the 3 mask felts
    /// alone) is refused; one column is a valid shape.
    #[test]
    fn a_shape_without_a_constrained_column_is_refused() {
        assert_eq!((Columns1::TRACE_TREE_WIDTH, Columns1::NUM_DEEP_COEFFS), (4, 10));
        assert_eq!((Columns0::TRACE_TREE_WIDTH, Columns0::NUM_DEEP_COEFFS), (3, 9));
        assert!(shape_is_valid::<Columns1>() && storage_matches::<Columns1>());
        assert!(storage_matches::<Columns0>());
        assert!(!shape_is_valid::<Columns0>());
    }

    /// A shape that draws no composition coefficient is refused; one
    /// coefficient is a valid shape.
    #[test]
    fn a_shape_without_a_composition_coefficient_is_refused() {
        assert_eq!((Coeffs1::NUM_COMPOSITION_COEFFS, Coeffs0::NUM_COMPOSITION_COEFFS), (1, 0));
        assert!(shape_is_valid::<Coeffs1>() && storage_matches::<Coeffs1>());
        assert!(storage_matches::<Coeffs0>());
        assert!(!shape_is_valid::<Coeffs0>());
    }

    /// The Control descriptor with the length of each storage array a
    /// parameter, in the order of [`storage_matches`]: the constrained
    /// columns, a trace row, the composition coefficients, the DEEP draw, the
    /// positions, the public inputs as felts and as limbs, the final
    /// polynomial, the receipts.
    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
    struct Storage<
        const COLS: usize,
        const ROW: usize,
        const ALPHAS: usize,
        const DEEP: usize,
        const POS: usize,
        const PIF: usize,
        const PIL: usize,
        const FIN: usize,
        const RCP: usize,
    >;
    impl<
            const COLS: usize,
            const ROW: usize,
            const ALPHAS: usize,
            const DEEP: usize,
            const POS: usize,
            const PIF: usize,
            const PIL: usize,
            const FIN: usize,
            const RCP: usize,
        > sealed::Sealed for Storage<COLS, ROW, ALPHAS, DEEP, POS, PIF, PIL, FIN, RCP>
    {
    }
    impl<
            const COLS: usize,
            const ROW: usize,
            const ALPHAS: usize,
            const DEEP: usize,
            const POS: usize,
            const PIF: usize,
            const PIL: usize,
            const FIN: usize,
            const RCP: usize,
        > Shape for Storage<COLS, ROW, ALPHAS, DEEP, POS, PIF, PIL, FIN, RCP>
    {
        const LABEL: &'static str = "V48 at w_c = 61, storage lengths as parameters (tests only)";
        const SHAPE_ID: u16 = 0xFFFE;
        const AIR_ID: u16 = 0xFFFE;
        const TRACE_LEN_LOG2: u32 = 12;
        const CONSTRAINED_COLUMNS: usize = 61;
        const NUM_QUERIES: usize = 48;
        const NUM_FRAGMENTS: usize = 8;
        const PI_FELTS: usize = 40;
        const NUM_COMPOSITION_COEFFS: usize = 256;
        const RECORDS: usize = 2;
        type Cols = [Ext3; COLS];
        type Row = [Felt; ROW];
        type Alphas = [Ext3; ALPHAS];
        type DeepDraw = [Ext3; DEEP];
        type Positions = [u64; POS];
        type PiFelts = [Felt; PIF];
        type PiLimbs = [u64; PIL];
        type FinalPoly = [Ext3; FIN];
        type Receipts = [FragmentReceipt; RCP];
    }

    /// A valid descriptor whose storage is refused.
    fn storage_refused<S: Shape>() -> bool {
        shape_is_valid::<S>() && !storage_matches::<S>()
    }

    /// Each storage array one shorter and one longer than the constant it is
    /// held to, every other length right: the descriptor is valid, and its
    /// storage is refused. With every length right, it is accepted.
    #[test]
    fn a_storage_array_one_shorter_or_one_longer_than_its_constant_is_refused() {
        type Right = Storage<61, 64, 256, 70, 48, 40, 40, 128, 8>;
        assert!(shape_is_valid::<Right>() && storage_matches::<Right>());
        assert_eq!(
            (Right::CONSTRAINED_COLUMNS, Right::TRACE_TREE_WIDTH, Right::NUM_COMPOSITION_COEFFS, Right::NUM_DEEP_COEFFS),
            (61, 64, 256, 70)
        );
        assert_eq!((Right::NUM_QUERIES, Right::PI_FELTS, Right::FINAL_POLY_LEN, Right::NUM_FRAGMENTS), (48, 40, 128, 8));
        let cases = [
            (
                "constrained columns",
                storage_refused::<Storage<60, 64, 256, 70, 48, 40, 40, 128, 8>>(),
                storage_refused::<Storage<62, 64, 256, 70, 48, 40, 40, 128, 8>>(),
            ),
            (
                "trace row",
                storage_refused::<Storage<61, 63, 256, 70, 48, 40, 40, 128, 8>>(),
                storage_refused::<Storage<61, 65, 256, 70, 48, 40, 40, 128, 8>>(),
            ),
            (
                "composition coefficients",
                storage_refused::<Storage<61, 64, 255, 70, 48, 40, 40, 128, 8>>(),
                storage_refused::<Storage<61, 64, 257, 70, 48, 40, 40, 128, 8>>(),
            ),
            (
                "DEEP draw",
                storage_refused::<Storage<61, 64, 256, 69, 48, 40, 40, 128, 8>>(),
                storage_refused::<Storage<61, 64, 256, 71, 48, 40, 40, 128, 8>>(),
            ),
            (
                "positions",
                storage_refused::<Storage<61, 64, 256, 70, 47, 40, 40, 128, 8>>(),
                storage_refused::<Storage<61, 64, 256, 70, 49, 40, 40, 128, 8>>(),
            ),
            (
                "public inputs as felts",
                storage_refused::<Storage<61, 64, 256, 70, 48, 39, 40, 128, 8>>(),
                storage_refused::<Storage<61, 64, 256, 70, 48, 41, 40, 128, 8>>(),
            ),
            (
                "public inputs as limbs",
                storage_refused::<Storage<61, 64, 256, 70, 48, 40, 39, 128, 8>>(),
                storage_refused::<Storage<61, 64, 256, 70, 48, 40, 41, 128, 8>>(),
            ),
            (
                "final polynomial",
                storage_refused::<Storage<61, 64, 256, 70, 48, 40, 40, 127, 8>>(),
                storage_refused::<Storage<61, 64, 256, 70, 48, 40, 40, 129, 8>>(),
            ),
            (
                "receipts",
                storage_refused::<Storage<61, 64, 256, 70, 48, 40, 40, 128, 7>>(),
                storage_refused::<Storage<61, 64, 256, 70, 48, 40, 40, 128, 9>>(),
            ),
        ];
        for (what, short, long) in cases {
            assert!(short, "{what}: one shorter");
            assert!(long, "{what}: one longer");
        }
    }

    /// V48's descriptor with the trace length a parameter, for the two
    /// clauses of [`shape_is_valid`] that only the trace length reaches. Its
    /// storage is V48's and is not held to its constants (nothing here calls
    /// [`storage_matches`] on it).
    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
    struct TraceLog2<const T: u32>;
    impl<const T: u32> sealed::Sealed for TraceLog2<T> {}
    impl<const T: u32> Shape for TraceLog2<T> {
        const LABEL: &'static str = "V48 at n = 2^T (tests only)";
        const SHAPE_ID: u16 = 0xFFFE;
        const AIR_ID: u16 = 0xFFFE;
        const TRACE_LEN_LOG2: u32 = T;
        const CONSTRAINED_COLUMNS: usize = 61;
        const NUM_QUERIES: usize = 48;
        const NUM_FRAGMENTS: usize = 8;
        const PI_FELTS: usize = 40;
        const NUM_COMPOSITION_COEFFS: usize = 256;
        const RECORDS: usize = 2;
        type Cols = [Ext3; 61];
        type Row = [Felt; 64];
        type Alphas = [Ext3; 256];
        type DeepDraw = [Ext3; 70];
        type Positions = [u64; 48];
        type PiFelts = [Felt; 40];
        type PiLimbs = [u64; 40];
        type FinalPoly = [Ext3; 128];
        type Receipts = [FragmentReceipt; 8];
    }

    /// No descriptor breaks the cap clause alone (every committed tree has at
    /// least CAP_NODES pair leaves): at this crate's constants (a blowup of
    /// 32, 4 committed FRI layers and 5 folds, 32 cap nodes) it holds exactly
    /// when n >= 32, and so does the clause `FRI_DEGREE_BOUND == TRACE_LEN`
    /// (FRI enforces exactly n), for every trace length whose LDE domain has
    /// a root of unity (n = 2^0 to 2^27). If a constant moves so that the two
    /// differ, this test fails, and the cap clause then needs a descriptor
    /// that breaks it alone.
    #[test]
    fn the_cap_clause_refuses_exactly_the_trace_lengths_the_fri_degree_clause_refuses() {
        fn clauses<const T: u32>() -> (bool, bool) {
            let fri = TraceLog2::<T>::FRI_DEGREE_BOUND == TraceLog2::<T>::TRACE_LEN;
            let cap = (TraceLog2::<T>::LDE_SIZE >> (FRI_COMMITTED_LAYERS + 1)) >= CAP_NODES;
            (fri, cap)
        }
        let by_log_n = [
            clauses::<0>(),
            clauses::<1>(),
            clauses::<2>(),
            clauses::<3>(),
            clauses::<4>(),
            clauses::<5>(),
            clauses::<6>(),
            clauses::<7>(),
            clauses::<8>(),
            clauses::<9>(),
            clauses::<10>(),
            clauses::<11>(),
            clauses::<12>(),
            clauses::<13>(),
            clauses::<14>(),
            clauses::<15>(),
            clauses::<16>(),
            clauses::<17>(),
            clauses::<18>(),
            clauses::<19>(),
            clauses::<20>(),
            clauses::<21>(),
            clauses::<22>(),
            clauses::<23>(),
            clauses::<24>(),
            clauses::<25>(),
            clauses::<26>(),
            clauses::<27>(),
        ];
        assert_eq!(TraceLog2::<27>::LDE_LOG2, 32);
        for (t, (fri, cap)) in by_log_n.into_iter().enumerate() {
            assert_eq!(cap, fri, "n = 2^{t}: the two clauses differ");
            assert_eq!(fri, t >= 5, "n = 2^{t}");
        }
    }

    /// Nor does any descriptor break `LDE_LOG2 <= 32` alone: from n = 2^28
    /// (|D0| = 2^33) on, the final polynomial alone, n / 32 coefficients of
    /// 24 bytes, is longer than the 64 chunks of 3,840 bytes that the u64
    /// chunk bitmap allows (245,760 bytes), so the chunk clause refuses every
    /// such shape (a longer trace only lengthens it). If the constants move so
    /// that the final polynomial of n = 2^28 fits in 64 chunks, this test
    /// fails.
    #[test]
    fn no_trace_length_past_the_two_adic_bound_fits_in_the_chunk_bitmap() {
        assert_eq!(64 * CHUNK_BYTES, 245_760);
        assert_eq!((TraceLog2::<28>::LDE_LOG2, TraceLog2::<28>::FINAL_POLY_LEN), (33, 1 << 23));
        assert_eq!(TraceLog2::<28>::FINAL_POLY_BYTES, 201_326_592);
        let past = [
            (TraceLog2::<28>::FINAL_POLY_BYTES, TraceLog2::<28>::PAYLOAD_BYTES, TraceLog2::<28>::NUM_CHUNKS, shape_is_valid::<TraceLog2<28>>()),
            (TraceLog2::<29>::FINAL_POLY_BYTES, TraceLog2::<29>::PAYLOAD_BYTES, TraceLog2::<29>::NUM_CHUNKS, shape_is_valid::<TraceLog2<29>>()),
            (TraceLog2::<30>::FINAL_POLY_BYTES, TraceLog2::<30>::PAYLOAD_BYTES, TraceLog2::<30>::NUM_CHUNKS, shape_is_valid::<TraceLog2<30>>()),
        ];
        for (k, (final_poly, payload, chunks, valid)) in past.into_iter().enumerate() {
            let t = 28 + k;
            assert!(final_poly > 64 * CHUNK_BYTES && payload >= final_poly, "n = 2^{t}");
            assert!(chunks > 64 && !valid, "n = 2^{t}");
        }
        // Control: the descriptor is V48's at n = 2^12, and valid there.
        assert!(shape_is_valid::<TraceLog2<12>>());
        assert_eq!(TraceLog2::<12>::NUM_CHUNKS, ProfileV48::NUM_CHUNKS);
    }
}
