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
use p01_ext3::{Ext3, Felt, MODULUS};

/// A generator of the subgroup of order 2^log_n: 7 generates F_p^*, so
/// 7^((p-1)/2^log_n) has order exactly 2^log_n (log_n <= 32).
pub fn root_of_unity(log_n: u32) -> Felt {
    assert!(log_n <= 32, "F_p^* has no subgroup of order 2^{log_n}");
    GENERATOR.exp((MODULUS - 1) >> log_n)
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
        w *= omega;
    }
    let mut len = 2;
    while len <= n {
        let half = len / 2;
        // A butterfly of span `len` needs the len-th root omega^(n/len).
        let stride = n / len;
        for start in (0..n).step_by(len) {
            for k in 0..half {
                let t = twiddles[k * stride] * a[start + k + half];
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
        *v *= n_inv;
    }
}

/// The values of the polynomial with coefficients `coeffs` (ascending) on the
/// coset shift·<omega> of size 2^log_size, in natural order (out[i] is the
/// point shift·omega^i). A coefficient vector longer than the domain wraps
/// (j mod size), which is still exact because omega^size = 1.
pub fn coset_evaluate(coeffs: &[Felt], log_size: u32, shift: Felt) -> Vec<Felt> {
    let n = 1usize << log_size;
    let mut a = vec![Felt::ZERO; n];
    let mut p = Felt::ONE;
    for (j, &c) in coeffs.iter().enumerate() {
        a[j & (n - 1)] += c * p;
        p *= shift;
    }
    ntt(&mut a, root_of_unity(log_size));
    a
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
        *c *= p;
        p *= s_inv;
    }
    a
}

/// The three base-field coordinate vectors of a vector of F_p^3 elements.
pub fn split_ext(v: &[Ext3]) -> [Vec<Felt>; 3] {
    core::array::from_fn(|k| v.iter().map(|e| e.coeffs()[k]).collect())
}

/// The inverse of [`split_ext`].
pub fn join_ext(parts: &[Vec<Felt>; 3]) -> Vec<Ext3> {
    parts[0]
        .iter()
        .zip(parts[1].iter())
        .zip(parts[2].iter())
        .map(|((a, b), c)| Ext3::new(*a, *b, *c))
        .collect()
}

/// [`coset_evaluate`] for a polynomial with F_p^3 coefficients: the transform
/// is F_p-linear, so each coordinate is transformed on its own.
pub fn coset_evaluate_ext(coeffs: &[Ext3], log_size: u32, shift: Felt) -> Vec<Ext3> {
    let parts = split_ext(coeffs);
    join_ext(&parts.map(|c| coset_evaluate(&c, log_size, shift)))
}

/// [`coset_interpolate`] for F_p^3 values, coordinate by coordinate.
pub fn coset_interpolate_ext(evals: &[Ext3], shift: Felt) -> Vec<Ext3> {
    let parts = split_ext(evals);
    join_ext(&parts.map(|c| coset_interpolate(&c, shift)))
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
        acc *= x;
    }
    let mut inv = acc.inv()?;
    let mut out = vec![Felt::ZERO; v.len()];
    for i in (0..v.len()).rev() {
        out[i] = inv * prefix[i];
        inv *= v[i];
    }
    Some(out)
}

/// [`batch_inverse`] over F_p^3.
pub fn batch_inverse_ext(v: &[Ext3]) -> Option<Vec<Ext3>> {
    let mut prefix = Vec::with_capacity(v.len());
    let mut acc = Ext3::ONE;
    for &x in v {
        if x.is_zero() {
            return None;
        }
        prefix.push(acc);
        acc *= x;
    }
    let mut inv = acc.inv()?;
    let mut out = vec![Ext3::ZERO; v.len()];
    for i in (0..v.len()).rev() {
        out[i] = inv * prefix[i];
        inv *= v[i];
    }
    Some(out)
}
