//! `p01-ext4`: the quartic extension F_p^4 = F_p[x]/(x^4 - 7) of the Goldilocks
//! field F_p (p = 2^64 - 2^32 + 1), for the Protocol 01 v2 proof at the SHA-256
//! ceiling (128 bits classical, 85.33 bits quantum; lane ext4, 2026-11-03).
//!
//! - `#![no_std]`, no heap, no floating point, no randomness. The only
//!   dependency is `p01-ext3`, which holds the base field `Felt` and has no
//!   dependency itself.
//! - Every value is canonical by construction; decoders refuse any encoding
//!   of a limb >= p (audit F28).
//! - x^4 - 7 is irreducible over F_p: 7 is a quadratic non-residue mod p and
//!   p = 1 (mod 4) (Lidl and Niederreiter, Finite Fields, Theorem 3.75), and
//!   independently by Rabin's test and the Frobenius orbit of x, both computed
//!   in [`irreducible`], where the argument is written out.
//! - Not constant-time (branches on values); fine for public verifier data.
#![no_std]
#![forbid(unsafe_code)]

mod ext4;
pub mod irreducible;

pub use ext4::{Ext4, EXT4_BYTES, FROBENIUS_GAMMA, FROBENIUS_X_P, W};
pub use p01_ext3::{DecodeError, Felt, FELT_BYTES, MODULUS};
