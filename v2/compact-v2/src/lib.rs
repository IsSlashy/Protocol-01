//! `p01-compact-v2`: the compact STARK proof of Protocol 01 v2 (WP4, WP4b).
//!
//! The byte-level specification is `SPEC.md` in this crate. In short:
//!
//! - One crate, three proof shapes (`shape::Shape`, `params.rs`): profile R
//!   (C6v2 / C7v2, WP4, byte for byte the committed format), profile V48
//!   (the value join-split of SPEC-DELTA-V2-VALUE §1.2, WP4b) and profile
//!   V36 (V48 with 36 queries, the tested fallback of founder decision D-V19,
//!   WP4b). A shape fixes every length, every count and the transcript
//!   schedule.
//! - DEEP-ALI over one batched, arity-2 FRI. Every challenge lives in
//!   F_p^3 (`p01-ext3`) and comes from `p01-transcript-v2`, in the order its
//!   `StarkTranscript` enforces.
//! - SHA-256 Merkle trees over pair leaves (`x`, `-x` in one leaf), cut at a
//!   cap of height 5. Poseidon2 (`p01-poseidon2`) is the note-tree hash that the
//!   public inputs carry; the proof's own trees use the SBF syscall.
//! - Hiding by construction (SPEC.md §12): Haböck and Al Kindi's canonical-split
//!   variant (IACR ePrint 2024/1037, §4.1, Theorem 7): at least 4q + 6 mask
//!   rows per constrained column, a randomized quotient split, a FRI mask
//!   polynomial R opened only at the FRI query points, no next-row openings,
//!   and 32-byte salts in the trace and quotient leaves. A simulator without
//!   the witness reproduces the whole IOP view with the identical distribution
//!   (on paper; WP7 tests it), and the compiled proof adds a stated
//!   random-oracle residual.
//! - A FIXED proof size per shape: 98,496 bytes for profile R, 173,664 bytes
//!   for profile V48 and 133,344 bytes for profile V36, both at w_c = 61.
//! - The queries are grouped into verification fragments (R: 4 of 9; V48: 8
//!   of 6; V36: 6 of 6). Each fragment replays the whole transcript from the header and
//!   checks its own queries, so the fragments share no state and can run in
//!   any order.
//! - Phase 2 (the AIR identity at the out-of-domain point) runs once, in the
//!   transaction that consumes the proof.
//! - The envelope (`envelope.rs`, `lease.rs`): the per-flow buffer of WP4, and
//!   the leased protocol-owned buffers of founder decision D-V10.
//!
//! Status: implemented (WP4, WP4b), not deployed. The verifier core (`verify`,
//! `deep`, `fri`, `merkle`, `proof`) is `no_std` and never allocates; the
//! prover (feature `prover`) needs `alloc`; the test AIR (feature `test-air`)
//! exists for tests only. DEEP is option B of question Q12. `SPEC.md` §17 and
//! §20 list what was built and run; §19 is profiles V48 and V36.
#![no_std]
#![forbid(unsafe_code)]

#[cfg(feature = "alloc")]
extern crate alloc;

pub mod air;
pub mod deep;
pub mod domain;
pub mod envelope;
pub mod fri;
pub mod layout;
pub mod lease;
pub mod merkle;
#[cfg(feature = "alloc")]
pub mod ntt;
pub mod params;
pub mod proof;
#[cfg(feature = "prover")]
pub mod prover;
pub mod shape;
pub mod statement;
#[cfg(feature = "test-air")]
pub mod test_air;
pub mod verify;
pub mod zk;

pub use p01_ext3::{Ext3, Felt};
pub use p01_transcript_v2::Sha256;
pub use params::{ProfileR, ProfileV36, ProfileV48};
pub use shape::Shape;

/// Why a proof, a fragment or a phase-2 check was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    /// The proof is not exactly `S::PROOF_BYTES` long.
    WrongLength { expected: usize, got: usize },
    BadMagic,
    BadVersion { got: u16 },
    /// The header's shape field is not the verifier's shape.
    BadShape { got: u16 },
    /// A field element of the proof has a limb >= p. `offset` is the byte
    /// offset of the felt, or of the 24-byte value for an F_p^3 element
    /// (SPEC.md §7; `tests/decoders.rs`). Decoders refuse, never reduce
    /// (audit F28).
    NonCanonical { offset: usize },
    /// The transcript refused a step (order, length, canonicity, proof of work).
    Transcript(p01_transcript_v2::Error),
    /// A Merkle opening does not reach its cap. `tree` is a [`merkle::tree_id`].
    Merkle { tree: u8, query: u8 },
    /// The folded value does not match the final polynomial.
    Terminal { query: u8 },
    /// x - z or x - z·g is zero. Impossible for z outside F_p; kept as an error
    /// instead of a panic.
    DeepDenominatorZero,
    /// Fragment index out of range.
    BadFragment { got: usize },
    /// Public inputs of the wrong count, non-canonical, or non-zero padding.
    PublicInputs,
    /// sum_{i<k} z^(i·m) ĉ_i(z) (`verify::recombine_quotient`, the stride of
    /// the randomized split, SPEC §9) differs from the AIR's value at z.
    Phase2Mismatch,
    /// The AIR refused its inputs (WP5 defines the cases). On the prover side:
    /// the witness does not satisfy the AIR, so the composition polynomial
    /// exceeds `S::COMPOSITION_DEGREE_BOUND`.
    Air,
    /// Phase 2: a receipt is missing, out of place, or carries another
    /// transcript state than the replay under the recomputed digest.
    Receipts,
    /// Prover: an internal check failed (the layer-5 polynomial has a
    /// coefficient at index FINAL_POLY_LEN or above, or the chunk randomizers
    /// have the wrong shape). Never expected on a valid witness.
    ProverInvariant,
}

impl From<p01_transcript_v2::Error> for Error {
    fn from(e: p01_transcript_v2::Error) -> Self {
        Error::Transcript(e)
    }
}
