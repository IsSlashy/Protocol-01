//! Prover skeleton (feature `prover`). Signatures, the step list of SPEC.md
//! §6, and the three pieces of the hiding construction written for real:
//! the draws of the prover's own randomness and the randomized quotient
//! split. The rest is a TODO for WP4's implementation round; the AIR side
//! (`AirProver`) is WP5.
//!
//! Reused from v1 (`stark/src/compact.rs`): the coset NTT LDE of WP0d, pair
//! leaves (Route C), quotient chunks committed in one pair tree (B2), the
//! DEEP function built from the COMMITTED values (B1), the boundary fold into
//! Q (C2), grinding after the final polynomial (H9). Changed: every challenge
//! and everything after the trace commitment is F_p^3, no next-row openings,
//! Merkle caps, one sibling per FRI layer, a fixed length, and the hiding
//! construction of SPEC §12 (row masks, randomized split, FRI mask R, salted
//! leaves) in place of v1's lift and randomizer columns.

use alloc::vec::Vec;

use crate::air::AirV2;
use crate::params::{
    COMPOSITION_DEGREE_BOUND, CONSTRAINED_COLUMNS, MASK_COLUMNS, NUM_COMPOSITION_COEFFS, PI_FELTS,
    QUOTIENT_RANDOMIZER_LEN, QUOTIENT_SEGMENTS, QUOTIENT_STRIDE, TRACE_LEN,
};
use crate::statement::PublicInputs;
use crate::Error;
use p01_ext3::{Ext3, Felt};
use p01_transcript_v2::Sha256;

/// The prover's randomness: the platform CSPRNG (WP9: `getrandom`, or
/// `crypto.getRandomValues` in the browser). Carries v1's rule
/// (`BlindingMask`, audit A8): outside tests, no API takes mask values,
/// randomizers or salts from a caller.
pub trait Csprng {
    /// Independent, uniform elements of F_p, by rejection sampling (never
    /// `u64 % p`).
    fn fill_felts(&mut self, out: &mut [Felt]);
    /// Independent, uniform bytes.
    fn fill_bytes(&mut self, out: &mut [u8]);
}

/// The CONSTRAINED_COLUMNS columns of TRACE_LEN rows. Each column's mask rows
/// (at least `zk::MASK_ROWS_MIN` = 150, never read by a constraint) are
/// filled from the prover's `Csprng` by WP5's builder. The three mask columns
/// of R are not part of it: the prover draws them itself (`draw_mask_columns`).
pub struct Trace {
    pub columns: Vec<Vec<Felt>>,
}

impl Trace {
    pub fn is_well_formed(&self) -> bool {
        self.columns.len() == CONSTRAINED_COLUMNS && self.columns.iter().all(|c| c.len() == TRACE_LEN)
    }
}

/// The AIR's prover half.
pub trait AirProver: AirV2 {
    /// The composition polynomial q = sum_i alpha_i C_i / Z_i + boundary
    /// terms, in coefficient form over F_p^3, of degree
    /// < COMPOSITION_DEGREE_BOUND (7,681). Input: the constrained columns in
    /// coefficient form (degree < n each).
    fn quotient_coeffs(
        trace_coeffs: &[Vec<Felt>],
        alphas: &[Ext3; NUM_COMPOSITION_COEFFS],
        pi: &[Felt; PI_FELTS],
    ) -> Vec<Ext3>;
}

/// One chunk randomizer t_i: h_p = 73 coefficients in F_p^3 (HK24 eq. (9)).
pub type ChunkRandomizer = [Ext3; QUOTIENT_RANDOMIZER_LEN];

/// The FRI mask R: its MASK_COLUMNS coordinate columns, every one of the
/// TRACE_LEN rows drawn from the CSPRNG. R must be uniform on the whole FRI
/// degree bound (HK24 Lemma 2), so no row may be fixed.
pub fn draw_mask_columns<R: Csprng>(rng: &mut R) -> Vec<Vec<Felt>> {
    (0..MASK_COLUMNS)
        .map(|_| {
            let mut c = alloc::vec![Felt::ZERO; TRACE_LEN];
            rng.fill_felts(&mut c);
            c
        })
        .collect()
}

/// The k - 1 chunk randomizers t_1 .. t_(k-1), independent and uniform on
/// F_p^3[X] of degree < h_p.
pub fn draw_chunk_randomizers<R: Csprng>(rng: &mut R) -> [ChunkRandomizer; QUOTIENT_SEGMENTS - 1] {
    let mut out = [[Ext3::ZERO; QUOTIENT_RANDOMIZER_LEN]; QUOTIENT_SEGMENTS - 1];
    let mut buf = [Felt::ZERO; 3];
    for t in out.iter_mut() {
        for c in t.iter_mut() {
            rng.fill_felts(&mut buf);
            *c = Ext3::new(buf[0], buf[1], buf[2]);
        }
    }
    out
}

/// The per-proof seed of the leaf salts (`merkle::leaf_salt`). Never
/// published, never reused.
pub fn draw_salt_seed<R: Csprng>(rng: &mut R) -> [u8; 32] {
    let mut seed = [0u8; 32];
    rng.fill_bytes(&mut seed);
    seed
}

/// The randomized split of the composition polynomial (HK24 §4.1, eq. (8),
/// https://eprint.iacr.org/2024/1037, with the stride m = n - h_p = 951 in
/// place of the paper's chunk size).
///
/// `q` holds q's coefficients, ascending, at most COMPOSITION_DEGREE_BOUND of
/// them. Blocks q_0 .. q_(k-2) take m coefficients each, and the top block
/// q_(k-1) takes the rest (fewer than n). With t[i] standing for the paper's
/// t_(i+1), the chunks are
///
///   ĉ_0 = q_0 + X^m·t[0],
///   ĉ_i = q_i - t[i-1] + X^m·t[i]   (1 <= i <= k-2),
///   ĉ_(k-1) = q_(k-1) - t[k-2],
///
/// so sum_i X^(i·m) ĉ_i = q exactly (the t terms telescope), and every chunk
/// has fewer than n coefficients. Each returned chunk has TRACE_LEN
/// coefficients, ascending.
pub fn randomized_split(
    q: &[Ext3],
    t: &[ChunkRandomizer; QUOTIENT_SEGMENTS - 1],
) -> Result<Vec<Vec<Ext3>>, Error> {
    if q.len() > COMPOSITION_DEGREE_BOUND {
        return Err(Error::Air);
    }
    let m = QUOTIENT_STRIDE;
    let k = QUOTIENT_SEGMENTS;
    let mut chunks: Vec<Vec<Ext3>> = (0..k).map(|_| alloc::vec![Ext3::ZERO; TRACE_LEN]).collect();
    for (e, c) in q.iter().enumerate() {
        let i = (e / m).min(k - 1);
        chunks[i][e - i * m] += *c;
    }
    for (i, ti) in t.iter().enumerate() {
        for (e, c) in ti.iter().enumerate() {
            chunks[i][m + e] += *c;
            chunks[i + 1][e] -= *c;
        }
    }
    Ok(chunks)
}

pub struct ProverInput<'a> {
    pub trace: &'a Trace,
    pub public_inputs: &'a PublicInputs,
    /// The consuming program id.
    pub deployment: &'a [u8; 32],
    /// The key that will sign the consuming transaction.
    pub submitter: &'a [u8; 32],
    /// The statement salt: 32 bytes from the CSPRNG, one per proof, published
    /// in the header (it is not a leaf salt).
    pub salt: [u8; 32],
}

/// Build a proof of exactly `layout::PROOF_BYTES` bytes.
///
/// Steps (SPEC.md §6):
///  1. digest = statement::digest(pi, deployment, submitter, salt).
///  2. Randomness from `rng`: R's 3 mask columns (`draw_mask_columns`), the 7
///     chunk randomizers (`draw_chunk_randomizers`), the leaf-salt seed
///     (`draw_salt_seed`). The constrained columns' mask rows are already in
///     the trace (WP5's builder, same `rng`).
///  3. The 34 trace-tree columns (31 constrained + 3 mask) to coefficients
///     (inverse NTT on H), then LDE on D0 = 7·<omega> (coset NTT, 2^15 points).
///  4. Trace tree: leaf j = H(0x00 ‖ 0 ‖ salt(0, j) ‖ row(j) ‖ row(j + 2^14));
///     cap -> commit_trace. R is committed here, before every challenge.
///  5. alphas <- draw_composition_coeffs (64).
///  6. q <- A::quotient_coeffs (degree < 7,681; refuse otherwise), then
///     `randomized_split` into 8 chunks of degree < n; LDE each chunk on D0
///     (3 base NTTs per chunk).
///  7. Quotient tree: leaf j = H(0x00 ‖ 1 ‖ salt(1, j) ‖ ĉ_0..7(x_j) ‖ ĉ_0..7(-x_j));
///     cap -> commit_quotient.
///  8. z <- draw_ood_point; T_c(z), T_c(z·g) for the 31 constrained columns
///     (not R), ĉ_j(z); absorb (70).
///  9. deep <- draw_deep_coeffs (71 under Q12 option A: gamma, gamma', delta, beta_0).
/// 10. D̂ = D + R on D0 (batch inversion of x - z and x - z·g over the domain).
/// 11. Fold with beta_0 -> layer 1; for i in 1..=4: tree of layer i (leaf =
///     H(0x00 ‖ 1+i ‖ f_i(j) ‖ f_i(j + half)), unsalted), cap -> commit_fri_layer,
///     beta_i <- draw_fri_fold, fold -> layer i+1.
/// 12. Layer 5 (1,024 points) -> coefficients (coset inverse NTT); assert the
///     coefficients from index 32 up are zero (the prover-side twin of the
///     degree bound, as v1's B1 assert); absorb the 32 coefficients.
/// 13. nonce <- grind (16 bits); positions <- draw_query_positions (36).
/// 14. Serialise header then queries in draw order (layout.rs offsets), each
///     layer-0 leaf with its salt.
/// 15. Drop the salt seed, the mask draws and the randomizers.
pub fn prove<A: AirProver, H: Sha256, R: Csprng>(input: &ProverInput<'_>, _rng: &mut R) -> Result<Vec<u8>, Error> {
    if !input.trace.is_well_formed() {
        return Err(Error::Air);
    }
    // The statement names the circuit; the AIR must be that circuit's.
    if input.public_inputs.circuit_id() != A::CIRCUIT_ID {
        return Err(Error::PublicInputs);
    }
    let _digest = crate::statement::digest::<H>(
        input.public_inputs,
        input.deployment,
        input.submitter,
        &input.salt,
    )?;
    // TODO(WP4 implementation round): steps 2-15. Gate: an honest proof
    // verifies in all 4 fragments and in phase 2; flipping any byte of the
    // proof makes exactly the owning fragment (or phase 2 for the header
    // fields it reads) refuse; two proofs of C6v2 and C7v2 have equal length.
    todo!("compact_v2 prover: SPEC.md §6 steps 2-15")
}
