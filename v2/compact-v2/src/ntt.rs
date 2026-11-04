//! Radix-2 number-theoretic transforms over F_p (prover side, feature `alloc`).
//!
//! The same transform as v1's WP0d rewrite (`stark/src/ntt.rs`): iterative
//! Cooley-Tukey, decimation in time, natural order in and out. A coset
//! evaluation scales coefficient j by shift^j and runs the ordinary transform,
//! because f(shift·omega^i) = sum_j (c_j·shift^j)·omega^(i·j). Goldilocks
//! arithmetic is exact, so any correct way of computing that sum gives the
//! same field element. `tests/ntt.rs` checks every function here against the
//! defining sums.

use alloc::vec;
use alloc::vec::Vec;

use crate::domain::GENERATOR;
use crate::params::EXT_DEGREE;
use crate::{Ext, Felt, MODULUS};

/// A generator of the subgroup of order 2^log_n: 7 generates F_p^*, so
/// 7^((p-1)/2^log_n) has order exactly 2^log_n (log_n <= 32).
pub fn root_of_unity(log_n: u32) -> Felt {
    assert!(log_n <= 32, "F_p^* has no subgroup of order 2^{log_n}");
    GENERATOR.exp((MODULUS - 1) >> log_n)
}

/// The exact 128-bit product a·b (lane prover, decision D13). On wasm32 a
/// 128-bit multiply is a call to compiler-builtins' `__multi3`, a full
/// 128 x 128 product returned through linear memory; [`wide_mul_split`] gives
/// the same 128 bits from four 32 x 32 -> 64 multiplies in locals. Elsewhere
/// the plain product, one machine multiply.
#[inline(always)]
pub fn wide_mul(a: u64, b: u64) -> u128 {
    #[cfg(target_arch = "wasm32")]
    {
        wide_mul_split(a, b)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        (a as u128) * (b as u128)
    }
}

/// a·b from its 32-bit halves: with a = a1·2^32 + a0 and b = b1·2^32 + b0,
/// a·b = p11·2^64 + (p01 + p10)·2^32 + p00. No sum below overflows: mid <
/// 3·2^32, and hi is the high word of a product below 2^128. `tests/ntt.rs`
/// holds it to the 128-bit product on every target.
#[inline(always)]
pub fn wide_mul_split(a: u64, b: u64) -> u128 {
    const LO: u64 = 0xFFFF_FFFF;
    let (a0, a1) = (a & LO, a >> 32);
    let (b0, b1) = (b & LO, b >> 32);
    let p00 = a0 * b0;
    let p01 = a0 * b1;
    let p10 = a1 * b0;
    let p11 = a1 * b1;
    let mid = (p00 >> 32) + (p01 & LO) + (p10 & LO);
    let lo = (p00 & LO) | (mid << 32);
    let hi = p11 + (p01 >> 32) + (p10 >> 32) + (mid >> 32);
    ((hi as u128) << 64) | lo as u128
}

/// a·b in F_p: `Felt::mul`'s value (the reduction is `Felt::from_u128_reduced`
/// of the exact product), through [`wide_mul`].
#[inline(always)]
pub fn mul(a: Felt, b: Felt) -> Felt {
    Felt::from_u128_reduced(wide_mul(a.as_u64(), b.as_u64()))
}

/// c·s for c in F_p^4 and s in F_p: `Ext::mul_base`'s value, coordinate by
/// coordinate through [`mul`].
#[inline(always)]
pub fn mul_base(c: Ext, s: Felt) -> Ext {
    let [c0, c1, c2, c3] = c.coeffs();
    Ext::new(mul(c0, s), mul(c1, s), mul(c2, s), mul(c3, s))
}

/// In place: a[i] <- sum_j a[j]·omega^(i·j). `a.len()` must be a power of two
/// and `omega` must have order exactly `a.len()`.
pub fn ntt(a: &mut [Felt], omega: Felt) {
    let n = a.len();
    assert!(n.is_power_of_two(), "NTT size {n} is not a power of two");
    if n <= 1 {
        return;
    }
    debug_assert_eq!(omega.exp(n as u64), Felt::ONE);
    debug_assert_ne!(omega.exp((n / 2) as u64), Felt::ONE);
    let log_n = n.trailing_zeros();
    for i in 0..n {
        let j = i.reverse_bits() >> (usize::BITS - log_n);
        if i < j {
            a.swap(i, j);
        }
    }
    let mut twiddles = Vec::with_capacity(n / 2);
    let mut w = Felt::ONE;
    for _ in 0..n / 2 {
        twiddles.push(w);
        w = mul(w, omega);
    }
    let mut len = 2;
    while len <= n {
        let half = len / 2;
        // A butterfly of span `len` needs the len-th root omega^(n/len).
        let stride = n / len;
        for start in (0..n).step_by(len) {
            for k in 0..half {
                let t = mul(twiddles[k * stride], a[start + k + half]);
                let u = a[start + k];
                a[start + k] = u + t;
                a[start + k + half] = u - t;
            }
        }
        len <<= 1;
    }
}

/// In place, the inverse of [`ntt`]: a[j] <- (1/n)·sum_i a[i]·omega^(-i·j).
pub fn intt(a: &mut [Felt], omega: Felt) {
    let n = a.len();
    ntt(a, omega.inv().expect("a root of unity is non-zero"));
    let n_inv = Felt::from_u64_reduced(n as u64).inv().expect("n < p");
    for v in a.iter_mut() {
        *v = mul(*v, n_inv);
    }
}

/// The values of the polynomial with coefficients `coeffs` (ascending) on the
/// coset shift·<omega> of size 2^log_size, in natural order (out[i] is the
/// point shift·omega^i). A coefficient vector longer than the domain wraps
/// (j mod size), which is still exact because omega^size = 1.
///
/// Up to the domain size this is [`LdePlan::evaluate`] (lane prover); the
/// one transform of the whole domain is kept for longer vectors.
pub fn coset_evaluate(coeffs: &[Felt], log_size: u32, shift: Felt) -> Vec<Felt> {
    let n = 1usize << log_size;
    if coeffs.len() <= n {
        return LdePlan::new(ceil_log2(coeffs.len()), log_size, shift).evaluate(coeffs);
    }
    let mut a = vec![Felt::ZERO; n];
    let mut p = Felt::ONE;
    for (j, &c) in coeffs.iter().enumerate() {
        a[j & (n - 1)] += c * p;
        p *= shift;
    }
    ntt(&mut a, root_of_unity(log_size));
    a
}

/// The least k with 2^k >= len (0 for len <= 1).
fn ceil_log2(len: usize) -> u32 {
    len.max(1).next_power_of_two().trailing_zeros()
}

/// In place, natural order in, bit-reversed order out (Gentleman-Sande):
/// a[rev(k)] <- sum_j a[j]·w^(j·k), with `tw[i]` = w^i for i < a.len() / 2 and
/// w of order a.len().
fn dif<T: Copy + core::ops::Add<Output = T> + core::ops::Sub<Output = T>>(a: &mut [T], tw: &[Felt], mul: impl Fn(T, Felt) -> T) {
    let n = a.len();
    let mut half = n >> 1;
    let mut stride = 1;
    while half > 1 {
        for chunk in a.chunks_exact_mut(2 * half) {
            let (lo, hi) = chunk.split_at_mut(half);
            for k in 0..half {
                let (u, v) = (lo[k], hi[k]);
                lo[k] = u + v;
                hi[k] = mul(u - v, tw[k * stride]);
            }
        }
        half >>= 1;
        stride <<= 1;
    }
    if half == 1 {
        // The last stage's twiddle is w^0 = 1.
        for pair in a.chunks_exact_mut(2) {
            let (u, v) = (pair[0], pair[1]);
            pair[0] = u + v;
            pair[1] = u - v;
        }
    }
}

/// The low-degree extension of polynomials of at most m = 2^log_m
/// coefficients onto the coset shift·<omega> of size N = 2^log_n, omega =
/// `root_of_unity(log_n)`, m <= N (lane prover, decision D13).
///
/// With B = N / m and omega_m = omega^B (of order m), the point of position
/// b + B·t (b < B, t < m) is (shift·omega^b)·omega_m^t, so
///
///   f(shift·omega^(b + B t)) = sum_j (c_j·(shift·omega^b)^j)·omega_m^(j t):
///
/// B transforms of size m (a cache-sized block each) instead of one transform
/// of size N, of which a polynomial of m coefficients fills only 1/B. The
/// transform runs from natural order to bit-reversed order, and the write
/// back undoes the reversal. The values are the defining sums', exactly
/// (`tests/ntt.rs`); one plan serves every column of one size.
pub struct LdePlan {
    log_m: u32,
    log_n: u32,
    /// (shift·omega^b)^j at b·m + j.
    scale: Vec<Felt>,
    /// omega_m^i, i < m / 2.
    tw: Vec<Felt>,
    /// The bit reversal on log_m bits.
    rev: Vec<u32>,
}

impl LdePlan {
    pub fn new(log_m: u32, log_n: u32, shift: Felt) -> Self {
        assert!(log_m <= log_n && log_n <= 32, "an LDE plan needs m <= N <= 2^32");
        let (m, n) = (1usize << log_m, 1usize << log_n);
        let omega = root_of_unity(log_n);
        let mut scale = Vec::with_capacity(n);
        let mut base = shift;
        for _ in 0..n >> log_m {
            let mut p = Felt::ONE;
            for _ in 0..m {
                scale.push(p);
                p = mul(p, base);
            }
            base = mul(base, omega);
        }
        let omega_m = root_of_unity(log_m);
        let mut tw = Vec::with_capacity(m / 2);
        let mut w = Felt::ONE;
        for _ in 0..m / 2 {
            tw.push(w);
            w = mul(w, omega_m);
        }
        let rev = (0..m as u32).map(|t| if log_m == 0 { 0 } else { t.reverse_bits() >> (32 - log_m) }).collect();
        LdePlan { log_m, log_n, scale, tw, rev }
    }

    /// The N values of f on the coset, natural order. `coeffs` holds at most
    /// m coefficients, ascending.
    pub fn evaluate(&self, coeffs: &[Felt]) -> Vec<Felt> {
        self.run(coeffs, Felt::ZERO, mul)
    }

    /// [`LdePlan::evaluate`] for F_p^4 coefficients (the transform is
    /// F_p-linear, so it acts on each coordinate as on a base vector).
    pub fn evaluate_ext(&self, coeffs: &[Ext]) -> Vec<Ext> {
        self.run(coeffs, Ext::ZERO, mul_base)
    }

    fn run<T>(&self, coeffs: &[T], zero: T, mul: impl Fn(T, Felt) -> T + Copy) -> Vec<T>
    where
        T: Copy + core::ops::Add<Output = T> + core::ops::Sub<Output = T>,
    {
        let (m, n) = (1usize << self.log_m, 1usize << self.log_n);
        let blocks = n >> self.log_m;
        assert!(coeffs.len() <= m, "{} coefficients for a plan of {m}", coeffs.len());
        let mut out = vec![zero; n];
        let mut a = vec![zero; m];
        for b in 0..blocks {
            let sc = &self.scale[b * m..(b + 1) * m];
            for (j, (&c, &s)) in coeffs.iter().zip(sc.iter()).enumerate() {
                a[j] = mul(c, s);
            }
            for v in a[coeffs.len()..].iter_mut() {
                *v = zero;
            }
            dif(&mut a, &self.tw, mul);
            for (t, &v) in a.iter().enumerate() {
                out[b + blocks * self.rev[t] as usize] = v;
            }
        }
        out
    }
}

/// The coefficients (ascending, `evals.len()` of them) of the polynomial of
/// degree < evals.len() whose values on shift·<omega> are `evals`, natural order.
pub fn coset_interpolate(evals: &[Felt], shift: Felt) -> Vec<Felt> {
    let n = evals.len();
    assert!(n.is_power_of_two(), "interpolation size {n} is not a power of two");
    let mut a = evals.to_vec();
    intt(&mut a, root_of_unity(n.trailing_zeros()));
    let s_inv = shift.inv().expect("a coset shift is non-zero");
    let mut p = Felt::ONE;
    for c in a.iter_mut() {
        *c = mul(*c, p);
        p = mul(p, s_inv);
    }
    a
}

/// The four base-field coordinate vectors of a vector of F_p^4 elements.
pub fn split_ext(v: &[Ext]) -> [Vec<Felt>; EXT_DEGREE] {
    core::array::from_fn(|k| v.iter().map(|e| e.coeffs()[k]).collect())
}

/// The inverse of [`split_ext`].
pub fn join_ext(parts: &[Vec<Felt>; EXT_DEGREE]) -> Vec<Ext> {
    let n = parts[0].len();
    assert!(parts.iter().all(|p| p.len() == n), "coordinate vectors of different lengths");
    (0..n).map(|i| Ext::new(parts[0][i], parts[1][i], parts[2][i], parts[3][i])).collect()
}

/// [`coset_evaluate`] for a polynomial with F_p^4 coefficients: the transform
/// is F_p-linear, so each coordinate is transformed on its own.
pub fn coset_evaluate_ext(coeffs: &[Ext], log_size: u32, shift: Felt) -> Vec<Ext> {
    if coeffs.len() <= 1usize << log_size {
        return LdePlan::new(ceil_log2(coeffs.len()), log_size, shift).evaluate_ext(coeffs);
    }
    let parts = split_ext(coeffs);
    join_ext(&parts.map(|c| coset_evaluate(&c, log_size, shift)))
}

/// [`coset_interpolate`] for F_p^4 values, coordinate by coordinate.
pub fn coset_interpolate_ext(evals: &[Ext], shift: Felt) -> Vec<Ext> {
    let parts = split_ext(evals);
    join_ext(&parts.map(|c| coset_interpolate(&c, shift)))
}

/// An exact sum of products of canonical felts, value = lo + hi·2^128,
/// reduced once at the end instead of once per product (lane prover,
/// decision D13). Every add carries at most 1 into `hi`, so `hi` stays below
/// the number of products added; [`WideSum::reduce`] needs it below 2^32.
#[derive(Clone, Copy, Debug)]
pub struct WideSum {
    lo: u128,
    hi: u64,
}

impl WideSum {
    pub const ZERO: WideSum = WideSum { lo: 0, hi: 0 };

    /// self += a·b, exactly.
    #[inline(always)]
    pub fn add_prod(&mut self, a: Felt, b: Felt) {
        let (lo, carry) = self.lo.overflowing_add(wide_mul(a.as_u64(), b.as_u64()));
        self.lo = lo;
        self.hi += carry as u64;
    }

    /// The sum mod p. 2^128 = (2^64)^2 = (2^32 - 1)^2 = -2^32 (mod p), so the
    /// value is lo - hi·2^32 mod p.
    #[inline(always)]
    pub fn reduce(self) -> Felt {
        debug_assert!(self.hi < 1 << 32);
        Felt::from_u128_reduced(self.lo) - Felt::from_u64_reduced(self.hi << 32)
    }
}

/// Montgomery's trick: every inverse for 3(n - 1) multiplies and one
/// inversion. `None` if any input is zero.
pub fn batch_inverse(v: &[Felt]) -> Option<Vec<Felt>> {
    let mut prefix = Vec::with_capacity(v.len());
    let mut acc = Felt::ONE;
    for &x in v {
        if x.is_zero() {
            return None;
        }
        prefix.push(acc);
        acc = mul(acc, x);
    }
    let mut inv = acc.inv()?;
    let mut out = vec![Felt::ZERO; v.len()];
    for i in (0..v.len()).rev() {
        out[i] = mul(inv, prefix[i]);
        inv = mul(inv, v[i]);
    }
    Some(out)
}

/// [`batch_inverse`] over F_p^4.
pub fn batch_inverse_ext(v: &[Ext]) -> Option<Vec<Ext>> {
    let mut prefix = Vec::with_capacity(v.len());
    let mut acc = Ext::ONE;
    for &x in v {
        if x.is_zero() {
            return None;
        }
        prefix.push(acc);
        acc *= x;
    }
    let mut inv = acc.inv()?;
    let mut out = vec![Ext::ZERO; v.len()];
    for i in (0..v.len()).rev() {
        out[i] = inv * prefix[i];
        inv *= v[i];
    }
    Some(out)
}
