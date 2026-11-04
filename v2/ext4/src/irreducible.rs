//! Computational proof that f(x) = x^4 - 7 is irreducible over F_p, two ways.
//!
//! Route 1 (binomial criterion). Lidl and Niederreiter, Finite Fields (2nd ed.),
//! Theorem 3.75: for t >= 2 and a in F_q^*, x^t - a is irreducible over F_q iff
//! (i) every prime factor of t divides the order e of a but not (q - 1)/e, and
//! (ii) q = 1 (mod 4) when 4 | t. For t = 4 the only prime factor is 2, and
//! "2 | e and 2 does not divide (q - 1)/e" says exactly that (q - 1)/e is odd,
//! i.e. that a is not a square in F_q; by Euler's criterion that is
//! a^((q-1)/2) = -1. So x^4 - 7 is irreducible iff 7^((p-1)/2) = -1 and
//! p = 1 (mod 4).
//!
//! Route 2 (Rabin's test, n = 4, only prime divisor 2): f is irreducible iff
//! f divides x^(p^4) - x and gcd(x^(p^2) - x mod f, f) = 1. The second clause
//! rules out every factor of degree 1 or 2 (x^(p^2) - x is the product of the
//! monic irreducibles of degree 1 and 2); the first then forces a single
//! factor of degree 4.
//!
//! Supplement (asked by the lane brief): the Frobenius orbit of x in
//! F_p[x]/(f) has length exactly 4 (x^(p^k) != x for k = 1, 2, 3 and = x for
//! k = 4). This alone does not prove irreducibility (x^(p^2) != x does not
//! rule out a quadratic factor); it is reported and required in addition.
//!
//! The powers x^(p^k) are computed by square-and-multiply: once in `Ext4`
//! (whose multiply is valid ring arithmetic in F_p[x]/(x^4 - 7) whether or not
//! f is irreducible, so the argument is not circular), once with the generic
//! monic-quartic ring below, which also runs the reducible controls of the
//! tests. Euclid's algorithm runs over F_p on fixed-size arrays.
//!
//! The Python reference (`reference/ext4_ref.py`) repeats all of it with
//! integer polynomial arithmetic.

use crate::ext4::Ext4;
use p01_ext3::{Felt, MODULUS};

/// Result of the computation, for tests and the report.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Report {
    /// 7^((p-1)/2) = -1 (Euler's criterion: 7 is not a square mod p).
    pub seven_is_non_residue: bool,
    /// p = 1 (mod 4), condition (ii) of Theorem 3.75 for t = 4.
    pub p_is_1_mod_4: bool,
    /// Degree of gcd(x^p - x mod f, f); 0 means no root in F_p.
    pub gcd_degree_p: usize,
    /// Degree of gcd(x^(p^2) - x mod f, f); 0 means no factor of degree 1 or 2.
    pub gcd_degree_p2: usize,
    /// x^(p^4) mod f == x, computed in `Ext4`.
    pub x_pow_p4_is_x: bool,
    /// x^(p^4) mod f == x, computed in the generic quartic ring.
    pub x_pow_p4_is_x_generic: bool,
    /// Smallest k in 1..=4 with x^(p^k) = x in F_p[x]/(f), 0 if none.
    pub frobenius_orbit_of_x: usize,
    pub irreducible: bool,
}

/// f = x^4 - 7, coefficients low to high.
pub const MODULUS_POLY: [u64; 5] = [MODULUS - 7, 0, 0, 0, 1];

pub fn check() -> Report {
    let seven = Felt::from_u64_reduced(7);
    let seven_is_non_residue = seven.exp((MODULUS - 1) / 2).as_u64() == MODULUS - 1;
    let p_is_1_mod_4 = MODULUS % 4 == 1;
    let gcd_degree_p = gcd_degree_with_x_pk_minus_x(&MODULUS_POLY, 1);
    let gcd_degree_p2 = gcd_degree_with_x_pk_minus_x(&MODULUS_POLY, 2);
    let x_pow_p4_is_x_generic = x_pow_pk_is_x(&MODULUS_POLY, 4);

    // The orbit of x under a -> a^p, by exponentiation in Ext4.
    let mut y = Ext4::X;
    let mut orbit = 0;
    let mut k = 1;
    while k <= 4 {
        y = y.exp_u64(MODULUS);
        if orbit == 0 && y == Ext4::X {
            orbit = k;
        }
        k += 1;
    }
    let x_pow_p4_is_x = y == Ext4::X;

    let route1 = seven_is_non_residue && p_is_1_mod_4;
    let route2 = gcd_degree_p2 == 0 && x_pow_p4_is_x && x_pow_p4_is_x_generic;
    Report {
        seven_is_non_residue,
        p_is_1_mod_4,
        gcd_degree_p,
        gcd_degree_p2,
        x_pow_p4_is_x,
        x_pow_p4_is_x_generic,
        frobenius_orbit_of_x: orbit,
        irreducible: route1 && route2 && gcd_degree_p == 0 && orbit == 4,
    }
}

pub fn is_modulus_irreducible() -> bool {
    check().irreducible
}

// ---------------------------------------------------------------- small polynomials

/// Polynomial of degree <= 4 over F_p, coefficients low to high.
type Poly = [Felt; 5];

fn degree(a: &Poly) -> Option<usize> {
    (0..5).rev().find(|&i| !a[i].is_zero())
}

/// a mod b, for b != 0.
fn poly_rem(mut a: Poly, b: &Poly) -> Poly {
    let db = degree(b).expect("divisor is nonzero");
    let lead_inv = b[db].inv().expect("leading coefficient is nonzero");
    while let Some(da) = degree(&a) {
        if da < db {
            break;
        }
        let coef = a[da].mul(lead_inv);
        let shift = da - db;
        for i in 0..db {
            a[i + shift] = a[i + shift].sub(coef.mul(b[i]));
        }
        // The leading term cancels exactly; clearing it explicitly also bounds
        // the loop to deg(a) - deg(b) + 1 rounds even if the arithmetic were
        // wrong (an ext3 mutation run hung here when `mul` was broken).
        a[da] = Felt::ZERO;
    }
    a
}

fn to_poly(f: &[u64; 5]) -> Poly {
    let fp: Poly = [
        Felt::from_u64_reduced(f[0]),
        Felt::from_u64_reduced(f[1]),
        Felt::from_u64_reduced(f[2]),
        Felt::from_u64_reduced(f[3]),
        Felt::from_u64_reduced(f[4]),
    ];
    assert!(fp[4] == Felt::ONE, "f must be a monic quartic");
    fp
}

/// a·b mod f in F_p[x]/(f) for a monic quartic f, inputs and output of degree <= 3.
/// Uses x^4 = -(f0 + f1 x + f2 x^2 + f3 x^3), so it is valid for any monic
/// quartic, reducible or not (needed by the controls in the tests).
fn mulmod(a: &Poly, b: &Poly, f: &Poly) -> Poly {
    let mut c = [Felt::ZERO; 7];
    for i in 0..4 {
        for j in 0..4 {
            c[i + j] = c[i + j].add(a[i].mul(b[j]));
        }
    }
    for d in (4..7).rev() {
        let t = c[d];
        if t.is_zero() {
            continue;
        }
        c[d] = Felt::ZERO;
        for k in 0..4 {
            c[d - 4 + k] = c[d - 4 + k].sub(t.mul(f[k]));
        }
    }
    [c[0], c[1], c[2], c[3], Felt::ZERO]
}

/// x^(p^k) mod f, by k successive p-th powers (square-and-multiply).
fn x_pow_pk_mod(f: &Poly, k: u32) -> Poly {
    let mut y: Poly = [Felt::ZERO, Felt::ONE, Felt::ZERO, Felt::ZERO, Felt::ZERO];
    for _ in 0..k {
        let mut acc: Poly = [Felt::ONE, Felt::ZERO, Felt::ZERO, Felt::ZERO, Felt::ZERO];
        let mut base = y;
        let mut e = MODULUS;
        while e > 0 {
            if e & 1 == 1 {
                acc = mulmod(&acc, &base, f);
            }
            base = mulmod(&base, &base, f);
            e >>= 1;
        }
        y = acc;
    }
    y
}

/// x^(p^k) == x mod f, for a monic quartic f (coefficients low to high, each < p).
pub fn x_pow_pk_is_x(f: &[u64; 5], k: u32) -> bool {
    let fp = to_poly(f);
    x_pow_pk_mod(&fp, k) == [Felt::ZERO, Felt::ONE, Felt::ZERO, Felt::ZERO, Felt::ZERO]
}

/// Degree of gcd(x^(p^k) - x mod f, f) for a monic quartic f (coefficients low
/// to high, each < p). For k = 1 it counts the distinct roots of f in F_p; for
/// k = 2 the total degree of its distinct factors of degree 1 and 2. Returns 4
/// if f divides x^(p^k) - x.
pub fn gcd_degree_with_x_pk_minus_x(f: &[u64; 5], k: u32) -> usize {
    let fp = to_poly(f);
    let mut g = x_pow_pk_mod(&fp, k);
    g[1] = g[1].sub(Felt::ONE); // x^(p^k) - x
    let (mut a, mut b) = (fp, g);
    while degree(&b).is_some() {
        let r = poly_rem(a, &b);
        a = b;
        b = r;
    }
    degree(&a).expect("gcd of nonzero polynomials is nonzero")
}
