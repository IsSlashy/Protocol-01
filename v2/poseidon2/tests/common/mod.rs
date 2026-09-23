//! Test-only helpers, deliberately independent of the crate's field code: plain u128 `%`
//! arithmetic, dense matrices, Faddeev-LeVerrier characteristic polynomials, Rabin's
//! irreducibility test, and a port of the Horizen Labs Grain LFSR.
#![allow(dead_code)]

pub const P: u64 = 0xFFFF_FFFF_0000_0001;
pub const T: usize = 12;

pub fn m(a: u64, b: u64) -> u64 {
    ((a as u128 * b as u128) % P as u128) as u64
}
pub fn ad(a: u64, b: u64) -> u64 {
    ((a as u128 + b as u128) % P as u128) as u64
}
pub fn sb(a: u64, b: u64) -> u64 {
    ((a as u128 + P as u128 - (b % P) as u128) % P as u128) as u64
}
pub fn pw(mut b: u64, mut e: u64) -> u64 {
    let mut r = 1u64;
    b %= P;
    while e > 0 {
        if e & 1 == 1 {
            r = m(r, b);
        }
        b = m(b, b);
        e >>= 1;
    }
    r
}
pub fn inv(a: u64) -> u64 {
    assert!(a % P != 0);
    pw(a, P - 2)
}

pub type Mat = Vec<Vec<u64>>;

pub fn mat_mul(a: &Mat, b: &Mat) -> Mat {
    let n = a.len();
    let k = b[0].len();
    let mut r = vec![vec![0u64; k]; n];
    for i in 0..n {
        for j in 0..k {
            let mut acc = 0u64;
            for l in 0..b.len() {
                acc = ad(acc, m(a[i][l], b[l][j]));
            }
            r[i][j] = acc;
        }
    }
    r
}

pub fn mat_vec(a: &Mat, v: &[u64]) -> Vec<u64> {
    a.iter().map(|row| row.iter().zip(v).fold(0, |acc, (&x, &y)| ad(acc, m(x, y)))).collect()
}

pub fn det(a: &Mat) -> u64 {
    let mut a = a.clone();
    let n = a.len();
    let mut d = 1u64;
    for c in 0..n {
        let Some(piv) = (c..n).find(|&i| a[i][c] != 0) else { return 0 };
        if piv != c {
            a.swap(piv, c);
            d = sb(0, d);
        }
        d = m(d, a[c][c]);
        let iv = inv(a[c][c]);
        for i in c + 1..n {
            if a[i][c] != 0 {
                let f = m(a[i][c], iv);
                for j in 0..n {
                    let t = m(f, a[c][j]);
                    a[i][j] = sb(a[i][j], t);
                }
            }
        }
    }
    d
}

pub fn rank(rows: &Mat) -> usize {
    let mut a = rows.clone();
    if a.is_empty() {
        return 0;
    }
    let ncol = a[0].len();
    let mut rk = 0;
    for c in 0..ncol {
        let Some(piv) = (rk..a.len()).find(|&i| a[i][c] != 0) else { continue };
        a.swap(rk, piv);
        let iv = inv(a[rk][c]);
        for j in 0..ncol {
            a[rk][j] = m(a[rk][j], iv);
        }
        for i in 0..a.len() {
            if i != rk && a[i][c] != 0 {
                let f = a[i][c];
                for j in 0..ncol {
                    let t = m(f, a[rk][j]);
                    a[i][j] = sb(a[i][j], t);
                }
            }
        }
        rk += 1;
    }
    rk
}

/// Characteristic polynomial (low -> high coefficients, monic), Faddeev-LeVerrier.
pub fn charpoly(a: &Mat) -> Vec<u64> {
    let n = a.len();
    let mut c = vec![0u64; n + 1];
    c[n] = 1;
    let mut mk: Mat = vec![vec![0; n]; n];
    for k in 1..=n {
        let am = mat_mul(a, &mk);
        mk = (0..n)
            .map(|i| (0..n).map(|j| if i == j { ad(am[i][j], c[n - k + 1]) } else { am[i][j] }).collect())
            .collect();
        let amk = mat_mul(a, &mk);
        let tr = (0..n).fold(0, |acc, i| ad(acc, amk[i][i]));
        c[n - k] = sb(0, m(tr, inv(k as u64)));
    }
    c
}

fn trim(mut a: Vec<u64>) -> Vec<u64> {
    while a.len() > 1 && *a.last().unwrap() == 0 {
        a.pop();
    }
    a
}

pub fn poly_mod(a: &[u64], f: &[u64]) -> Vec<u64> {
    let mut a = a.to_vec();
    let df = f.len() - 1;
    let ilc = inv(f[df]);
    while a.len() > df {
        let lead = *a.last().unwrap();
        if lead != 0 {
            let coef = m(lead, ilc);
            let shift = a.len() - 1 - df;
            for i in 0..=df {
                a[shift + i] = sb(a[shift + i], m(coef, f[i]));
            }
        }
        a.pop();
    }
    if a.is_empty() {
        a.push(0);
    }
    trim(a)
}

pub fn poly_mulmod(a: &[u64], b: &[u64], f: &[u64]) -> Vec<u64> {
    let mut r = vec![0u64; a.len() + b.len() - 1];
    for (i, &x) in a.iter().enumerate() {
        if x != 0 {
            for (j, &y) in b.iter().enumerate() {
                r[i + j] = ad(r[i + j], m(x, y));
            }
        }
    }
    poly_mod(&r, f)
}

pub fn poly_powmod(base: &[u64], mut e: u64, f: &[u64]) -> Vec<u64> {
    let mut r = vec![1u64];
    let mut b = poly_mod(base, f);
    while e > 0 {
        if e & 1 == 1 {
            r = poly_mulmod(&r, &b, f);
        }
        b = poly_mulmod(&b, &b, f);
        e >>= 1;
    }
    r
}

fn poly_sub(a: &[u64], b: &[u64]) -> Vec<u64> {
    let n = a.len().max(b.len());
    trim((0..n).map(|i| sb(*a.get(i).unwrap_or(&0), *b.get(i).unwrap_or(&0))).collect())
}

fn poly_gcd(a: &[u64], b: &[u64]) -> Vec<u64> {
    let (mut a, mut b) = (trim(a.to_vec()), trim(b.to_vec()));
    while !(b.len() == 1 && b[0] == 0) {
        let r = poly_mod(&a, &b);
        a = b;
        b = r;
    }
    a
}

/// Rabin: monic f of degree n is irreducible iff x^(p^n) = x mod f and
/// gcd(x^(p^(n/q)) - x, f) = 1 for every prime q | n.
pub fn is_irreducible(f: &[u64]) -> bool {
    let n = f.len() - 1;
    let x = vec![0u64, 1];
    let mut frob = vec![x.clone()];
    let mut cur = x.clone();
    for _ in 0..n {
        cur = poly_powmod(&cur, P, f);
        frob.push(cur.clone());
    }
    if poly_sub(&frob[n], &x) != vec![0] {
        return false;
    }
    for q in (2..=n).filter(|&q| n % q == 0 && (2..q).all(|r| q % r != 0)) {
        let g = poly_gcd(f, &poly_sub(&frob[n / q], &x));
        if g.len() > 1 {
            return false;
        }
    }
    true
}

pub fn internal_matrix(diag_m_1: &[u64; 12]) -> Mat {
    (0..T).map(|i| (0..T).map(|j| if i == j { ad(diag_m_1[i], 1) } else { 1 }).collect()).collect()
}

pub const M4: [[u64; 4]; 4] = [[5, 7, 1, 3], [4, 6, 1, 1], [1, 3, 5, 7], [1, 1, 4, 6]];

pub fn external_matrix() -> Mat {
    let mut me = vec![vec![0u64; T]; T];
    for bi in 0..3 {
        for bj in 0..3 {
            let f = if bi == bj { 2 } else { 1 };
            for i in 0..4 {
                for j in 0..4 {
                    me[4 * bi + i][4 * bj + j] = f * M4[i][j];
                }
            }
        }
    }
    me
}

/// HL `check_minpoly_condition`: minpoly(M^k) of degree t and irreducible for k = 1..=2t.
/// Returns the smallest failing k, if any.
pub fn minpoly_condition(mi: &Mat) -> Option<usize> {
    let mut mk = mi.clone();
    for k in 1..=2 * T {
        if !is_irreducible(&charpoly(&mk)) {
            return Some(k);
        }
        mk = mat_mul(mi, &mk);
    }
    None
}

/// Port of the Grain LFSR in `poseidon2_rust_params.sage` (HL commit 055bde3f).
pub struct Grain {
    s: std::collections::VecDeque<u8>,
}

impl Grain {
    pub fn new(field: u32, sbox: u32, n: u32, t: u32, r_f: u32, r_p: u32) -> Self {
        let mut bits = Vec::new();
        for (v, w) in [(field, 2), (sbox, 4), (n, 12), (t, 12), (r_f, 10), (r_p, 10)] {
            for i in (0..w).rev() {
                bits.push(((v >> i) & 1) as u8);
            }
        }
        bits.extend(std::iter::repeat(1u8).take(30));
        assert_eq!(bits.len(), 80);
        let mut g = Grain { s: bits.into() };
        for _ in 0..160 {
            g.step();
        }
        g
    }
    fn step(&mut self) -> u8 {
        let s = &self.s;
        let nb = s[62] ^ s[51] ^ s[38] ^ s[23] ^ s[13] ^ s[0];
        self.s.pop_front();
        self.s.push_back(nb);
        nb
    }
    pub fn bit(&mut self) -> u8 {
        let mut nb = self.step();
        while nb == 0 {
            self.step();
            nb = self.step();
        }
        self.step()
    }
    pub fn bits64(&mut self) -> u64 {
        (0..64).fold(0u64, |acc, _| (acc << 1) | self.bit() as u64)
    }
}

/// Regenerates (round-constant rows, internal diag_m_1, accepted draw number) exactly as the
/// HL Sage script does for Goldilocks, t = 12.
pub fn regenerate(r_f: usize, r_p: usize) -> (Vec<[u64; 12]>, [u64; 12], usize) {
    let mut g = Grain::new(1, 0, 64, 12, r_f as u32, r_p as u32);
    let mut flat = Vec::new();
    for i in 0..(r_f * T + r_p) {
        let mut v = g.bits64();
        while v >= P {
            v = g.bits64();
        }
        flat.push(v);
        if i >= (r_f / 2) * T && i < (r_f / 2) * T + r_p {
            flat.extend(std::iter::repeat(0).take(T - 1));
        }
    }
    let rows: Vec<[u64; 12]> = flat.chunks(12).map(|c| c.try_into().unwrap()).collect();
    let mut draw = 0;
    loop {
        draw += 1;
        let mu: [u64; 12] = core::array::from_fn(|_| g.bits64() % P);
        let mi: Mat = (0..T).map(|i| (0..T).map(|j| if i == j { mu[i] } else { 1 }).collect()).collect();
        if minpoly_condition(&mi).is_none() {
            let dm1: [u64; 12] = core::array::from_fn(|i| sb(mu[i], 1));
            return (rows, dm1, draw);
        }
    }
}
