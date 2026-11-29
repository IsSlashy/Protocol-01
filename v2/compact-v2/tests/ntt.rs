//! The prover's transforms (`ntt.rs`, feature `alloc`) against the defining
//! sums, written here without the transform. The transforms do not depend on
//! the shape; the roots of unity of each shape, and the transform at each
//! shape's LDE size (spot-checked against the defining sum), do.

#![cfg(feature = "alloc")]

#[macro_use]
mod each_shape;

use each_shape::Expect;
use p01_compact_v2::domain::{GENERATOR, SHIFT};
use p01_compact_v2::ntt::*;
use p01_compact_v2::{Ext, Felt};

fn felts(seed: u64, len: usize) -> Vec<Felt> {
    let mut z = seed | 1;
    (0..len)
        .map(|_| {
            z ^= z << 13;
            z ^= z >> 7;
            z ^= z << 17;
            Felt::from_u64_reduced(z)
        })
        .collect()
}

/// f(x) for one point, by the defining sum.
fn naive_at(coeffs: &[Felt], x: Felt) -> Felt {
    let mut acc = Felt::ZERO;
    let mut xp = Felt::ONE;
    for &c in coeffs {
        acc += c * xp;
        xp *= x;
    }
    acc
}

/// f(shift·omega^i) for every i, one point at a time.
fn naive(coeffs: &[Felt], log_size: u32, shift: Felt) -> Vec<Felt> {
    let omega = root_of_unity(log_size);
    let mut out = Vec::new();
    let mut x = shift;
    for _ in 0..1usize << log_size {
        out.push(naive_at(coeffs, x));
        x *= omega;
    }
    out
}

shape_tests!(
    the_roots_of_unity_of_the_shape_have_exact_orders_and_match_its_domain,
    coset_evaluation_at_the_lde_size_of_the_shape_matches_the_defining_sum,
);

fn the_roots_of_unity_of_the_shape_have_exact_orders_and_match_its_domain<S: Expect>() {
    assert_eq!(root_of_unity(S::LDE_LOG2), S::OMEGA_LDE);
    assert_eq!(root_of_unity(S::TRACE_LEN_LOG2), S::OMEGA_TRACE);
    assert_eq!(1usize << S::LDE_LOG2, S::SPEC_LDE_SIZE);
    assert_eq!(1usize << S::TRACE_LEN_LOG2, S::SPEC_TRACE_LEN);
    assert_eq!(SHIFT, GENERATOR);
}

/// A polynomial of degree < n evaluated on the coset of size |D0| (the
/// prover's LDE), checked against the defining sum at 64 positions spread over
/// the domain, both halves included.
fn coset_evaluation_at_the_lde_size_of_the_shape_matches_the_defining_sum<S: Expect>() {
    let c = felts(0x1DE ^ S::LDE_LOG2 as u64, S::SPEC_TRACE_LEN);
    let ev = coset_evaluate(&c, S::LDE_LOG2, SHIFT);
    assert_eq!(ev.len(), S::SPEC_LDE_SIZE);
    let omega = root_of_unity(S::LDE_LOG2);
    let step = S::LDE_SIZE / 64;
    for p in (0..S::LDE_SIZE).step_by(step).chain([1, S::LDE_SIZE / 2 + 1, S::LDE_SIZE - 1]) {
        let x = SHIFT * omega.exp(p as u64);
        assert_eq!(ev[p], naive_at(&c, x), "position {p}");
    }
    // And interpolation gives the coefficients back, with zeros above n.
    let back = coset_interpolate(&ev, SHIFT);
    assert_eq!(&back[..S::TRACE_LEN], &c[..]);
    assert!(back[S::TRACE_LEN..].iter().all(|v| v.is_zero()));
}

#[test]
fn roots_of_unity_have_exact_orders() {
    for log in 0..=17u32 {
        let w = root_of_unity(log);
        assert_eq!(w.exp(1u64 << log), Felt::ONE, "log {log}");
        if log > 0 {
            assert_ne!(w.exp(1u64 << (log - 1)), Felt::ONE, "log {log}");
        }
    }
}

#[test]
fn coset_evaluation_matches_the_defining_sum() {
    let shifts = [Felt::ONE, SHIFT, Felt::from_u64_reduced(0x0123_4567_89AB_CDEF)];
    let mut cases = 0;
    for log in 0..=10u32 {
        let size = 1usize << log;
        for (s, &shift) in shifts.iter().enumerate() {
            for len in [0, 1, size / 2, size, size + 3] {
                let c = felts(((log as u64) << 40) ^ ((s as u64) << 32) ^ len as u64, len);
                assert_eq!(coset_evaluate(&c, log, shift), naive(&c, log, shift), "size {size}, len {len}, shift {s}");
                cases += 1;
            }
        }
    }
    assert_eq!(cases, 11 * 3 * 5);
}

#[test]
fn interpolation_inverts_evaluation() {
    for log in [0u32, 1, 5, 10, 12] {
        let n = 1usize << log;
        let c = felts(0xC0FFEE ^ log as u64, n);
        for shift in [Felt::ONE, SHIFT, SHIFT.exp(32)] {
            assert_eq!(coset_interpolate(&coset_evaluate(&c, log, shift), shift), c, "log {log}");
        }
        let mut a = c.clone();
        ntt(&mut a, root_of_unity(log));
        intt(&mut a, root_of_unity(log));
        assert_eq!(a, c);
    }
    // A low-degree polynomial interpolated from a larger domain has zero high
    // coefficients: the property the prover's degree checks rely on.
    let c = felts(7, 100);
    let ev = coset_evaluate(&c, 9, SHIFT);
    let back = coset_interpolate(&ev, SHIFT);
    assert_eq!(&back[..100], &c[..]);
    assert!(back[100..].iter().all(|v| v.is_zero()));
    // And a value changed on the domain gives full degree.
    let mut ev2 = ev.clone();
    ev2[17] += Felt::ONE;
    assert!(!coset_interpolate(&ev2, SHIFT)[511].is_zero());
}

#[test]
fn extension_transforms_work_coordinate_by_coordinate() {
    let c: Vec<Ext> =
        (0..64).map(|i| Ext::new(felts(i, 1)[0], felts(i + 100, 1)[0], felts(i + 200, 1)[0], felts(i + 300, 1)[0])).collect();
    let ev = coset_evaluate_ext(&c, 8, SHIFT);
    let omega = root_of_unity(8);
    let mut x = SHIFT;
    for (i, v) in ev.iter().enumerate() {
        let want = c.iter().rev().fold(Ext::ZERO, |acc, k| acc.mul_base(x) + *k);
        assert_eq!(*v, want, "point {i}");
        x *= omega;
    }
    let back = coset_interpolate_ext(&ev, SHIFT);
    assert_eq!(&back[..64], &c[..]);
    assert!(back[64..].iter().all(|v| v.is_zero()));
    assert_eq!(join_ext(&split_ext(&c)), c);
}

#[test]
fn batch_inversion_matches_one_by_one_and_refuses_zero() {
    let v = felts(99, 257);
    let inv = batch_inverse(&v).unwrap();
    for (a, b) in v.iter().zip(inv.iter()) {
        assert_eq!(*a * *b, Felt::ONE);
    }
    let mut z = v.clone();
    z[100] = Felt::ZERO;
    assert!(batch_inverse(&z).is_none());
    let e: Vec<Ext> = v.as_chunks::<4>().0.iter().map(|w| Ext::new(w[0], w[1], w[2], w[3])).collect();
    let einv = batch_inverse_ext(&e).unwrap();
    for (a, b) in e.iter().zip(einv.iter()) {
        assert_eq!(*a * *b, Ext::ONE);
    }
    assert!(batch_inverse(&[]).unwrap().is_empty());
}

/// The products of the prover's hot loops (`wide_mul`, its 32-bit form
/// `wide_mul_split` that wasm32 uses, `mul`, `mul_base`, `WideSum`) against
/// the 128-bit product and `Felt::mul`, on the edges of u64 and of F_p and on
/// pseudo-random words (lane prover, decision D13).
#[test]
fn the_split_product_is_the_128_bit_product() {
    let p = p01_compact_v2::MODULUS;
    let mut words = vec![0, 1, 2, 0xFFFF_FFFF, 1 << 32, (1 << 32) + 1, p - 2, p - 1, p, p + 1, u64::MAX - 1, u64::MAX];
    let mut z = 0x9e37_79b9_7f4a_7c15u64;
    for _ in 0..2000 {
        z ^= z << 13;
        z ^= z >> 7;
        z ^= z << 17;
        words.push(z);
    }
    for &a in &words {
        for &b in words.iter().step_by(7) {
            let want = (a as u128) * (b as u128);
            assert_eq!(wide_mul_split(a, b), want, "{a:#x} * {b:#x}");
            assert_eq!(wide_mul(a, b), want, "{a:#x} * {b:#x}");
            let (fa, fb) = (Felt::from_u64_reduced(a), Felt::from_u64_reduced(b));
            assert_eq!(mul(fa, fb), fa * fb);
        }
    }
    let f = felts(7, 64);
    let mut acc = WideSum::ZERO;
    let mut want = Felt::ZERO;
    for w in f.chunks_exact(2) {
        acc.add_prod(w[0], w[1]);
        want += w[0] * w[1];
        let e = Ext::new(w[0], w[1], w[1], w[0]);
        assert_eq!(mul_base(e, w[1]), e.mul_base(w[1]));
    }
    assert_eq!(acc.reduce(), want);
}
