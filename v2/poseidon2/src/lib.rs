//! Poseidon2 over Goldilocks, width 12 (protocol v2, WP2). See `SPEC.md`.
//!
//! * [`permutation`]: Poseidon2 t = 12, x^7, 8 full + 22 partial rounds, Horizen Labs constants.
//! * [`hash`]: 4-felt [`hash::Digest`], capacity-IV domain separation, fixed-mode constructions
//!   (nullifier, commitment) and a padded sponge (rate 8, capacity 4).
//! * [`tree`]: 2-to-1 compression for the depth-22 tree and `ZEROS_V2[0..=22]`.
//! * `emit` (feature `std`): constants as TypeScript / JSON / Rust text for other languages.
//!
//! The core is `#![no_std]`, has no dependency, no heap, no floating point, no randomness and
//! no `unsafe`, so the same code can run in the prover (std, wasm32) and in an SBF verifier.
#![no_std]
#![forbid(unsafe_code)]

pub mod constants;
pub mod field;
pub mod hash;
pub mod permutation;
pub mod tree;

#[cfg(feature = "std")]
extern crate std;
#[cfg(feature = "std")]
pub mod emit;
