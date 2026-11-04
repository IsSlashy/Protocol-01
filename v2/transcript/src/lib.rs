//! `p01-transcript-v2`: the Fiat-Shamir transcript of Protocol 01 v2 and the
//! salted statement digest. The byte-level specification is `SPEC.md`; an
//! independent Python implementation (`reference/transcript_ref.py`) pins it.
//!
//! - Every challenge is drawn in the extension field [`Ext`] = F_p^4
//!   (`p01-ext4`, lane ext4 2026-11-03; F_p^3 before) by rejection sampling,
//!   never `u64 % p` (audit F52); every batch coefficient is its own random
//!   element, none fixed at 1 (audit F02).
//! - Query positions are drawn without modulo bias; grinding is 20 bits
//!   ([`GRINDING_BITS_V2`]).
//! - The statement digest binds the public inputs, the deployment and the
//!   submitter (audit F05 / F55 / F70), and refuses non-canonical inputs (F28).
//! - [`StarkTranscript`] enforces the order of protocol steps and every length.
//! - `#![no_std]`, no heap, no floating point, no randomness. SHA-256 comes
//!   through the [`Sha256`] trait (`hashv`, the shape of the SBF syscall).
#![no_std]
#![forbid(unsafe_code)]

mod hash;
pub mod sampler;
mod stark;
mod statement;
mod transcript;

pub use hash::Sha256;
#[cfg(feature = "sha2")]
pub use hash::Sha2Backend;
pub use stark::{Params, StarkTranscript};
pub use statement::{statement_digest, Statement, STATEMENT_DS};
pub use transcript::{leading_zero_bits, Transcript, FS_DS};

/// The extension field every challenge lives in: F_p^4 = F_p[x]/(x^4 - 7).
/// The one alias the v2 crates use, so the field is named in one place.
pub type Ext = p01_ext4::Ext4;
/// Encoded size of one [`Ext`] element (four canonical u64le limbs).
pub const EXT_BYTES: usize = p01_ext4::EXT4_BYTES;
/// Degree of [`Ext`] over F_p.
pub const EXT_DEGREE: usize = 4;
const _: () = assert!(EXT_BYTES == 8 * EXT_DEGREE);

/// Grinding bits: 20 (lane ext4, 2026-11-03, FRONTIER.md section 4: with
/// e = 4, blowup 32 and q = 61 the quantum line reaches the SHA-256 ceiling
/// 256/3; 16 before, founder decision D1 of 2026-09-23).
pub const GRINDING_BITS_V2: u8 = 20;

/// Protocol steps. The discriminant is the domain-separation byte (SPEC §5).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Step {
    TraceCommit = 0x10,
    CompositionCoeffs = 0x11,
    QuotientCommit = 0x12,
    OodPoint = 0x13,
    OodEvals = 0x14,
    DeepCoeffs = 0x15,
    FriLayerCommit = 0x16,
    FriFold = 0x17,
    FriFinalPoly = 0x18,
    Grinding = 0x19,
    QueryPositions = 0x1A,
}

impl Step {
    #[inline]
    pub const fn id(self) -> u8 {
        self as u8
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    /// A step was attempted out of order. `expected` is the only step allowed
    /// next (`None` once the transcript is complete).
    OutOfOrder { expected: Option<Step>, got: Step },
    WrongLength { step: Step, expected: usize, got: usize },
    /// Element `index` of the absorbed field data has a limb >= p.
    NonCanonical { step: Step, index: usize },
    PowRejected,
    InvalidParams,
    NonCanonicalPublicInput { index: usize },
    /// Public inputs must be a whole number of 8-byte elements, at most 2^32 - 1 of them.
    PublicInputsLength { got: usize },
}
