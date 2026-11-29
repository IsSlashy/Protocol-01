//! `p01-vjs`: the value join-split AIR of Protocol 01 v2 (WP5).
//!
//! The relation R_VJS of SPEC-DELTA-V2-VALUE sections 3 to 5 (a 2-in, 2-out
//! join-split over hidden values: public inputs of 5.1, witness of 5.2,
//! constraints C1 to C12 with the 12-felt owner blind of founder decision
//! D-V21, the output minimum and abandon term of D-V5, and a nullifier that
//! absorbs the note's position, the tree index and the era), with the
//! monthly-envelope branch (okind 2) of SPEC-DELTA-SUBSCRIPTIONS 2.7, on the
//! compact-v2 proof of profile V61 (F_p^4, q = 61, lane ext4):
//!
//! - `layout.rs`: 61 constrained columns, 87 permutation slots of 32 rows,
//!   3,844 witness rows (252 mask rows per column);
//! - `constraints.rs`: every constraint, written once for any field type
//!   (`fe.rs`); the value sub-template is `template.rs`;
//! - `air.rs`: `AirV2` (phase 2 at z) and, with feature `prover`,
//!   `AirProver` (the composition on the LDE domain);
//! - `native.rs`: the relation outside any proof (hashes, notes, nullifiers,
//!   the check of C1 to C12); `trace.rs` (feature `prover`): the witness
//!   builder;
//! - `instance.rs`, `sym.rs`, `smt.rs` (feature `std`): the value template as
//!   one constraint list, its symbolic evaluation, and its SMT-LIB emitter.
#![no_std]
#![forbid(unsafe_code)]

#[cfg(feature = "prover")]
extern crate alloc;
#[cfg(feature = "std")]
extern crate std;

pub mod air;
pub mod constraints;
pub mod fe;
#[cfg(feature = "std")]
pub mod instance;
pub mod layout;
pub mod native;
pub mod p2;
#[cfg(feature = "stock-transfer")]
pub mod stock_transfer;
#[cfg(feature = "stock-transfer")]
pub mod stock_shield;
#[cfg(feature = "std")]
pub mod smt;
#[cfg(feature = "std")]
pub mod sym;
pub mod template;
#[cfg(feature = "prover")]
pub mod trace;

pub use air::{VjsAir, VjsAirV61};
