//! Evaluation domains. D0 = h·<omega>, h = 7, in natural order: position p is
//! the point h·omega^p, with omega = `S::OMEGA_LDE` of order |D0| (2^17 for
//! profile V61). Because omega^(|D0|/2) = -1, position
//! p + |D0|/2 is -x_p, so a pair leaf (j, j + |D0|/2) holds f(x_j) and f(-x_j).
//!
//! FRI layer i (i = 0..5) lives on h^(2^i)·<omega^(2^i)>, of size |D0|/2^i;
//! squaring maps position p of layer i to position p mod (size/2) of layer i+1.

use crate::params::LDE_COSET_SHIFT;
use crate::shape::Shape;
use crate::Felt;

/// 7 generates F_p^*, so 7^((p-1)/2^k) has order exactly 2^k, and the coset
/// h·<omega> misses every subgroup of F_p^*, the trace domain included.
pub const GENERATOR: Felt = Felt::from_u64_reduced(LDE_COSET_SHIFT);
pub const SHIFT: Felt = GENERATOR;
pub const SHIFT_INV: Felt = GENERATOR.inv().expect("7 is invertible mod p");

/// x_j = h·omega^j, j in [0, |D0|).
pub fn lde_x<S: Shape>(j: usize) -> Felt {
    SHIFT * pow_by_table(&Pow2::<S>::OMEGA, j as u64)
}

/// 1 / x_j = h^-1·omega^(|D0| - j) = h^-1·(omega^-1)^j, without a field
/// inversion (an inversion is ~10.6k CU on SBF, WP0f).
pub fn lde_x_inv<S: Shape>(j: usize) -> Felt {
    SHIFT_INV * pow_by_table(&Pow2::<S>::OMEGA_INV, (j % S::LDE_SIZE) as u64)
}

/// omega^(2^k) and (omega^-1)^(2^k), k = 0..32, computed at compile time, so a
/// domain point costs one multiply per set bit of its position instead of a
/// square-and-multiply (on SBF about 1.4k CU less per point; three points per
/// query, lane ext4). `tests/domain_tables.rs` holds both to `Felt::exp`.
pub struct Pow2<S>(core::marker::PhantomData<S>);

impl<S: Shape> Pow2<S> {
    pub const OMEGA: [Felt; 32] = pow2_table(S::OMEGA_LDE);
    pub const OMEGA_INV: [Felt; 32] = pow2_table(S::OMEGA_LDE.exp((S::LDE_SIZE - 1) as u64));
}

/// w^(2^k), k = 0..32.
pub const fn pow2_table(w: Felt) -> [Felt; 32] {
    let mut t = [Felt::ONE; 32];
    let mut x = w;
    let mut k = 0;
    while k < 32 {
        t[k] = x;
        x = x.square();
        k += 1;
    }
    t
}

/// w^e from the table of w^(2^k), for e < 2^32: one multiply per set bit.
#[inline]
pub fn pow_by_table(t: &[Felt; 32], e: u64) -> Felt {
    debug_assert!(e < 1 << 32);
    let mut acc = Felt::ONE;
    let mut e = e;
    let mut k = 0;
    while e != 0 {
        if e & 1 == 1 {
            acc = acc.mul(t[k]);
        }
        e >>= 1;
        k += 1;
    }
    acc
}
