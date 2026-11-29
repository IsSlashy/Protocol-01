//! F_p^4 = F_p[x]/(x^4 - 7). An element is c0 + c1·x + c2·x^2 + c3·x^3.
//!
//! Reduction rule: x^4 = W = 7, so x^5 = 7x and x^6 = 7x^2.
//!
//! Three multiplies compute the same product and are tested against each other
//! and against an independent u128 reference:
//! - `mul_karatsuba`: two-level Karatsuba through F_p2 = F_p[u]/(u^2 - 7),
//!   u = x^2 (9 base multiplies, 25 base additions);
//! - `mul_wide`: schoolbook with the sums of products kept exact (192 bits)
//!   and reduced once per coefficient (16 u64 x u64 products, 4 reductions);
//! - `mul_schoolbook`: schoolbook with every product reduced (16 base multiplies).
//!
//! `mul` is `mul_karatsuba`, the fastest on SBF: 1,059.81 CU per multiply
//! against 1,495.12 for `mul_wide` and 1,489.62 for `mul_schoolbook`; `square`
//! (through F_p2, 9 base multiplies) costs 952.72 CU against 1,089.22 for
//! `square_wide` (exact sums). litesvm 0.15.1, cargo-build-sbf 3.1.9, slope of
//! a dependent chain, `programs/p01_stark_verifier_v2/tests/ext4_mul_cu.rs`,
//! lane ext4 log `21-ext4_mul_cu.log`, 2026-11-04.

use p01_ext3::{DecodeError, Felt, MODULUS};

/// Serialized size: four canonical little-endian u64 limbs.
pub const EXT4_BYTES: usize = 32;

/// The non-residue of the modulus: x^4 = W.
pub const W: u64 = 7;

/// gamma = 7^((p - 1)/4) = 2^48, a primitive 4th root of unity in F_p
/// (gamma^2 = 2^96 = -1). x^p = x·(x^4)^((p-1)/4) = gamma·x, so the Frobenius
/// map multiplies the coefficient of x^i by gamma^i. Pinned; the tests
/// recompute it by exponentiation in F_p and in F_p^4, by the Python reference,
/// and against plonky2's published `DTH_ROOT` of its quartic Goldilocks
/// extension (`field/src/goldilocks_extensions.rs`, the same modulus x^4 - 7).
pub const FROBENIUS_GAMMA: u64 = 1 << 48;

/// x^p in the basis (1, x, x^2, x^3).
pub const FROBENIUS_X_P: [u64; 4] = [0, FROBENIUS_GAMMA, 0, 0];

const GAMMA: Felt = Felt::from_u64_reduced(FROBENIUS_GAMMA);

/// 7·a by additions (8a - a costs four base additions, cheaper than a base
/// multiply on SBF: 12.2 against 76.9 CU, WP0f).
#[inline(always)]
const fn mul_w(a: Felt) -> Felt {
    let a2 = a.double();
    let a4 = a2.double();
    a4.add(a2).add(a)
}

/// An exact sum of u64 x u64 products: value = lo + hi·2^128. The sums the
/// multiply builds stay below 22·2^128, so `hi` stays below 32.
#[derive(Clone, Copy)]
struct Wide {
    lo: u128,
    hi: u64,
}

impl Wide {
    #[inline(always)]
    const fn prod(a: Felt, b: Felt) -> Self {
        Wide { lo: (a.as_u64() as u128) * (b.as_u64() as u128), hi: 0 }
    }

    #[inline(always)]
    const fn add_prod(self, a: Felt, b: Felt) -> Self {
        let (lo, carry) = self.lo.overflowing_add((a.as_u64() as u128) * (b.as_u64() as u128));
        Wide { lo, hi: self.hi + carry as u64 }
    }

    /// 7·value = 8·value - value. 8·lo = (lo << 3 mod 2^128) + (lo >> 125)·2^128.
    /// A borrow in the low subtraction implies lo >= 2^125, so lo >> 125 >= 1
    /// pays for it and the high part never underflows.
    #[inline(always)]
    const fn times_w(self) -> Self {
        let (lo, borrow) = (self.lo << 3).overflowing_sub(self.lo);
        Wide { lo, hi: 7 * self.hi + (self.lo >> 125) as u64 - borrow as u64 }
    }

    /// 2^128 = (2^64)^2 = (2^32 - 1)^2 = -2^32 (mod p), so value = lo - hi·2^32.
    /// hi < 2^32 keeps hi·2^32 below 2^64.
    #[inline(always)]
    const fn reduce(self) -> Felt {
        Felt::from_u128_reduced(self.lo).sub(Felt::from_u64_reduced(self.hi << 32))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Default)]
pub struct Ext4([Felt; 4]);

impl Ext4 {
    pub const ZERO: Self = Ext4([Felt::ZERO; 4]);
    pub const ONE: Self = Ext4([Felt::ONE, Felt::ZERO, Felt::ZERO, Felt::ZERO]);
    /// The class of x, a root of x^4 - 7.
    pub const X: Self = Ext4([Felt::ZERO, Felt::ONE, Felt::ZERO, Felt::ZERO]);

    #[inline]
    pub const fn new(c0: Felt, c1: Felt, c2: Felt, c3: Felt) -> Self {
        Ext4([c0, c1, c2, c3])
    }

    #[inline]
    pub const fn from_base(a: Felt) -> Self {
        Ext4([a, Felt::ZERO, Felt::ZERO, Felt::ZERO])
    }

    /// `Some` only if every limb is < p.
    pub const fn from_canonical_u64s(c: [u64; 4]) -> Option<Self> {
        match (
            Felt::from_canonical(c[0]),
            Felt::from_canonical(c[1]),
            Felt::from_canonical(c[2]),
            Felt::from_canonical(c[3]),
        ) {
            (Some(a), Some(b), Some(d), Some(f)) => Some(Ext4([a, b, d, f])),
            _ => None,
        }
    }

    #[inline]
    pub const fn coeffs(self) -> [Felt; 4] {
        self.0
    }

    #[inline]
    pub const fn to_u64s(self) -> [u64; 4] {
        [self.0[0].as_u64(), self.0[1].as_u64(), self.0[2].as_u64(), self.0[3].as_u64()]
    }

    /// True if the element lies in the base field (c1 = c2 = c3 = 0).
    #[inline]
    pub const fn is_base(self) -> bool {
        self.0[1].is_zero() && self.0[2].is_zero() && self.0[3].is_zero()
    }

    #[inline]
    pub const fn is_zero(self) -> bool {
        self.0[0].is_zero() && self.is_base()
    }

    #[inline]
    pub const fn add(self, r: Self) -> Self {
        Ext4([self.0[0].add(r.0[0]), self.0[1].add(r.0[1]), self.0[2].add(r.0[2]), self.0[3].add(r.0[3])])
    }

    #[inline]
    pub const fn sub(self, r: Self) -> Self {
        Ext4([self.0[0].sub(r.0[0]), self.0[1].sub(r.0[1]), self.0[2].sub(r.0[2]), self.0[3].sub(r.0[3])])
    }

    #[inline]
    pub const fn neg(self) -> Self {
        Ext4([self.0[0].neg(), self.0[1].neg(), self.0[2].neg(), self.0[3].neg()])
    }

    #[inline]
    pub const fn double(self) -> Self {
        self.add(self)
    }

    /// The multiply the prover and the verifier run: `mul_karatsuba`, the
    /// fastest of the three on SBF (module doc).
    #[inline]
    pub const fn mul(self, r: Self) -> Self {
        self.mul_karatsuba(r)
    }

    /// Schoolbook with exact sums (16 u64 x u64 products, 4 reductions).
    /// Kept as an independent path for tests and for the SBF and native
    /// comparisons:
    /// c0 = a0b0 + 7(a1b3 + a2b2 + a3b1)
    /// c1 = a0b1 + a1b0 + 7(a2b3 + a3b2)
    /// c2 = a0b2 + a1b1 + a2b0 + 7·a3b3
    /// c3 = a0b3 + a1b2 + a2b1 + a3b0
    #[inline]
    pub const fn mul_wide(self, r: Self) -> Self {
        let [a0, a1, a2, a3] = self.0;
        let [b0, b1, b2, b3] = r.0;
        let c0 = Wide::prod(a1, b3).add_prod(a2, b2).add_prod(a3, b1).times_w().add_prod(a0, b0).reduce();
        let c1 = Wide::prod(a2, b3).add_prod(a3, b2).times_w().add_prod(a0, b1).add_prod(a1, b0).reduce();
        let c2 = Wide::prod(a3, b3).times_w().add_prod(a0, b2).add_prod(a1, b1).add_prod(a2, b0).reduce();
        let c3 = Wide::prod(a0, b3).add_prod(a1, b2).add_prod(a2, b1).add_prod(a3, b0).reduce();
        Ext4([c0, c1, c2, c3])
    }

    /// Schoolbook, every product reduced: 16 base multiplies. Kept as an
    /// independent path for tests and for the SBF and native comparisons.
    pub const fn mul_schoolbook(self, r: Self) -> Self {
        let [a0, a1, a2, a3] = self.0;
        let [b0, b1, b2, b3] = r.0;
        let c0 = a0.mul(b0).add(mul_w(a1.mul(b3).add(a2.mul(b2)).add(a3.mul(b1))));
        let c1 = a0.mul(b1).add(a1.mul(b0)).add(mul_w(a2.mul(b3).add(a3.mul(b2))));
        let c2 = a0.mul(b2).add(a1.mul(b1)).add(a2.mul(b0)).add(mul_w(a3.mul(b3)));
        let c3 = a0.mul(b3).add(a1.mul(b2)).add(a2.mul(b1)).add(a3.mul(b0));
        Ext4([c0, c1, c2, c3])
    }

    /// Two-level Karatsuba: 9 base multiplies. With u = x^2 (u^2 = 7) an element
    /// is A0 + A1·x, A0 = c0 + c2·u, A1 = c1 + c3·u in F_p2 = F_p[u]/(u^2 - 7), and
    /// (A0 + A1 x)(B0 + B1 x) = A0B0 + u·A1B1 + ((A0 + A1)(B0 + B1) - A0B0 - A1B1)·x.
    #[inline]
    pub const fn mul_karatsuba(self, r: Self) -> Self {
        let [a0, a1, a2, a3] = self.0;
        let [b0, b1, b2, b3] = r.0;
        let (p0, p1) = fp2_mul(a0, a2, b0, b2);
        let (q0, q1) = fp2_mul(a1, a3, b1, b3);
        let (s0, s1) = fp2_mul(a0.add(a1), a2.add(a3), b0.add(b1), b2.add(b3));
        // u·(q0 + q1·u) = 7·q1 + q0·u
        Ext4([p0.add(mul_w(q1)), s0.sub(p0).sub(q0), p1.add(q0), s1.sub(p1).sub(q1)])
    }

    /// The square the prover and the verifier run, through F_p2 as in
    /// `mul_karatsuba`: (A0 + A1 x)^2 = A0^2 + u·A1^2 + 2·A0A1·x, with
    /// (a + b u)^2 = (a^2 + 7b^2) + 2ab·u. 9 base multiplies.
    #[inline]
    pub const fn square(self) -> Self {
        let [a0, a1, a2, a3] = self.0;
        let (p0, p1) = fp2_square(a0, a2);
        let (q0, q1) = fp2_square(a1, a3);
        let (m0, m1) = fp2_mul(a0, a2, a1, a3);
        // u·(q0 + q1·u) = 7·q1 + q0·u
        Ext4([p0.add(mul_w(q1)), m0.double(), p1.add(q0), m1.double()])
    }

    /// The square with exact sums: 10 products, 4 reductions. Kept as an
    /// independent path for tests and for the SBF and native comparisons.
    /// c0 = a0^2 + 7(2a1a3 + a2^2), c1 = 2a0a1 + 7·2a2a3,
    /// c2 = 2a0a2 + a1^2 + 7·a3^2,  c3 = 2a0a3 + 2a1a2.
    #[inline]
    pub const fn square_wide(self) -> Self {
        let [a0, a1, a2, a3] = self.0;
        let (d0, d1, d2) = (a0.double(), a1.double(), a2.double());
        let c0 = Wide::prod(d1, a3).add_prod(a2, a2).times_w().add_prod(a0, a0).reduce();
        let c1 = Wide::prod(d2, a3).times_w().add_prod(d0, a1).reduce();
        let c2 = Wide::prod(a3, a3).times_w().add_prod(d0, a2).add_prod(a1, a1).reduce();
        let c3 = Wide::prod(d0, a3).add_prod(d1, a2).reduce();
        Ext4([c0, c1, c2, c3])
    }

    /// `mul`, through `mul_base` when either operand lies in the base field
    /// (the constants and public inputs of the AIR at z: 365 of the 2,419
    /// multiplies of the VJS `quotient_at_z`, lane ext4 log `24-vjs-opcount`).
    /// The same product: a·(s, 0, 0, 0) = mul_base(a, s). The `*` operator runs
    /// it on SBF only (the verifier, public data); elsewhere `*` is `mul`, so
    /// the prover never branches on a value it multiplies.
    #[inline]
    pub const fn mul_mixed(self, r: Self) -> Self {
        if r.is_base() {
            self.mul_base(r.0[0])
        } else if self.is_base() {
            r.mul_base(self.0[0])
        } else {
            self.mul(r)
        }
    }

    /// Multiply by a base-field scalar: 4 base multiplies.
    #[inline]
    pub const fn mul_base(self, s: Felt) -> Self {
        Ext4([self.0[0].mul(s), self.0[1].mul(s), self.0[2].mul(s), self.0[3].mul(s)])
    }

    /// The Frobenius automorphism a -> a^p. x^p = gamma·x, so
    /// phi(c0 + c1 x + c2 x^2 + c3 x^3) = c0 + gamma c1 x + gamma^2 c2 x^2 + gamma^3 c3 x^3
    /// = c0 + gamma c1 x - c2 x^2 - gamma c3 x^3. 2 base multiplies.
    #[inline]
    pub const fn frobenius(self) -> Self {
        let [c0, c1, c2, c3] = self.0;
        Ext4([c0, GAMMA.mul(c1), c2.neg(), GAMMA.mul(c3).neg()])
    }

    /// phi^2: a -> a^(p^2); gamma^2 = -1 flips the odd coefficients.
    #[inline]
    pub const fn frobenius2(self) -> Self {
        let [c0, c1, c2, c3] = self.0;
        Ext4([c0, c1.neg(), c2, c3.neg()])
    }

    /// phi^3: a -> a^(p^3); gamma^3 = -gamma, gamma^6 = -1, gamma^9 = gamma.
    #[inline]
    pub const fn frobenius3(self) -> Self {
        let [c0, c1, c2, c3] = self.0;
        Ext4([c0, GAMMA.mul(c1).neg(), c2.neg(), GAMMA.mul(c3)])
    }

    /// a·phi^2(a) = e0 + e1·u (u = x^2), an element of F_p2 = F_p[u]/(u^2 - 7):
    /// with a = A0 + A1 x, a·phi^2(a) = A0^2 - u·A1^2, so
    /// e0 = a0^2 + 7(a2^2 - 2 a1 a3), e1 = 2 a0 a2 - a1^2 - 7 a3^2.
    #[inline]
    const fn half_norm(self) -> (Felt, Felt) {
        let [a0, a1, a2, a3] = self.0;
        let e0 = a0.square().add(mul_w(a2.square().sub(a1.mul(a3).double())));
        let e1 = a0.mul(a2).double().sub(a1.square()).sub(mul_w(a3.square()));
        (e0, e1)
    }

    /// N(a) = a·phi(a)·phi^2(a)·phi^3(a) = N_{F_p2/F_p}(e0 + e1 u) = e0^2 - 7 e1^2.
    pub const fn norm(self) -> Felt {
        let (e0, e1) = self.half_norm();
        e0.square().sub(mul_w(e1.square()))
    }

    /// Inverse by the norm: a^-1 = phi^2(a)·(e0 - e1 u) / N(a), because
    /// a·phi^2(a)·(e0 - e1 u) = (e0 + e1 u)(e0 - e1 u) = N(a). `None` for zero.
    /// Cost: 8 base multiplies for e0, e1 and N, 1 base inverse, 2 base
    /// multiplies, 1 extension multiply.
    pub const fn inv(self) -> Option<Self> {
        if self.is_zero() {
            return None;
        }
        let (e0, e1) = self.half_norm();
        let n = e0.square().sub(mul_w(e1.square()));
        match n.inv() {
            // N(a) != 0 for a != 0 because F_p^4 is a field (x^4 - 7 irreducible).
            Some(ni) => {
                let t = Ext4([e0.mul(ni), Felt::ZERO, e1.mul(ni).neg(), Felt::ZERO]);
                Some(self.frobenius2().mul(t))
            }
            None => None,
        }
    }

    /// self^e, e < 2^64.
    pub const fn exp_u64(self, e: u64) -> Self {
        let mut acc = Ext4::ONE;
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
        let mut acc = Ext4::ONE;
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

    /// Canonical 32-byte encoding: c0 ‖ c1 ‖ c2 ‖ c3, each u64 little-endian and < p.
    pub const fn to_bytes(self) -> [u8; EXT4_BYTES] {
        let mut out = [0u8; EXT4_BYTES];
        let mut k = 0;
        while k < 4 {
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
    pub const fn from_bytes(b: &[u8; EXT4_BYTES]) -> Result<Self, DecodeError> {
        let mut limbs = [Felt::ZERO; 4];
        let mut k = 0;
        while k < 4 {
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
        Ok(Ext4(limbs))
    }

    /// As `from_bytes`, from a slice that must be exactly 32 bytes.
    pub fn from_slice(b: &[u8]) -> Result<Self, DecodeError> {
        match <&[u8; EXT4_BYTES]>::try_from(b) {
            Ok(arr) => Self::from_bytes(arr),
            Err(_) => Err(DecodeError::WrongLength { expected: EXT4_BYTES, got: b.len() }),
        }
    }
}

/// (a0 + a1 u)(b0 + b1 u) in F_p[u]/(u^2 - 7), Karatsuba: 3 base multiplies.
#[inline(always)]
const fn fp2_mul(a0: Felt, a1: Felt, b0: Felt, b1: Felt) -> (Felt, Felt) {
    let v0 = a0.mul(b0);
    let v1 = a1.mul(b1);
    let t = a0.add(a1).mul(b0.add(b1));
    (v0.add(mul_w(v1)), t.sub(v0).sub(v1))
}

/// (a + b u)^2 in F_p[u]/(u^2 - 7): (a^2 + 7b^2, 2ab), 3 base multiplies.
#[inline(always)]
const fn fp2_square(a: Felt, b: Felt) -> (Felt, Felt) {
    (a.mul(a).add(mul_w(b.mul(b))), a.mul(b).double())
}

// The constants above are what the tests check: x^4 = W, gamma^2 = -1.
const _: () = assert!(W == 7 && MODULUS % 4 == 1);
const _: () = assert!(GAMMA.mul(GAMMA).as_u64() == MODULUS - 1);

impl From<Felt> for Ext4 {
    #[inline]
    fn from(a: Felt) -> Self {
        Ext4::from_base(a)
    }
}

impl core::ops::Add for Ext4 {
    type Output = Self;
    #[inline]
    fn add(self, r: Self) -> Self {
        Ext4::add(self, r)
    }
}
impl core::ops::Sub for Ext4 {
    type Output = Self;
    #[inline]
    fn sub(self, r: Self) -> Self {
        Ext4::sub(self, r)
    }
}
impl core::ops::Mul for Ext4 {
    type Output = Self;
    #[inline]
    fn mul(self, r: Self) -> Self {
        #[cfg(target_os = "solana")]
        return Ext4::mul_mixed(self, r);
        #[cfg(not(target_os = "solana"))]
        return Ext4::mul(self, r);
    }
}
impl core::ops::Neg for Ext4 {
    type Output = Self;
    #[inline]
    fn neg(self) -> Self {
        Ext4::neg(self)
    }
}
impl core::ops::AddAssign for Ext4 {
    #[inline]
    fn add_assign(&mut self, r: Self) {
        *self = Ext4::add(*self, r);
    }
}
impl core::ops::SubAssign for Ext4 {
    #[inline]
    fn sub_assign(&mut self, r: Self) {
        *self = Ext4::sub(*self, r);
    }
}
impl core::ops::MulAssign for Ext4 {
    #[inline]
    fn mul_assign(&mut self, r: Self) {
        *self = *self * r;
    }
}
