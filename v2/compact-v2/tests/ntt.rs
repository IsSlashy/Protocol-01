//! The prover's transforms (`ntt.rs`, feature `alloc`) against the defining
//! sums, written here without the transform.

#![cfg(feature = "alloc")]

use p01_compact_v2::domain::{GENERATOR, OMEGA_LDE, OMEGA_TRACE, SHIFT};
use p01_compact_v2::ntt::*;
use p01_compact_v2::params::{LDE_LOG2, TRACE_LEN_LOG2};
use p01_compact_v2::{Ext3, Felt};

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

/// f(shift·omega^i) for every i, one point at a time.
fn naive(coeffs: &[Felt], log_size: u32, shift: Felt) -> Vec<Felt> {
    let omega = root_of_unity(log_size);
    let mut out = Vec::new();
    let mut x = shift;
    for _ in 0..1usize << log_size {
        let mut acc = Felt::ZERO;
        let mut xp = Felt::ONE;
        for &c in coeffs {
            acc += c * xp;
            xp *= x;
        }
        out.push(acc);
        x *= omega;
    }
    out
}

#[test]
fn roots_of_unity_have_exact_orders_and_match_the_domain_constants() {
    for log in 0..=16u32 {
        let w = root_of_unity(log);
        assert_eq!(w.exp(1u64 << log), Felt::ONE, "log {log}");
        if log > 0 {
            assert_ne!(w.exp(1u64 << (log - 1)), Felt::ONE, "log {log}");
        }
    }
    assert_eq!(root_of_unity(LDE_LOG2), OMEGA_LDE);
    assert_eq!(root_of_unity(TRACE_LEN_LOG2), OMEGA_TRACE);
    assert_eq!(SHIFT, GENERATOR);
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
    let c: Vec<Ext3> = (0..64).map(|i| Ext3::new(felts(i, 1)[0], felts(i + 100, 1)[0], felts(i + 200, 1)[0])).collect();
    let ev = coset_evaluate_ext(&c, 8, SHIFT);
    let omega = root_of_unity(8);
    let mut x = SHIFT;
    for (i, v) in ev.iter().enumerate() {
        let want = c.iter().rev().fold(Ext3::ZERO, |acc, k| acc.mul_base(x) + *k);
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
    let e: Vec<Ext3> = v.as_chunks::<3>().0.iter().map(|w| Ext3::new(w[0], w[1], w[2])).collect();
    let einv = batch_inverse_ext(&e).unwrap();
    for (a, b) in e.iter().zip(einv.iter()) {
        assert_eq!(*a * *b, Ext3::ONE);
    }
    assert!(batch_inverse(&[]).unwrap().is_empty());
}
