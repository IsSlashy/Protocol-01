//! `p01-ext3`: the Goldilocks field F_p (p = 2^64 - 2^32 + 1) and its cubic
//! extension F_p^3 = F_p[x]/(x^3 - x - 1), for Protocol 01 v2 (profile R,
//! founder decision D1, 2026-09-23).
//!
//! - `#![no_std]`, no dependencies, no heap, no floating point, no randomness.
//! - Every value is canonical by construction; decoders refuse any encoding
//!   of a value >= p (audit F28).
//! - Multiplication is Karatsuba (6 base multiplies), per the WP0f SBF measurement.
//! - Irreducibility of x^3 - x - 1 is checked by computation in [`irreducible`];
//!   the argument is written there and in the crate README.
//! - Not constant-time (branches on values); fine for public verifier data.
#![no_std]
#![forbid(unsafe_code)]

mod ext3;
mod felt;
pub mod irreducible;

pub use ext3::{Ext3, EXT3_BYTES, FROBENIUS_X_2P, FROBENIUS_X_P};
pub use felt::{Felt, FELT_BYTES, MODULUS};

/// Why a byte string is not a canonical encoding.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DecodeError {
    /// Limb `limb` (0-based) holds a value >= p.
    NonCanonical { limb: u8 },
    /// The input does not have the fixed encoded length.
    WrongLength { expected: usize, got: usize },
}

impl core::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            DecodeError::NonCanonical { limb } => write!(f, "limb {limb} is not canonical (>= p)"),
            DecodeError::WrongLength { expected, got } => write!(f, "expected {expected} bytes, got {got}"),
        }
    }
}
