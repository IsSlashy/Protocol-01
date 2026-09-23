//! x^3 - x - 1 is irreducible over F_p (by computation), and the crate agrees
//! with two independent implementations: the Python reference in
//! `reference/ext3_ref.py` (vectors in `py_vectors.rs`) and the constants
//! published in winterfell (`math/src/field/f64/mod.rs`, "computed using SageMath").

mod common;
#[allow(dead_code, clippy::type_complexity)]
#[path = "data/py_vectors.rs"]
mod py_vectors;

use common::*;
use p01_ext3::{irreducible, Ext3, FROBENIUS_X_2P, FROBENIUS_X_P, MODULUS};
use py_vectors::*;

/// From https://raw.githubusercontent.com/facebook/winterfell/main/math/src/field/f64/mod.rs
/// (sha256 of the fetched file logged in logs/wp3/published/).
const WINTERFELL_X_P: [u64; 3] = [10615703402128488253, 10050274602728160328, 11746561000929144102];
const WINTERFELL_X_2P: [u64; 3] = [6700183068485440220, 14531223735771536287, 8396469466686423992];

/// Deterministic Miller-Rabin (bases 2..37 suffice below 3.3e24).
fn is_prime_u64(n: u64) -> bool {
    let mulm = |a: u64, b: u64| ((a as u128 * b as u128) % n as u128) as u64;
    let powm = |mut b: u64, mut e: u64| {
        let mut r = 1u64;
        while e > 0 {
            if e & 1 == 1 {
                r = mulm(r, b);
            }
            b = mulm(b, b);
            e >>= 1;
        }
        r
    };
    let (mut d, mut s) = (n - 1, 0);
    while d % 2 == 0 {
        d /= 2;
        s += 1;
    }
    'outer: for a in [2u64, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37] {
        let mut x = powm(a, d);
        if x == 1 || x == n - 1 {
            continue;
        }
        for _ in 1..s {
            x = mulm(x, x);
            if x == n - 1 {
                continue 'outer;
            }
        }
        return false;
    }
    true
}

#[test]
fn the_base_modulus_is_prime() {
    // The irreducibility argument needs F_p to be a field.
    assert!(is_prime_u64(MODULUS));
    assert!(!is_prime_u64(MODULUS - 2));
}

#[test]
fn modulus_is_irreducible_by_computation() {
    let r = irreducible::check();
    // gcd(x^p - x, f) = 1: no root in F_p, and a reducible cubic has a root.
    assert_eq!(r.gcd_degree, 0, "gcd(x^p - x, x^3 - x - 1) must be a constant");
    // Rabin's second condition for n = 3: f | x^(p^3) - x.
    assert!(r.x_pow_p3_is_x);
    assert!(r.irreducible);
    assert!(irreducible::is_modulus_irreducible());
}

#[test]
fn modulus_poly_is_the_ring_relation() {
    // Ties the irreducibility proof to the ring: the polynomial that
    // `irreducible::check` runs its gcd on must be exactly the relation Ext3
    // reduces by, i.e. X^3 + f2 X^2 + f1 X + f0 == 0 in Ext3 with X = Ext3::X.
    // (Round 2: changing MODULUS_POLY to x^3 - x + 1 survived every test, because
    // the gcd runs on its own constant with its own mulmod.)
    let f = irreducible::MODULUS_POLY;
    assert_eq!(f[3], 1, "monic");
    let c = |v: u64| Ext3::from_canonical_u64s([v, 0, 0]).expect("canonical coefficient");
    let x = Ext3::X;
    let rel = x * x * x + c(f[2]) * x * x + c(f[1]) * x + c(f[0]);
    assert_eq!(rel, Ext3::ZERO, "MODULUS_POLY is not the relation Ext3 reduces by");
    // and no other monic cubic with the same x^2 and x coefficients is: X^3 has
    // no base-field part other than the one fixed by f0.
    let other = x * x * x + c(f[2]) * x * x + c(f[1]) * x + c((f[0] + 2) % MODULUS);
    assert_ne!(other, Ext3::ZERO);
}

#[test]
fn a_reducible_cubic_is_detected() {
    // Controls: the same gcd code must count the roots of reducible cubics exactly.
    // x^3 - x = x(x-1)(x+1): three roots.
    assert_eq!(irreducible::gcd_degree_with_x_p_minus_x(&[0, MODULUS - 1, 0, 1]), 3);
    // (x-1)(x-2)(x-3) = x^3 - 6x^2 + 11x - 6: three roots, none of them 0
    // (so gcd(x^p, f) = 1 would wrongly call it irreducible).
    assert_eq!(irreducible::gcd_degree_with_x_p_minus_x(&[MODULUS - 6, 11, MODULUS - 6, 1]), 3);
    // (x-1)(x^2-7) = x^3 - x^2 - 7x + 7, with 7 a non-residue mod p (7 generates
    // the multiplicative group of Goldilocks): exactly one root.
    assert_eq!(irreducible::gcd_degree_with_x_p_minus_x(&[7, MODULUS - 7, MODULUS - 1, 1]), 1);
    // x^3 - 2 over Goldilocks: 3 | p - 1, so cube roots of 2 may or may not exist;
    // just assert the function is total and returns a degree in 0..=3.
    assert!(irreducible::gcd_degree_with_x_p_minus_x(&[MODULUS - 2, 0, 0, 1]) <= 3);
}

#[test]
fn frobenius_constants_match_python_and_winterfell() {
    assert_eq!(FROBENIUS_X_P, PY_X_P);
    assert_eq!(FROBENIUS_X_2P, PY_X_2P);
    assert_eq!(FROBENIUS_X_P, WINTERFELL_X_P);
    assert_eq!(FROBENIUS_X_2P, WINTERFELL_X_2P);
    assert_eq!(Ext3::X.frobenius().to_u64s(), PY_X_P);
    assert_eq!(Ext3::X.square().frobenius().to_u64s(), PY_X_2P);
    assert_eq!(Ext3::X.frobenius2().to_u64s(), PY_X_P2);
    assert_eq!(Ext3::X.square().frobenius2().to_u64s(), PY_X_2P2);
    // and they are x^p computed by exponentiation
    assert_eq!(Ext3::X.exp_u64(MODULUS).to_u64s(), PY_X_P);
}

#[test]
fn python_vectors() {
    assert!(PY_ROWS.len() >= 32);
    for (i, &(a, b, prod, sq, inv, fr, pw, hex)) in PY_ROWS.iter().enumerate() {
        let (ea, eb) = (e(a), e(b));
        assert_eq!((ea * eb).to_u64s(), prod, "row {i} mul");
        assert_eq!(ea.square().to_u64s(), sq, "row {i} square");
        match ea.inv() {
            None => assert_eq!(a, [0, 0, 0], "row {i}: only zero lacks an inverse"),
            Some(x) => assert_eq!(x.to_u64s(), inv, "row {i} inv"),
        }
        assert_eq!(ea.frobenius().to_u64s(), fr, "row {i} frobenius");
        assert_eq!(ea.exp_limbs(&PY_EXP_LIMBS).to_u64s(), pw, "row {i} exp");
        let bytes = ea.to_bytes();
        let hex_rs: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex_rs, hex, "row {i} bytes");
    }
}
