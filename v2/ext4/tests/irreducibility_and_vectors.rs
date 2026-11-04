//! x^4 - 7 is irreducible over F_p (two proofs by computation, the Frobenius
//! orbit of x, reducible controls), and the crate agrees with two independent
//! sources: the Python reference in `reference/ext4_ref.py` (vectors in
//! `py_vectors.rs`) and the constants published in plonky2
//! (`field/src/goldilocks_extensions.rs`, `impl Extendable<4> for GoldilocksField`).

mod common;
#[allow(dead_code, clippy::type_complexity)]
#[path = "data/py_vectors.rs"]
mod py_vectors;

use common::*;
use p01_ext4::{irreducible, Ext4, Felt, FROBENIUS_GAMMA, FROBENIUS_X_P, MODULUS, W};
use py_vectors::*;

/// From https://raw.githubusercontent.com/0xPolygonZero/plonky2/main/field/src/goldilocks_extensions.rs
/// fetched 2026-11-04 (sha256 856c3d155d74346ed6e50c6e24cdfe729866a47eac78c93d1defbebf31211464,
/// copy in the ext4 lane's logs/published/): `const W: Self = Self(7);` and
/// `// DTH_ROOT = W^((ORDER - 1)/4)  const DTH_ROOT: Self = Self(281474976710656);`.
const PLONKY2_W: u64 = 7;
const PLONKY2_DTH_ROOT: u64 = 281474976710656;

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

/// a^((p-1)/2) mod p with u128 arithmetic, independent of `Felt`.
fn euler(a: u64) -> u64 {
    let p = MODULUS as u128;
    let (mut b, mut e, mut r) = (a as u128 % p, (MODULUS - 1) / 2, 1u128);
    while e > 0 {
        if e & 1 == 1 {
            r = r * b % p;
        }
        b = b * b % p;
        e >>= 1;
    }
    r as u64
}

#[test]
fn the_base_modulus_is_prime() {
    // Both irreducibility arguments need F_p to be a field.
    assert!(is_prime_u64(MODULUS));
    assert!(!is_prime_u64(MODULUS - 2));
}

#[test]
fn proof_1_seven_is_a_non_residue_and_p_is_1_mod_4() {
    // Lidl-Niederreiter Thm 3.75 for t = 4: x^4 - a irreducible iff a is a
    // non-square and p = 1 (mod 4).
    assert_eq!(euler(W), MODULUS - 1, "7 must be a quadratic non-residue mod p");
    assert_eq!(MODULUS % 4, 1);
    // The criterion is sharp: it calls x^4 - a irreducible for the non-squares
    // and reducible for the squares; check it agrees with the gcd test below.
    for a in [2u64, 3, 5, 7, 11, 49] {
        let non_residue = euler(a) == MODULUS - 1;
        let f = [MODULUS - a, 0, 0, 0, 1];
        let gcd2 = irreducible::gcd_degree_with_x_pk_minus_x(&f, 2);
        assert_eq!(non_residue, gcd2 == 0, "x^4 - {a}: Euler says {non_residue}, gcd degree {gcd2}");
    }
    let r = irreducible::check();
    assert!(r.seven_is_non_residue);
    assert!(r.p_is_1_mod_4);
}

#[test]
fn proof_2_rabin_test_and_the_frobenius_orbit_of_x() {
    let r = irreducible::check();
    assert_eq!(r.gcd_degree_p, 0, "gcd(x^p - x, x^4 - 7) must be a constant: no root");
    assert_eq!(r.gcd_degree_p2, 0, "gcd(x^(p^2) - x, x^4 - 7) must be a constant: no quadratic factor");
    assert!(r.x_pow_p4_is_x, "x^4 - 7 must divide x^(p^4) - x (Ext4 ring)");
    assert!(r.x_pow_p4_is_x_generic, "x^4 - 7 must divide x^(p^4) - x (generic ring)");
    assert_eq!(r.frobenius_orbit_of_x, 4, "the orbit of x under Frobenius has length exactly 4");
    assert!(r.irreducible);
    assert!(irreducible::is_modulus_irreducible());
    // The orbit itself: x, gamma x, -x, -gamma x, then x again, all distinct.
    let mut y = Ext4::X;
    let mut seen = vec![y];
    for k in 1..=4 {
        y = y.exp_u64(MODULUS);
        if k < 4 {
            assert!(!seen.contains(&y), "orbit repeats at k = {k}");
            seen.push(y);
        }
    }
    assert_eq!(y, Ext4::X);
    let g = Felt::from_canonical(FROBENIUS_GAMMA).unwrap();
    assert_eq!(seen[1], Ext4::new(Felt::ZERO, g, Felt::ZERO, Felt::ZERO));
    assert_eq!(seen[2], -Ext4::X);
    assert_eq!(seen[3], Ext4::new(Felt::ZERO, g.neg(), Felt::ZERO, Felt::ZERO));
}

#[test]
fn modulus_poly_is_the_ring_relation() {
    // Ties both proofs to the ring: the polynomial the gcd runs on must be the
    // relation Ext4 reduces by: X^4 + f3 X^3 + f2 X^2 + f1 X + f0 == 0 with X = Ext4::X.
    let f = irreducible::MODULUS_POLY;
    assert_eq!(f[4], 1, "monic");
    let c = |v: u64| Ext4::from_canonical_u64s([v, 0, 0, 0]).expect("canonical coefficient");
    let x = Ext4::X;
    let rel = x * x * x * x + c(f[3]) * x * x * x + c(f[2]) * x * x + c(f[1]) * x + c(f[0]);
    assert_eq!(rel, Ext4::ZERO, "MODULUS_POLY is not the relation Ext4 reduces by");
    let other = x * x * x * x + c(f[3]) * x * x * x + c(f[2]) * x * x + c(f[1]) * x + c((f[0] + 2) % MODULUS);
    assert_ne!(other, Ext4::ZERO);
    assert_eq!(f, [MODULUS - W, 0, 0, 0, 1]);
}

#[test]
fn reducible_quartics_are_detected() {
    // Controls: the same gcd code must see every factor of degree 1 and 2.
    let g = irreducible::gcd_degree_with_x_pk_minus_x;
    // x^4 - 1 splits (4 | p - 1): four roots.
    assert_eq!(g(&[MODULUS - 1, 0, 0, 0, 1], 1), 4);
    // x^4 - 2: 2 is a 4th power mod p (p = 1 mod 8): four roots.
    assert_eq!(g(&[MODULUS - 2, 0, 0, 0, 1], 1), 4);
    // x^4 - 49 = (x^2 - 7)(x^2 + 7): NO root, two irreducible quadratics. A test
    // that only looked for roots (gcd with x^p - x) would call it irreducible.
    assert_eq!(g(&[MODULUS - 49, 0, 0, 0, 1], 1), 0);
    assert_eq!(g(&[MODULUS - 49, 0, 0, 0, 1], 2), 4);
    assert!(!irreducible::x_pow_pk_is_x(&[MODULUS - 49, 0, 0, 0, 1], 1));
    // x^4 - 3: 3 is a square but not a 4th power: the same shape.
    assert_eq!(g(&[MODULUS - 3, 0, 0, 0, 1], 1), 0);
    assert_eq!(g(&[MODULUS - 3, 0, 0, 0, 1], 2), 4);
    // (x - 1)(x - 2)(x^2 - 7) = x^4 - 3x^3 - 5x^2 + 21x - 14: two roots and one
    // irreducible quadratic.
    let mixed = [MODULUS - 14, 21, MODULUS - 5, MODULUS - 3, 1];
    assert_eq!(g(&mixed, 1), 2);
    assert_eq!(g(&mixed, 2), 4);
    // Positive controls: -7 and 11 are non-squares, so x^4 + 7 and x^4 - 11 are
    // irreducible (Thm 3.75), and the gcd test agrees.
    assert_eq!(g(&[7, 0, 0, 0, 1], 2), 0);
    assert_eq!(g(&[MODULUS - 11, 0, 0, 0, 1], 2), 0);
    assert!(irreducible::x_pow_pk_is_x(&[MODULUS - 11, 0, 0, 0, 1], 4));
}

#[test]
fn frobenius_constant_matches_python_and_plonky2() {
    assert_eq!(FROBENIUS_GAMMA, PY_GAMMA);
    assert_eq!(FROBENIUS_GAMMA, PLONKY2_DTH_ROOT);
    assert_eq!(W, PLONKY2_W);
    assert_eq!(FROBENIUS_X_P, PY_X_P);
    assert_eq!(Ext4::X.frobenius().to_u64s(), PY_X_P);
    assert_eq!(Ext4::X.frobenius2().to_u64s(), PY_X_P2);
    assert_eq!(Ext4::X.frobenius3().to_u64s(), PY_X_P3);
    // and x^p computed by exponentiation
    assert_eq!(Ext4::X.exp_u64(MODULUS).to_u64s(), PY_X_P);
}

#[test]
fn python_vectors() {
    assert!(PY_ROWS.len() >= 32);
    for (i, &(a, b, prod, sq, inv, fr, pw, hex)) in PY_ROWS.iter().enumerate() {
        let (ea, eb) = (e(a), e(b));
        assert_eq!((ea * eb).to_u64s(), prod, "row {i} mul");
        assert_eq!(ea.mul_schoolbook(eb).to_u64s(), prod, "row {i} mul_schoolbook");
        assert_eq!(ea.mul_karatsuba(eb).to_u64s(), prod, "row {i} mul_karatsuba");
        assert_eq!(ea.mul_wide(eb).to_u64s(), prod, "row {i} mul_wide");
        assert_eq!(ea.square().to_u64s(), sq, "row {i} square");
        assert_eq!(ea.square_wide().to_u64s(), sq, "row {i} square_wide");
        match ea.inv() {
            None => assert_eq!(a, [0, 0, 0, 0], "row {i}: only zero lacks an inverse"),
            Some(x) => assert_eq!(x.to_u64s(), inv, "row {i} inv"),
        }
        assert_eq!(ea.frobenius().to_u64s(), fr, "row {i} frobenius");
        assert_eq!(ea.exp_limbs(&PY_EXP_LIMBS).to_u64s(), pw, "row {i} exp");
        let bytes = ea.to_bytes();
        let hex_rs: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex_rs, hex, "row {i} bytes");
    }
}
