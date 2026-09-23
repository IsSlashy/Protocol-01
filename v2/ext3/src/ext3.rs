//! F_p^3 = F_p[x]/(x^3 - x - 1). An element is c0 + c1·x + c2·x^2.
//!
//! Reduction rules: x^3 = x + 1, x^4 = x^2 + x.
//! Multiplication is Karatsuba (6 base multiplies), chosen from the WP0f SBF
//! measurements: 663.17 CU per multiply against 845.10 CU for schoolbook
//! (`v2-run/WP0f-report.md`, `logs/WP0f-green.log`).

use crate::felt::{Felt, MODULUS};
use crate::DecodeError;

/// Serialized size: three canonical little-endian u64 limbs.
pub const EXT3_BYTES: usize = 24;

/// x^p in the basis (1, x, x^2). Pinned; the tests recompute it by
/// exponentiation, by the Python reference, and against winterfell's published
/// constants (`math/src/field/f64/mod.rs`, "computed using SageMath").
pub const FROBENIUS_X_P: [u64; 3] = [10615703402128488253, 10050274602728160328, 11746561000929144102];
/// x^(2p) = (x^p)^2.
pub const FROBENIUS_X_2P: [u64; 3] = [6700183068485440220, 14531223735771536287, 8396469466686423992];

const FX_P: Ext3 = Ext3::from_u64s_unchecked(FROBENIUS_X_P);
const FX_2P: Ext3 = Ext3::from_u64s_unchecked(FROBENIUS_X_2P);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Default)]
pub struct Ext3([Felt; 3]);

impl Ext3 {
    pub const ZERO: Self = Ext3([Felt::ZERO; 3]);
    pub const ONE: Self = Ext3([Felt::ONE, Felt::ZERO, Felt::ZERO]);
    /// The class of x, a root of x^3 - x - 1.
    pub const X: Self = Ext3([Felt::ZERO, Felt::ONE, Felt::ZERO]);

    #[inline]
    pub const fn new(c0: Felt, c1: Felt, c2: Felt) -> Self {
        Ext3([c0, c1, c2])
    }

    /// Only for compile-time constants known to be canonical.
    const fn from_u64s_unchecked(c: [u64; 3]) -> Self {
        assert!(c[0] < MODULUS && c[1] < MODULUS && c[2] < MODULUS);
        Ext3([
            Felt::from_u64_reduced(c[0]),
            Felt::from_u64_reduced(c[1]),
            Felt::from_u64_reduced(c[2]),
        ])
    }

    #[inline]
    pub const fn from_base(a: Felt) -> Self {
        Ext3([a, Felt::ZERO, Felt::ZERO])
    }

    /// `Some` only if every limb is < p.
    pub const fn from_canonical_u64s(c: [u64; 3]) -> Option<Self> {
        match (Felt::from_canonical(c[0]), Felt::from_canonical(c[1]), Felt::from_canonical(c[2])) {
            (Some(a), Some(b), Some(d)) => Some(Ext3([a, b, d])),
            _ => None,
        }
    }

    #[inline]
    pub const fn coeffs(self) -> [Felt; 3] {
        self.0
    }

    #[inline]
    pub const fn to_u64s(self) -> [u64; 3] {
        [self.0[0].as_u64(), self.0[1].as_u64(), self.0[2].as_u64()]
    }

    /// True if the element lies in the base field (c1 = c2 = 0).
    #[inline]
    pub const fn is_base(self) -> bool {
        self.0[1].is_zero() && self.0[2].is_zero()
    }

    #[inline]
    pub const fn is_zero(self) -> bool {
        self.0[0].is_zero() && self.is_base()
    }

    #[inline]
    pub const fn add(self, r: Self) -> Self {
        Ext3([self.0[0].add(r.0[0]), self.0[1].add(r.0[1]), self.0[2].add(r.0[2])])
    }

    #[inline]
    pub const fn sub(self, r: Self) -> Self {
        Ext3([self.0[0].sub(r.0[0]), self.0[1].sub(r.0[1]), self.0[2].sub(r.0[2])])
    }

    #[inline]
    pub const fn neg(self) -> Self {
        Ext3([self.0[0].neg(), self.0[1].neg(), self.0[2].neg()])
    }

    #[inline]
    pub const fn double(self) -> Self {
        self.add(self)
    }

    /// Fold a degree-4 product with x^3 = x + 1 and x^4 = x^2 + x.
    #[inline]
    const fn fold(c0: Felt, c1: Felt, c2: Felt, c3: Felt, c4: Felt) -> Self {
        Ext3([c0.add(c3), c1.add(c3).add(c4), c2.add(c4)])
    }

    /// Karatsuba: 6 base multiplies, 13 base additions/subtractions, then the fold.
    #[inline]
    pub const fn mul(self, r: Self) -> Self {
        let [a0, a1, a2] = self.0;
        let [b0, b1, b2] = r.0;
        let v0 = a0.mul(b0);
        let v1 = a1.mul(b1);
        let v2 = a2.mul(b2);
        // a0b1 + a1b0
        let c1 = a0.add(a1).mul(b0.add(b1)).sub(v0).sub(v1);
        // a0b2 + a1b1 + a2b0
        let c2 = a0.add(a2).mul(b0.add(b2)).sub(v0).sub(v2).add(v1);
        // a1b2 + a2b1
        let c3 = a1.add(a2).mul(b1.add(b2)).sub(v1).sub(v2);
        Self::fold(v0, c1, c2, c3, v2)
    }

    /// Schoolbook: 9 base multiplies. Kept as an independent path for tests and
    /// for the native timing comparison; the verifier uses `mul`.
    pub const fn mul_schoolbook(self, r: Self) -> Self {
        let [a0, a1, a2] = self.0;
        let [b0, b1, b2] = r.0;
        let c0 = a0.mul(b0);
        let c1 = a0.mul(b1).add(a1.mul(b0));
        let c2 = a0.mul(b2).add(a1.mul(b1)).add(a2.mul(b0));
        let c3 = a1.mul(b2).add(a2.mul(b1));
        let c4 = a2.mul(b2);
        Self::fold(c0, c1, c2, c3, c4)
    }

    /// 5 base multiplies (3 squares, 2 cross products), doubled cross terms.
    #[inline]
    pub const fn square(self) -> Self {
        let [a0, a1, a2] = self.0;
        let c0 = a0.square();
        let c1 = a0.mul(a1).double();
        let c2 = a0.mul(a2).double().add(a1.square());
        let c3 = a1.mul(a2).double();
        let c4 = a2.square();
        Self::fold(c0, c1, c2, c3, c4)
    }

    /// Multiply by a base-field scalar: 3 base multiplies.
    #[inline]
    pub const fn mul_base(self, s: Felt) -> Self {
        Ext3([self.0[0].mul(s), self.0[1].mul(s), self.0[2].mul(s)])
    }

    /// The Frobenius automorphism a -> a^p:
    /// phi(c0 + c1·x + c2·x^2) = c0 + c1·x^p + c2·x^(2p). 6 base multiplies.
    #[inline]
    pub const fn frobenius(self) -> Self {
        let [c0, c1, c2] = self.0;
        Ext3::from_base(c0).add(FX_P.mul_base(c1)).add(FX_2P.mul_base(c2))
    }

    /// phi^2: a -> a^(p^2).
    #[inline]
    pub const fn frobenius2(self) -> Self {
        self.frobenius().frobenius()
    }

    /// N(a) = a · phi(a) · phi^2(a), an element of F_p.
    pub const fn norm(self) -> Felt {
        let conj = self.frobenius().mul(self.frobenius2());
        Self::norm_with(self, conj)
    }

    /// Only the constant coefficient of self·conj is needed: the other two are 0.
    #[inline]
    const fn norm_with(a: Self, conj: Self) -> Felt {
        let [a0, a1, a2] = a.0;
        let [b0, b1, b2] = conj.0;
        // constant term of the product after the fold: c0 + c3,
        // c0 = a0b0, c3 = a1b2 + a2b1.
        a0.mul(b0).add(a1.mul(b2)).add(a2.mul(b1))
    }

    /// Inverse by the norm: a^-1 = phi(a)·phi^2(a) / N(a). `None` for zero.
    /// Cost: 2 Frobenius, 1 extension multiply, 3 base multiplies for the norm,
    /// 1 base inverse, 3 base multiplies.
    pub const fn inv(self) -> Option<Self> {
        if self.is_zero() {
            return None;
        }
        let conj = self.frobenius().mul(self.frobenius2());
        let n = Self::norm_with(self, conj);
        match n.inv() {
            // N(a) != 0 for a != 0 because F_p^3 is a field (x^3 - x - 1 irreducible).
            Some(ni) => Some(conj.mul_base(ni)),
            None => None,
        }
    }

    /// self^e, e < 2^64.
    pub const fn exp_u64(self, e: u64) -> Self {
        let mut acc = Ext3::ONE;
        let mut base = self;
        let mut e = e;
        while e > 0 {
            if e & 1 == 1 {
                acc = acc.mul(base);
            }
            base = base.square();
            e >>= 1;
        }
        acc
    }

    /// self^e with e given as little-endian u64 limbs (any length).
    pub const fn exp_limbs(self, e: &[u64]) -> Self {
        let mut acc = Ext3::ONE;
        let mut i = e.len();
        while i > 0 {
            i -= 1;
            let limb = e[i];
            let mut bit = 64;
            while bit > 0 {
                bit -= 1;
                acc = acc.square();
                if (limb >> bit) & 1 == 1 {
                    acc = acc.mul(self);
                }
            }
        }
        acc
    }

    /// Canonical 24-byte encoding: c0 ‖ c1 ‖ c2, each u64 little-endian and < p.
    pub const fn to_bytes(self) -> [u8; EXT3_BYTES] {
        let mut out = [0u8; EXT3_BYTES];
        let mut k = 0;
        while k < 3 {
            let b = self.0[k].to_le_bytes();
            let mut j = 0;
            while j < 8 {
                out[8 * k + j] = b[j];
                j += 1;
            }
            k += 1;
        }
        out
    }

    /// Refuses any limb >= p (audit F28): there is exactly one encoding per element.
    pub const fn from_bytes(b: &[u8; EXT3_BYTES]) -> Result<Self, DecodeError> {
        let mut limbs = [Felt::ZERO; 3];
        let mut k = 0;
        while k < 3 {
            let mut w = [0u8; 8];
            let mut j = 0;
            while j < 8 {
                w[j] = b[8 * k + j];
                j += 1;
            }
            match Felt::from_canonical(u64::from_le_bytes(w)) {
                Some(f) => limbs[k] = f,
                None => return Err(DecodeError::NonCanonical { limb: k as u8 }),
            }
            k += 1;
        }
        Ok(Ext3(limbs))
    }

    /// As `from_bytes`, from a slice that must be exactly 24 bytes.
    pub fn from_slice(b: &[u8]) -> Result<Self, DecodeError> {
        match <&[u8; EXT3_BYTES]>::try_from(b) {
            Ok(arr) => Self::from_bytes(arr),
            Err(_) => Err(DecodeError::WrongLength { expected: EXT3_BYTES, got: b.len() }),
        }
    }
}

impl From<Felt> for Ext3 {
    #[inline]
    fn from(a: Felt) -> Self {
        Ext3::from_base(a)
    }
}

impl core::ops::Add for Ext3 {
    type Output = Self;
    #[inline]
    fn add(self, r: Self) -> Self {
        Ext3::add(self, r)
    }
}
impl core::ops::Sub for Ext3 {
    type Output = Self;
    #[inline]
    fn sub(self, r: Self) -> Self {
        Ext3::sub(self, r)
    }
}
impl core::ops::Mul for Ext3 {
    type Output = Self;
    #[inline]
    fn mul(self, r: Self) -> Self {
        Ext3::mul(self, r)
    }
}
impl core::ops::Neg for Ext3 {
    type Output = Self;
    #[inline]
    fn neg(self) -> Self {
        Ext3::neg(self)
    }
}
impl core::ops::AddAssign for Ext3 {
    #[inline]
    fn add_assign(&mut self, r: Self) {
        *self = Ext3::add(*self, r);
    }
}
impl core::ops::SubAssign for Ext3 {
    #[inline]
    fn sub_assign(&mut self, r: Self) {
        *self = Ext3::sub(*self, r);
    }
}
impl core::ops::MulAssign for Ext3 {
    #[inline]
    fn mul_assign(&mut self, r: Self) {
        *self = Ext3::mul(*self, r);
    }
}
