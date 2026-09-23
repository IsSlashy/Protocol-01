//! Evaluation domains. D0 = h·<omega>, |D0| = 2^15, h = 7, in natural order:
//! position p is the point h·omega^p. Because omega^(|D0|/2) = -1, position
//! p + |D0|/2 is -x_p, so a pair leaf (j, j + |D0|/2) holds f(x_j) and f(-x_j).
//!
//! FRI layer i (i = 0..5) lives on h^(2^i)·<omega^(2^i)>, of size |D0|/2^i;
//! squaring maps position p of layer i to position p mod (size/2) of layer i+1.

use crate::params::{BLOWUP, LDE_COSET_SHIFT, LDE_LOG2, LDE_SIZE};
use p01_ext3::{Felt, MODULUS};

/// 7 generates F_p^*, so 7^((p-1)/2^k) has order exactly 2^k, and the coset
/// h·<omega> misses every subgroup of F_p^*, the trace domain included.
pub const GENERATOR: Felt = Felt::from_u64_reduced(LDE_COSET_SHIFT);
pub const SHIFT: Felt = GENERATOR;
pub const SHIFT_INV: Felt = GENERATOR.inv().expect("7 is invertible mod p");
/// Primitive 2^15-th root of unity.
pub const OMEGA_LDE: Felt = GENERATOR.exp((MODULUS - 1) >> LDE_LOG2);
/// g, the generator of the trace domain H (order n = 2^10).
pub const OMEGA_TRACE: Felt = OMEGA_LDE.exp(BLOWUP as u64);

/// x_j = h·omega^j, j in [0, |D0|).
pub fn lde_x(j: usize) -> Felt {
    SHIFT * OMEGA_LDE.exp(j as u64)
}

/// 1 / x_j = h^-1·omega^(|D0| - j), without a field inversion (an inversion is
/// ~10.6k CU on SBF, WP0f; this is ~30 multiplies).
pub fn lde_x_inv(j: usize) -> Felt {
    SHIFT_INV * OMEGA_LDE.exp(((LDE_SIZE - j) % LDE_SIZE) as u64)
}
