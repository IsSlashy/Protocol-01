//! Evaluation domains. D0 = h·<omega>, h = 7, in natural order: position p is
//! the point h·omega^p, with omega = `S::OMEGA_LDE` of order |D0| (2^15 for
//! profile R, 2^17 for profiles V48 and V36). Because omega^(|D0|/2) = -1, position
//! p + |D0|/2 is -x_p, so a pair leaf (j, j + |D0|/2) holds f(x_j) and f(-x_j).
//!
//! FRI layer i (i = 0..5) lives on h^(2^i)·<omega^(2^i)>, of size |D0|/2^i;
//! squaring maps position p of layer i to position p mod (size/2) of layer i+1.

use crate::params::LDE_COSET_SHIFT;
use crate::shape::Shape;
use p01_ext3::Felt;

/// 7 generates F_p^*, so 7^((p-1)/2^k) has order exactly 2^k, and the coset
/// h·<omega> misses every subgroup of F_p^*, the trace domain included.
pub const GENERATOR: Felt = Felt::from_u64_reduced(LDE_COSET_SHIFT);
pub const SHIFT: Felt = GENERATOR;
pub const SHIFT_INV: Felt = GENERATOR.inv().expect("7 is invertible mod p");

/// x_j = h·omega^j, j in [0, |D0|).
pub fn lde_x<S: Shape>(j: usize) -> Felt {
    SHIFT * S::OMEGA_LDE.exp(j as u64)
}

/// 1 / x_j = h^-1·omega^(|D0| - j), without a field inversion (an inversion is
/// ~10.6k CU on SBF, WP0f; this is one exponentiation, ~30 multiplies for R).
pub fn lde_x_inv<S: Shape>(j: usize) -> Felt {
    SHIFT_INV * S::OMEGA_LDE.exp(((S::LDE_SIZE - j) % S::LDE_SIZE) as u64)
}
