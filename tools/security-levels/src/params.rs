//! The STARK parameters every figure is computed from.
//!
//! v1 is read from the deployed verifier's source (`compact_proof.rs`, compiled
//! into this crate). v2 is defined HERE, in the format `v2/compact-v2`
//! implements: profile V61 (F_p^4, lane ext4, 2026-11-04), held by
//! `tests/v2_format.rs` to that crate's compile-time pins. Profiles R, V48 and
//! V36 are the F_p^3 formats it implemented before (WP4, WP4b); the same test
//! holds them to the pins of that crate as of commit 5d2ef286, frozen in
//! `tests/data/compact-v2-params-5d2ef286.rs`. Documents take the v2 numbers
//! from this module (through `docs/SECURITY-LEVELS.md`) rather than restate them.

use crate::compact_proof::{self, CircuitConfig};

/// How the verifier turns a transcript hash into a field challenge.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Sampler {
    /// Every challenge uniform over the challenge field. The v2 design draws
    /// them by rejection sampling, which gives exactly this. It is also the
    /// model behind the v1 figures pinned in `b1_deep_binding.rs`.
    Uniform,
    /// v1 as shipped (`verify.rs`): `u64::from_le_bytes(sha256(..)[0..8]) % p`,
    /// with 0 mapped to 1 for the RLC, DEEP and FRI-fold challenges. Because
    /// `2^64 = p + 2^32 - 1`, the residues `0..2^32-1` have two preimages each,
    /// so a challenge value can carry up to `2 / 2^64`, and the value 1 carries
    /// `4 / 2^64` (preimages 0, 1, p and p + 1).
    U64ModP,
}

impl Sampler {
    pub fn slug(self) -> &'static str {
        match self {
            Sampler::Uniform => "uniform",
            Sampler::U64ModP => "u64-mod-p",
        }
    }
}

/// Deployed, or a candidate still behind the decision gate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Generation {
    V1Deployed,
    V2Candidate,
}

/// One STARK instance, with everything the calculator reads.
#[derive(Clone, Debug, PartialEq)]
pub struct StarkParams {
    /// "C7", or "R" for a v2 profile.
    pub label: String,
    /// "spend", or the v2 shape it describes.
    pub name: String,
    pub generation: Generation,
    /// Degree of the field the Fiat-Shamir challenges are drawn from, over
    /// Goldilocks. 1 = the base field.
    pub ext_degree: u32,
    /// n, the trace length (= |H|).
    pub trace_length: usize,
    /// w, the number of committed trace columns.
    pub trace_width: usize,
    /// The columns that enter the DEEP batch with a quotient of their own:
    /// every column in v1; the constrained columns in v2 (the 3 columns of the
    /// FRI mask R enter as ONE function, counted in `mask_polys`).
    pub deep_columns: usize,
    /// Functions added to the FRI layer-0 batch with coefficient 1, an affine
    /// offset: none in v1; in v2 the FRI mask polynomial R (HK24 eq. (2)).
    pub mask_polys: usize,
    /// k, the number of quotient segments. It bounds the AIR degree the DEEP
    /// step has to cover: `deg(Z_H * sum_j X^{jn} Q_j) <= (k + 1) n`.
    pub quotient_segments: usize,
    /// |D0|, the size of the low-degree-extension domain.
    pub lde_size: usize,
    pub fri_final_poly_size: usize,
    /// Number of final-polynomial coefficients allowed to be non-zero. The FRI
    /// code rate is `fri_final_poly_degree_bound / fri_final_poly_size`.
    pub fri_final_poly_degree_bound: usize,
    pub fri_folding_arity: usize,
    pub num_queries: usize,
    pub grinding_bits: u32,
    /// Upper bound on the AIR constraints combined with random powers
    /// (transition plus boundary). ASSUMED, not read: see `CONSTRAINT_BOUND`.
    pub constraint_bound: usize,
    /// Output size of the Merkle and transcript hash (SHA-256 in v1 and v2).
    pub merkle_hash_bits: u32,
    /// Width of the in-circuit Poseidon digest that names a leaf or a node,
    /// in Goldilocks elements.
    pub digest_felts: u32,
    pub sampler: Sampler,
}

impl StarkParams {
    /// The FRI code rate rho, as the verifier enforces it.
    pub fn rho(&self) -> f64 {
        self.fri_final_poly_degree_bound as f64 / self.fri_final_poly_size as f64
    }

    /// rho+ = (n + 2) / |D0|: the rate the DEEP quotients' numerators live at
    /// (Haböck 2022/1216, eq. (20)).
    pub fn rho_plus(&self) -> f64 {
        (self.trace_length + 2) as f64 / self.lde_size as f64
    }

    pub fn blowup(&self) -> usize {
        self.lde_size / self.trace_length
    }

    /// Number of FRI folding rounds, r.
    pub fn folds(&self) -> u32 {
        let ratio = self.lde_size / self.fri_final_poly_size;
        let arity_log = self.fri_folding_arity.trailing_zeros();
        ratio.trailing_zeros() / arity_log
    }

    /// L, the number of functions batched into the FRI layer-0 function: every
    /// DEEP column (a two-point quotient at z and gz), every quotient segment,
    /// and the mask polynomials (coefficient 1). v1: w + k. v2: w_c + k + 1.
    pub fn batched_functions(&self) -> usize {
        self.deep_columns + self.quotient_segments + self.mask_polys
    }

    /// log2 of the challenge field size, e * log2(p).
    pub fn log2_field(&self) -> f64 {
        self.ext_degree as f64 * log2_p()
    }
}

/// log2 of the Goldilocks prime, from the verifier's own `MODULUS`.
pub fn log2_p() -> f64 {
    (crate::goldilocks::MODULUS as f64).log2()
}

/// ASSUMED upper bound on the constraints an AIR combines with random powers.
///
/// Not read from the AIRs: the transition counts live in `stark/src/air/*`
/// (`TRANSFER_NUM_CONSTRAINTS = 29` is the largest) and most boundary counts
/// only in `verify.rs`. The term it feeds is `L+ * C / |F|`, which sits tens of
/// bits away from every binding term; `tests/v1_reproduction.rs` checks that
/// raising it to 1024 moves no figure by 0.01.
pub const CONSTRAINT_BOUND: usize = 64;

/// Nominal output size of SHA-256, the Merkle and transcript hash of v1 and v2.
pub const SHA256_BITS: u32 = 256;

/// Width of the per-note blinding the web client puts in a v1 commitment
/// (`apps/web/lib/privacy/pool/noteBlinding.ts`: `MASK_63 = (1n << 63n) - 1n`,
/// kept under 2^63 so the reduction mod p is injective). On a circuit-7
/// withdrawal, which publishes the nullifier and no commitment, it is the only
/// secret between that nullifier and the deposit's commitment (finding F66).
/// `tests/blinding_line.rs` re-reads the mask from the TypeScript source.
pub const NOTE_BLINDING_BITS: u32 = 63;

/// Display name of a v1 circuit id. No parameter depends on it; the prose
/// check reads it as the circuit's name (`prose::circuits_in`).
pub fn v1_name(id: u8) -> String {
    match id {
        0 => "subscriber_ownership",
        1 => "pool_commitment",
        2 => "balance_proof",
        3 => "merkle_path",
        4 => "confidential_balance",
        5 => "transfer",
        6 => "merkle_update",
        7 => "spend",
        _ => "unnamed",
    }
    .to_string()
}

fn from_v1_config(id: u8, c: &CircuitConfig) -> StarkParams {
    StarkParams {
        label: format!("C{id}"),
        name: v1_name(id),
        generation: Generation::V1Deployed,
        // Every v1 challenge is one base-field element (`verify.rs`:
        // `derive_ood_point_generic`, `derive_deep_coeff`, `derive_fri_alpha`,
        // `derive_rlc_alpha_with_tag`). `tests/v1_reproduction.rs` holds this.
        ext_degree: 1,
        trace_length: c.trace_length,
        trace_width: c.trace_width,
        deep_columns: c.trace_width,
        mask_polys: 0,
        quotient_segments: c.quotient_segments,
        lde_size: c.lde_size,
        fri_final_poly_size: c.fri_final_poly_size,
        fri_final_poly_degree_bound: c.fri_final_poly_degree_bound,
        // `verify.rs` folds by two: one alpha per layer, pair leaves.
        fri_folding_arity: 2,
        num_queries: c.num_queries,
        grinding_bits: compact_proof::GRINDING_BITS,
        constraint_bound: CONSTRAINT_BOUND,
        merkle_hash_bits: SHA256_BITS,
        // One felt: lane 0 of a t=3, capacity-1 Poseidon sponge (F2).
        digest_felts: 1,
        sampler: Sampler::U64ModP,
    }
}

/// Every circuit the deployed verifier accepts, read from `compact_proof.rs`
/// through `get_circuit_config`. A circuit added there appears here.
pub fn v1_circuits() -> Vec<StarkParams> {
    (0u8..=u8::MAX)
        .filter_map(|id| compact_proof::get_circuit_config(id).map(|c| from_v1_config(id, c)))
        .collect()
}

/// A v2 profile: the challenge field, the blowup, the queries and the
/// grinding. Profile R is the one decided at the D1 gate (2026-09-23); Q and
/// R-128 stay for comparison (R-128 is the fallback if the real AIRs drop R
/// below 100 bits in the Johnson regime).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct V2Profile {
    pub label: &'static str,
    /// Extension degree of the challenge field over Goldilocks.
    pub ext_degree: u32,
    pub blowup: usize,
    pub num_queries: usize,
    pub grinding_bits: u32,
}

/// Profile Q: quadratic extension, blowup 16.
pub const PROFILE_Q: V2Profile =
    V2Profile { label: "Q", ext_degree: 2, blowup: 16, num_queries: 36, grinding_bits: 16 };
/// Profile R, decided at the D1 gate: cubic extension, blowup 32.
pub const PROFILE_R: V2Profile =
    V2Profile { label: "R", ext_degree: 3, blowup: 32, num_queries: 36, grinding_bits: 16 };
/// Profile R-128: profile R with 47 queries.
pub const PROFILE_R128: V2Profile =
    V2Profile { label: "R-128", ext_degree: 3, blowup: 32, num_queries: 47, grinding_bits: 16 };

pub const V2_PROFILES: [V2Profile; 3] = [PROFILE_Q, PROFILE_R, PROFILE_R128];

// ── the shared C6v2 / C7v2 shape, as `v2/compact-v2` implemented it (WP4) ────
//
// `tests/v2_format.rs` holds profile R to the compile-time pins of
// `v2/compact-v2/src/params.rs` as of commit 5d2ef286 (frozen in
// `tests/data/`): lane ext4 (2026-11-04) moved that crate to profile V61.

/// The AIR's committed base-field columns (DESIGN-V2's 31). Each carries at
/// least 150 mask rows (compact-v2 SPEC §12). [E] until the AIRs exist (WP5).
pub const V2_CONSTRAINED_COLUMNS: usize = 31;
/// The 3 base-field coordinates of the FRI mask polynomial R in F_p^3[X]: in
/// the trace tree, opened only at the FRI query points, no DEEP quotient.
pub const V2_MASK_COLUMNS: usize = 3;
/// w, the committed trace-tree columns: 31 + 3 = 34.
pub const V2_TRACE_WIDTH: usize = V2_CONSTRAINED_COLUMNS + V2_MASK_COLUMNS;
/// n for C6v2 / C7v2, with the full depth-22 path in the circuit.
pub const V2_TRACE_LENGTH: usize = 1024;
/// [E] ASSUMED until the v2 AIRs exist: 8 chunks, so the composition degree
/// must stay below 7,681 (compact-v2 SPEC §6.2, Q15).
pub const V2_QUOTIENT_SEGMENTS: usize = 8;
/// FRI folds of arity 2 down to the final domain |D0| / 2^5.
pub const V2_FRI_FOLDS: u32 = 5;
/// Coefficients of the final polynomial: n / 2^5 = 32. The FRI rate is then
/// 32 / (|D0| / 32) = 1 / blowup.
pub const V2_FRI_FINAL_POLY_DEGREE_BOUND: usize = V2_TRACE_LENGTH >> V2_FRI_FOLDS;
/// The functions added to the batch with coefficient 1: R.
pub const V2_MASK_POLYS: usize = 1;
/// The 36 queries of profile R are verified in 4 fragments of 9 (compact-v2
/// SPEC §8). Every query is checked by exactly one fragment and phase 2 takes
/// only receipts carrying the transcript state it replays, so the grouping
/// moves no term.
pub const V2_FRAGMENTS: usize = 4;
/// Poseidon2 digest of the v2 design: 4 Goldilocks elements.
pub const V2_DIGEST_FELTS: u32 = 4;

impl V2Profile {
    /// The profile in the compact-v2 format: L = 31 + 8 + 1 = 40 (option B of
    /// Q12: one two-point quotient per constrained column), 5 folds, a final
    /// polynomial of 32 coefficients on |D0| / 32 points.
    pub fn params(&self) -> StarkParams {
        let lde_size = V2_TRACE_LENGTH * self.blowup;
        StarkParams {
            label: self.label.to_string(),
            name: "C6v2 / C7v2 shape".to_string(),
            generation: Generation::V2Candidate,
            ext_degree: self.ext_degree,
            trace_length: V2_TRACE_LENGTH,
            trace_width: V2_TRACE_WIDTH,
            deep_columns: V2_CONSTRAINED_COLUMNS,
            mask_polys: V2_MASK_POLYS,
            quotient_segments: V2_QUOTIENT_SEGMENTS,
            lde_size,
            fri_final_poly_size: lde_size >> V2_FRI_FOLDS,
            fri_final_poly_degree_bound: V2_FRI_FINAL_POLY_DEGREE_BOUND,
            fri_folding_arity: 2,
            num_queries: self.num_queries,
            grinding_bits: self.grinding_bits,
            constraint_bound: CONSTRAINT_BOUND,
            merkle_hash_bits: SHA256_BITS,
            digest_felts: V2_DIGEST_FELTS,
            // v2 draws every challenge by rejection sampling.
            sampler: Sampler::Uniform,
        }
    }

    /// The profile as DESIGN-V2 §1 modelled it at the D1 gate: 36 columns (31
    /// constrained, 2 lift, 3 randomizer), L = w + k = 44, and a final
    /// polynomial of 32 values with degree bound 32 / blowup (10 folds for R).
    /// The D1 decision was taken on these figures; the tests that pinned them
    /// keep running on this model. It is not the format WP4 implements.
    pub fn d1_gate_params(&self) -> StarkParams {
        const GATE_WIDTH: usize = 36;
        const GATE_FINAL_POLY_SIZE: usize = 32;
        StarkParams {
            trace_width: GATE_WIDTH,
            deep_columns: GATE_WIDTH,
            mask_polys: 0,
            lde_size: V2_TRACE_LENGTH * self.blowup,
            fri_final_poly_size: GATE_FINAL_POLY_SIZE,
            fri_final_poly_degree_bound: GATE_FINAL_POLY_SIZE / self.blowup,
            ..self.params()
        }
    }
}

pub fn v2_profiles() -> Vec<StarkParams> {
    V2_PROFILES.iter().map(|p| p.params()).collect()
}

/// Q, R and R-128 as the D1 decision modelled them (`V2Profile::d1_gate_params`).
pub fn d1_gate_profiles() -> Vec<StarkParams> {
    V2_PROFILES.iter().map(|p| p.d1_gate_params()).collect()
}

// ── profile V48: the value join-split shape over F_p^3, as `v2/compact-v2` implemented it (WP4b) ──
//
// SPEC-DELTA-V2-VALUE §1.2, founder decision D-V2 (2026-09-26). Retired by lane
// ext4 (2026-11-04), which replaced it by profile V61 below. `tests/v2_format.rs`
// holds it to `ProfileV48` in the frozen copy of `v2/compact-v2/src/params.rs`
// (commit 5d2ef286) and recomputes its query count with the rule below. It is
// kept out of `v2_profiles()` and `v2_value_profiles()`; profile V61 is built
// from it.

/// [E] until the VJS AIR exists (WP5): w_c of profile V48 (SPEC-DELTA-V2-VALUE
/// §1.2: 61; 60 if the output zero flag sits in the kind column).
pub const V2_VJS_CONSTRAINED_COLUMNS: usize = 61;
/// n for the VJS: its 87 permutation slots of 32 rows need n = 4,096.
pub const V2_VJS_TRACE_LENGTH: usize = 4096;
/// [E] C for the VJS: 256 composition coefficients (C = 64 and C = 256 give
/// the same figure, SPEC-DELTA-V2-VALUE §1.2).
pub const V2_VJS_CONSTRAINT_BOUND: usize = 256;
/// Founder decision D-V2: q is the smallest query count whose quantum line
/// (CMS19, `calc::quantum_bits`) under Johnson BCIKS20 reaches this.
pub const V2_VJS_QUANTUM_TARGET: f64 = 64.0;
/// The queries of profile V48 at w_c = 61: 48 by that rule (49 from w_c = 64).
pub const V2_VJS_QUERIES: usize = 48;
/// The 48 queries are verified in 8 fragments of 6 (SPEC-DELTA-V2-VALUE §2.2).
/// As for profile R, every query is checked by exactly one fragment, so the
/// grouping moves no term.
pub const V2_VJS_FRAGMENTS: usize = 8;

/// Profile V48 in the compact-v2 format: e = 3, blowup 32, 64 committed
/// columns (61 constrained, plus R's 3), L = 61 + 8 + 1 = 70, 5 folds to a
/// final polynomial of 128 coefficients on |D0| / 32 points, q = 48, g = 16,
/// C <= 256.
pub fn profile_v48() -> StarkParams {
    let lde_size = V2_VJS_TRACE_LENGTH * 32;
    StarkParams {
        label: "V48".to_string(),
        name: "VJS shape".to_string(),
        generation: Generation::V2Candidate,
        ext_degree: 3,
        trace_length: V2_VJS_TRACE_LENGTH,
        trace_width: V2_VJS_CONSTRAINED_COLUMNS + V2_MASK_COLUMNS,
        deep_columns: V2_VJS_CONSTRAINED_COLUMNS,
        mask_polys: V2_MASK_POLYS,
        quotient_segments: V2_QUOTIENT_SEGMENTS,
        lde_size,
        fri_final_poly_size: lde_size >> V2_FRI_FOLDS,
        fri_final_poly_degree_bound: V2_VJS_TRACE_LENGTH >> V2_FRI_FOLDS,
        fri_folding_arity: 2,
        num_queries: V2_VJS_QUERIES,
        grinding_bits: 16,
        constraint_bound: V2_VJS_CONSTRAINT_BOUND,
        merkle_hash_bits: SHA256_BITS,
        digest_felts: V2_DIGEST_FELTS,
        sampler: Sampler::Uniform,
    }
}

// ── profile V36: the fallback of the VJS shape (WP4b, founder decision D-V19) ──
//
// SPEC-DELTA-V2-VALUE §1.2 and §2.1 (2026-09-27): used only if the WP10
// latency gate fails with V48 and the free levers of SPEC-DELTA §8. The V48
// shape with q = 36. Retired with V48 by lane ext4 (2026-11-04).
// `tests/v2_format.rs` holds it to `ProfileV36` in the frozen copy of
// `v2/compact-v2/src/params.rs` (commit 5d2ef286).

/// The queries of profile V36 (founder decision D-V19): fixed at 36, not given
/// by the rule of D-V2.
pub const V2_VJS_FALLBACK_QUERIES: usize = 36;
/// The 36 queries are verified in 6 fragments of 6 (the WP6 task text of
/// SPEC-DELTA-V2-VALUE §13). Every query is checked by exactly one fragment.
pub const V2_VJS_FALLBACK_FRAGMENTS: usize = 6;

/// Profile V36 in the compact-v2 format: profile V48 with q = 36.
pub fn profile_v36() -> StarkParams {
    StarkParams {
        label: "V36".to_string(),
        name: "VJS fallback shape (D-V19)".to_string(),
        num_queries: V2_VJS_FALLBACK_QUERIES,
        ..profile_v48()
    }
}

/// The F_p^3 value-pool profiles of WP4b, retired by lane ext4: V48, and its
/// fallback V36.
pub fn v2_retired_value_profiles() -> Vec<StarkParams> {
    vec![profile_v48(), profile_v36()]
}

// ── profile V61: the VJS shape over F_p^4, at the SHA-256 ceiling (lane ext4) ──
//
// D:\Protocol-01-runs\frontier-2026-11-03\FRONTIER.md (2026-11-03): over F_p^3
// the field-size terms cap the quantum line near 66 bits whatever q is; F_p^4
// lifts them by 64 bits, so only the query term binds and the quantum line
// reaches the SHA-256 ceiling 256/3. `v2/compact-v2` implements this profile
// alone since lane ext4 (`ProfileV61`, 2026-11-04); `tests/v2_format.rs` holds
// it to that crate's pins and recomputes q with the rule below. `--terms`
// prints it. The published document carries it in its own section since the
// audit of 2026-12-04 (plan lot D, step D3, deliverable 3, handed over by the
// founder; `tests/v61_line.rs`).

/// The quantum target of profile V61: the SHA-256 ceiling 256/3 (the BHT
/// collision bound, at which `calc::quantum_bits` caps every quantum line).
pub const V2_V61_QUANTUM_TARGET: f64 = 256.0 / 3.0;
/// e = 4: F_p^4 = F_p[x]/(x^4 - 7) (`v2/ext4`).
pub const V2_V61_EXT_DEGREE: u32 = 4;
/// The 4 base-field coordinates of the FRI mask polynomial R in F_p^4[X].
pub const V2_V61_MASK_COLUMNS: usize = 4;
/// Grinding of profile V61 (FRONTIER.md §4): 20 bits.
pub const V2_V61_GRINDING_BITS: u32 = 20;
/// The queries of profile V61: the smallest q whose quantum Johnson BCIKS20
/// line reaches V2_V61_QUANTUM_TARGET at g = 20, e = 4 and the V48 shape
/// otherwise (`tests/v2_format.rs` recomputes it): 61.
pub const V2_V61_QUERIES: usize = 61;
/// The 61 queries are verified in 16 fragments of at most 4 (the count the
/// measured CU of `verify_fragment` allows under the margin 1,399,850 / 1.46,
/// v2/compact-v2/SPEC.md §8). Every query is checked by exactly one fragment,
/// so the grouping moves no term.
pub const V2_V61_FRAGMENTS: usize = 16;

/// Profile V61 in the compact-v2 format: profile V48 with e = 4, 65 committed
/// columns (61 constrained, plus R's 4), q = 61 and g = 20. L = 70, 5 folds to
/// a final polynomial of 128 coefficients on |D0| / 32 points, C <= 256.
pub fn profile_v61() -> StarkParams {
    StarkParams {
        label: "V61".to_string(),
        name: "VJS shape over F_p^4 (lane ext4)".to_string(),
        ext_degree: V2_V61_EXT_DEGREE,
        trace_width: V2_VJS_CONSTRAINED_COLUMNS + V2_V61_MASK_COLUMNS,
        num_queries: V2_V61_QUERIES,
        grinding_bits: V2_V61_GRINDING_BITS,
        ..profile_v48()
    }
}

/// The value-pool profile `v2/compact-v2` implements (lane ext4): V61.
pub fn v2_value_profiles() -> Vec<StarkParams> {
    vec![profile_v61()]
}
