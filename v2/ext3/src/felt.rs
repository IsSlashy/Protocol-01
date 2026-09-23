//! The Goldilocks base field F_p, p = 2^64 - 2^32 + 1.
//!
//! A `Felt` is always canonical (its value is < p): the field is private and
//! every constructor either reduces explicitly (`from_u64_reduced`) or refuses
//! a non-canonical value (`from_canonical`, `from_le_bytes`).
//!
//! Not constant-time: `add`, `sub` and the reduction branch on values. The
//! verifier only handles public data; a prover using this type on secrets must
//! not rely on it for timing.

use crate::DecodeError;

/// p = 2^64 - 2^32 + 1.
pub const MODULUS: u64 = 0xFFFF_FFFF_0000_0001;
/// 2^64 mod p = 2^32 - 1.
const EPSILON: u64 = 0xFFFF_FFFF;
/// Serialized size of one base element.
pub const FELT_BYTES: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Default, PartialOrd, Ord)]
#[repr(transparent)]
pub struct Felt(u64);

impl Felt {
    pub const ZERO: Self = Felt(0);
    pub const ONE: Self = Felt(1);
    pub const TWO: Self = Felt(2);

    /// `Some` only if `v < p`.
    #[inline]
    pub const fn from_canonical(v: u64) -> Option<Self> {
        if v < MODULUS {
            Some(Felt(v))
        } else {
            None
        }
    }

    /// Explicit reduction mod p. Use only where the input is not an encoding
    /// that must be canonical (e.g. a constant, a small integer).
    #[inline]
    pub const fn from_u64_reduced(v: u64) -> Self {
        Felt(if v >= MODULUS { v - MODULUS } else { v })
    }

    #[inline]
    pub const fn from_u32(v: u32) -> Self {
        Felt(v as u64)
    }

    #[inline]
    pub const fn as_u64(self) -> u64 {
        self.0
    }

    #[inline]
    pub const fn is_zero(self) -> bool {
        self.0 == 0
    }

    #[inline]
    pub const fn add(self, rhs: Self) -> Self {
        // Both < p, so the true sum is < 2p < 2^65.
        let (s, carry) = self.0.overflowing_add(rhs.0);
        if carry {
            // true sum = s + 2^64 and 2^64 = p + EPSILON, so sum - p = s + EPSILON (< p).
            Felt(s.wrapping_add(EPSILON))
        } else if s >= MODULUS {
            Felt(s - MODULUS)
        } else {
            Felt(s)
        }
    }

    #[inline]
    pub const fn sub(self, rhs: Self) -> Self {
        if self.0 >= rhs.0 {
            Felt(self.0 - rhs.0)
        } else {
            // self - rhs + p, computed without overflow: p - (rhs - self).
            Felt(MODULUS - (rhs.0 - self.0))
        }
    }

    #[inline]
    pub const fn neg(self) -> Self {
        if self.0 == 0 {
            self
        } else {
            Felt(MODULUS - self.0)
        }
    }

    #[inline]
    pub const fn double(self) -> Self {
        self.add(self)
    }

    #[inline]
    pub const fn mul(self, rhs: Self) -> Self {
        Felt(reduce128((self.0 as u128) * (rhs.0 as u128)))
    }

    #[inline]
    pub const fn square(self) -> Self {
        self.mul(self)
    }

    /// self^e by square-and-multiply.
    pub const fn exp(self, mut e: u64) -> Self {
        let mut acc = Felt::ONE;
        let mut base = self;
        while e > 0 {
            if e & 1 == 1 {
                acc = acc.mul(base);
            }
            base = base.mul(base);
            e >>= 1;
        }
        acc
    }

    /// Multiplicative inverse by Fermat (p is prime): self^(p-2). `None` for zero.
    pub const fn inv(self) -> Option<Self> {
        if self.0 == 0 {
            None
        } else {
            Some(self.exp(MODULUS - 2))
        }
    }

    /// 8 bytes, little-endian, canonical.
    #[inline]
    pub const fn to_le_bytes(self) -> [u8; 8] {
        self.0.to_le_bytes()
    }

    /// Refuses any encoding of a value >= p (audit F28).
    #[inline]
    pub const fn from_le_bytes(b: &[u8; 8]) -> Result<Self, DecodeError> {
        match Self::from_canonical(u64::from_le_bytes(*b)) {
            Some(f) => Ok(f),
            None => Err(DecodeError::NonCanonical { limb: 0 }),
        }
    }
}

/// Reduce a u128 value mod p.
///
/// With x = lo + hi_lo·2^64 + hi_hi·2^96, 2^64 ≡ EPSILON and 2^96 ≡ -1 (mod p):
///   x ≡ lo - hi_hi + hi_lo·EPSILON.
/// Same derivation as the corrected v1 verifier (`goldilocks.rs`, whose earlier
/// version was short by EPSILON on constructible inputs); tested here against
/// u128 `%` on structured edges and on random inputs.
#[inline]
pub(crate) const fn reduce128(x: u128) -> u64 {
    let lo = x as u64;
    let hi = (x >> 64) as u64;
    let hi_hi = hi >> 32;
    let hi_lo = hi & EPSILON;

    // lo - hi_hi; on borrow the wrapped value is 2^64 too large, 2^64 ≡ EPSILON.
    let (mut t0, borrow) = lo.overflowing_sub(hi_hi);
    if borrow {
        t0 = t0.wrapping_sub(EPSILON);
    }
    // hi_lo < 2^32 and EPSILON < 2^32: no overflow.
    let t1 = hi_lo * EPSILON;
    // On carry the wrapped sum is 2^64 too small: add EPSILON back.
    let (mut t2, carry) = t0.overflowing_add(t1);
    if carry {
        t2 = t2.wrapping_add(EPSILON);
    }
    if t2 >= MODULUS {
        t2 - MODULUS
    } else {
        t2
    }
}

impl core::ops::Add for Felt {
    type Output = Self;
    #[inline]
    fn add(self, rhs: Self) -> Self {
        Felt::add(self, rhs)
    }
}
impl core::ops::Sub for Felt {
    type Output = Self;
    #[inline]
    fn sub(self, rhs: Self) -> Self {
        Felt::sub(self, rhs)
    }
}
impl core::ops::Mul for Felt {
    type Output = Self;
    #[inline]
    fn mul(self, rhs: Self) -> Self {
        Felt::mul(self, rhs)
    }
}
impl core::ops::Neg for Felt {
    type Output = Self;
    #[inline]
    fn neg(self) -> Self {
        Felt::neg(self)
    }
}
impl core::ops::AddAssign for Felt {
    #[inline]
    fn add_assign(&mut self, rhs: Self) {
        *self = Felt::add(*self, rhs);
    }
}
impl core::ops::SubAssign for Felt {
    #[inline]
    fn sub_assign(&mut self, rhs: Self) {
        *self = Felt::sub(*self, rhs);
    }
}
impl core::ops::MulAssign for Felt {
    #[inline]
    fn mul_assign(&mut self, rhs: Self) {
        *self = Felt::mul(*self, rhs);
    }
}
