//! Computational proof that f(x) = x^3 - x - 1 is irreducible over F_p.
//!
//! Argument. A polynomial of degree 3 that factors over F_p has a factor of
//! degree 1, i.e. a root in F_p. The roots of f in F_p are exactly the roots
//! of gcd(x^p - x, f), because x^p - x = prod_{a in F_p} (x - a). So
//!
//!   f irreducible  <=>  gcd(x^p - x mod f, f) is a nonzero constant.
//!
//! `check()` computes x^p mod f by square-and-multiply in the ring
//! F_p[x]/(f) (the `Ext3` multiplication is valid ring arithmetic whether or
//! not f is irreducible, so the argument is not circular), then runs Euclid's
//! algorithm over F_p on small fixed-size arrays. As a second, independent
//! condition it checks Rabin's other clause for n = 3, x^(p^3) ≡ x (mod f).
//!
//! The Python reference (`reference/ext3_ref.py`) repeats the gcd with integer
//! polynomial arithmetic and adds a discriminant cross-check: disc(f) = -23
//! is a square mod p (a non-square would force exactly one root).

use crate::ext3::Ext3;
use crate::felt::{Felt, MODULUS};

/// Result of the computation, for tests and the report.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Report {
    /// Degree of gcd(x^p - x mod f, f); 0 means no root in F_p.
    pub gcd_degree: usize,
    /// x^(p^3) mod f == x.
    pub x_pow_p3_is_x: bool,
    pub irreducible: bool,
}

/// f = x^3 - x - 1, coefficients low to high.
pub const MODULUS_POLY: [u64; 4] = [MODULUS - 1, MODULUS - 1, 0, 1];

pub fn check() -> Report {
    let gcd_degree = gcd_degree_with_x_p_minus_x(&MODULUS_POLY);
    let mut y = Ext3::X;
    let mut i = 0;
    while i < 3 {
        y = y.exp_u64(MODULUS);
        i += 1;
    }
    let x_pow_p3_is_x = y == Ext3::X;
    Report { gcd_degree, x_pow_p3_is_x, irreducible: gcd_degree == 0 && x_pow_p3_is_x }
}

pub fn is_modulus_irreducible() -> bool {
    check().irreducible
}

// ---------------------------------------------------------------- small polynomials

/// Polynomial of degree <= 3 over F_p, coefficients low to high.
type Poly = [Felt; 4];

fn degree(a: &Poly) -> Option<usize> {
    (0..4).rev().find(|&i| !a[i].is_zero())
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
        // wrong (a mutation run hung here when `mul` was broken).
        a[da] = Felt::ZERO;
    }
    a
}

/// x^p mod f computed in the quotient ring, as a polynomial of degree <= 2.
/// For a monic cubic f = x^3 + f2 x^2 + f1 x + f0 the ring multiply below
/// uses x^3 = -(f2 x^2 + f1 x + f0), so it works for any monic cubic, not just
/// the field modulus (needed by the reducible control in the tests).
fn x_pow_p_mod(f: &Poly) -> Poly {
    let mulmod = |a: Poly, b: Poly| -> Poly {
        let mut c = [Felt::ZERO; 7];
        for i in 0..4 {
            for j in 0..4 {
                if i + j < 7 {
                    c[i + j] = c[i + j].add(a[i].mul(b[j]));
                }
            }
        }
        // reduce degrees 6..3 using x^3 = -(f0 + f1 x + f2 x^2)
        for d in (3..7).rev() {
            let t = c[d];
            if t.is_zero() {
                continue;
            }
            c[d] = Felt::ZERO;
            for k in 0..3 {
                c[d - 3 + k] = c[d - 3 + k].sub(t.mul(f[k]));
            }
        }
        [c[0], c[1], c[2], Felt::ZERO]
    };
    let mut acc: Poly = [Felt::ONE, Felt::ZERO, Felt::ZERO, Felt::ZERO];
    let mut base: Poly = [Felt::ZERO, Felt::ONE, Felt::ZERO, Felt::ZERO];
    let mut e = MODULUS;
    while e > 0 {
        if e & 1 == 1 {
            acc = mulmod(acc, base);
        }
        base = mulmod(base, base);
        e >>= 1;
    }
    acc
}

/// Degree of gcd(x^p - x mod f, f) for a monic cubic f (coefficients low to high,
/// each < p). Returns 3 if x^p - x ≡ 0 mod f (f splits into distinct linear factors).
pub fn gcd_degree_with_x_p_minus_x(f: &[u64; 4]) -> usize {
    let fp: Poly = [
        Felt::from_u64_reduced(f[0]),
        Felt::from_u64_reduced(f[1]),
        Felt::from_u64_reduced(f[2]),
        Felt::from_u64_reduced(f[3]),
    ];
    assert!(fp[3] == Felt::ONE, "f must be a monic cubic");
    let mut g = x_pow_p_mod(&fp);
    g[1] = g[1].sub(Felt::ONE); // x^p - x
    let (mut a, mut b) = (fp, g);
    while degree(&b).is_some() {
        let r = poly_rem(a, &b);
        a = b;
        b = r;
    }
    degree(&a).expect("gcd of nonzero polynomials is nonzero")
}
