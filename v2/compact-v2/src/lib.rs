//! `p01-compact-v2`: the compact STARK proof of Protocol 01 v2, profile R (WP4).
//!
//! The byte-level specification is `SPEC.md` in this crate. In short:
//!
//! - DEEP-ALI over one batched, arity-2 FRI. Every challenge lives in
//!   F_p^3 (`p01-ext3`) and comes from `p01-transcript-v2`, in the order its
//!   `StarkTranscript` enforces.
//! - SHA-256 Merkle trees over pair leaves (`x`, `-x` in one leaf), cut at a
//!   cap of height 5. Poseidon2 (`p01-poseidon2`) is the note-tree hash that the
//!   public inputs carry; the proof's own trees use the SBF syscall.
//! - Hiding by construction (SPEC.md §12): Haböck and Al Kindi's canonical-split
//!   variant (IACR ePrint 2024/1037, §4.1, Theorem 7): at least 150 mask rows
//!   per constrained column, a randomized quotient split, a FRI mask
//!   polynomial R opened only at the FRI query points, no next-row openings,
//!   and 32-byte salts in the trace and quotient leaves. A simulator without
//!   the witness reproduces the whole IOP view with the identical distribution
//!   (on paper; WP7 tests it), and the compiled proof adds a stated
//!   random-oracle residual.
//! - A FIXED proof size: 98,496 bytes for every proof of the C6v2 / C7v2 shape.
//! - The 36 queries are grouped into 4 verification fragments of 9. Each
//!   fragment replays the whole transcript from the header and checks its own
//!   queries, so the fragments share no state and can run in any order.
//! - Phase 2 (the AIR identity at the out-of-domain point) runs once, in the
//!   transaction that consumes the proof.
//!
//! Status: implemented (WP4), not deployed. The verifier core (`verify`,
//! `deep`, `fri`, `merkle`, `proof`) is `no_std` and never allocates; the
//! prover (feature `prover`) needs `alloc`; the test AIR (feature `test-air`)
//! exists for tests only. DEEP is option B of question Q12 (40 coefficients).
//! `SPEC.md` §17 lists what was built and run.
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
pub mod merkle;
#[cfg(feature = "alloc")]
pub mod ntt;
pub mod params;
pub mod proof;
#[cfg(feature = "prover")]
pub mod prover;
pub mod statement;
#[cfg(feature = "test-air")]
pub mod test_air;
pub mod verify;
pub mod zk;

pub use p01_ext3::{Ext3, Felt};
pub use p01_transcript_v2::Sha256;

/// Why a proof, a fragment or a phase-2 check was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    /// The proof is not exactly [`layout::PROOF_BYTES`] long.
    WrongLength { expected: usize, got: usize },
    BadMagic,
    BadVersion { got: u16 },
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
    /// sum_{i<k} z^(i·951) ĉ_i(z) (`verify::recombine_quotient`, the stride of
    /// the randomized split, SPEC §9) differs from the AIR's value at z.
    Phase2Mismatch,
    /// The AIR refused its inputs (WP5 defines the cases). On the prover side:
    /// the witness does not satisfy the AIR, so the composition polynomial
    /// exceeds `params::COMPOSITION_DEGREE_BOUND`.
    Air,
    /// Phase 2: a receipt is missing, out of place, or carries another
    /// transcript state than the replay under the recomputed digest.
    Receipts,
    /// Prover: an internal degree check failed (the layer-5 polynomial has a
    /// coefficient at index 32 or above). Never expected on a valid witness.
    ProverInvariant,
}

impl From<p01_transcript_v2::Error> for Error {
    fn from(e: p01_transcript_v2::Error) -> Self {
        Error::Transcript(e)
    }
}
