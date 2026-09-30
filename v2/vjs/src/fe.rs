//! The one arithmetic interface every constraint is written against.
//!
//! The same constraint code runs on three types: [`Felt`] (the prover, on the
//! low-degree extension domain), [`Ext3`] (the verifier, at the out-of-domain
//! point z) and, with feature `std`, `sym::Sym` (symbolic terms: the SMT-LIB
//! and text emitters of the value template, `sym.rs`). So the constraints the
//! verifier checks, the ones the prover's composition divides and the ones
//! the SMT proof reasons about are one source (SPEC-DELTA-V2-VALUE 11 item 2).

use core::ops::{Add, Mul, Neg, Sub};
use p01_ext3::{Ext3, Felt};

pub trait Fe: Copy + Add<Output = Self> + Sub<Output = Self> + Mul<Output = Self> + Neg<Output = Self> {
    /// The constant v mod p.
    fn cst(v: u64) -> Self;
    /// A base-field constant.
    fn felt(v: Felt) -> Self;
    /// alpha · self, the weighted term of the composition polynomial.
    fn weigh(self, alpha: Ext3) -> Ext3;

    fn zero() -> Self {
        Self::cst(0)
    }
    fn one() -> Self {
        Self::cst(1)
    }
}

impl Fe for Felt {
    #[inline]
    fn cst(v: u64) -> Self {
        Felt::from_u64_reduced(v)
    }
    #[inline]
    fn felt(v: Felt) -> Self {
        v
    }
    #[inline]
    fn weigh(self, alpha: Ext3) -> Ext3 {
        alpha.mul_base(self)
    }
}

impl Fe for Ext3 {
    #[inline]
    fn cst(v: u64) -> Self {
        Ext3::from_base(Felt::from_u64_reduced(v))
    }
    #[inline]
    fn felt(v: Felt) -> Self {
        Ext3::from_base(v)
    }
    #[inline]
    fn weigh(self, alpha: Ext3) -> Ext3 {
        alpha * self
    }
}

/// 1/2 mod p.
pub const INV2: Felt = Felt::from_u64_reduced(0x7FFF_FFFF_8000_0001);

const _: () = assert!(INV2.mul(Felt::TWO).as_u64() == 1);

/// x^7, the S-box.
#[inline]
pub fn pow7<F: Fe>(x: F) -> F {
    let x2 = x * x;
    let x3 = x2 * x;
    let x6 = x3 * x3;
    x6 * x
}

/// The okind selectors, polynomials of degree 2 in the one okind felt
/// (SPEC-DELTA-SUBSCRIPTIONS 2.7): [o = 0], [o = 1], [o = 2] and [o != 0] on
/// o in {0, 1, 2}.
#[inline]
pub fn is_ok0<F: Fe>(o: F) -> F {
    (F::one() - o) * (F::cst(2) - o) * F::felt(INV2)
}
#[inline]
pub fn is_ok1<F: Fe>(o: F) -> F {
    o * (F::cst(2) - o)
}
#[inline]
pub fn is_ok2<F: Fe>(o: F) -> F {
    o * (o - F::one()) * F::felt(INV2)
}
#[inline]
pub fn is_oknz<F: Fe>(o: F) -> F {
    o * (F::cst(3) - o) * F::felt(INV2)
}
/// [k = 2] for k in {0, 1, 2}: the path flag held in the KIND column.
#[inline]
pub fn is_path<F: Fe>(k: F) -> F {
    k * (k - F::one()) * F::felt(INV2)
}
