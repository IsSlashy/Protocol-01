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
//! Status: skeleton. Types, layout constants and the verifier arithmetic are
//! written; the prover is signatures, the randomness draws, the randomized
//! split and TODOs. Nothing here has been compiled yet (the WP4 lanes ran
//! while a benchmark needed an idle CPU); the gate in `SPEC.md` §17 builds and
//! tests it.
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
pub mod params;
pub mod proof;
#[cfg(feature = "prover")]
pub mod prover;
pub mod statement;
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
    /// A field element at this byte offset of the proof is >= p.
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
    /// sum_j z^(j·n) Q_j(z) differs from the AIR's value at z.
    Phase2Mismatch,
    /// The AIR refused its inputs (WP5 defines the cases).
    Air,
}

impl From<p01_transcript_v2::Error> for Error {
    fn from(e: p01_transcript_v2::Error) -> Self {
        Error::Transcript(e)
    }
}
