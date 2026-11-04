#![allow(dead_code)]
use p01_ext4::{Ext4, Felt, MODULUS};
use proptest::prelude::*;

/// A canonical base-field element, with edges over-weighted: 0, 1, 2^32 - 1,
/// 2^32, p - 1, p - 2^32, 2^63, 2^48 (the Frobenius constant) and values near
/// them (where reductions go wrong).
pub fn felt() -> impl Strategy<Value = Felt> {
    let edges = prop_oneof![
        Just(0u64),
        Just(1u64),
        Just(0xFFFF_FFFFu64),
        Just(1u64 << 32),
        Just(MODULUS - 1),
        Just(MODULUS - 2),
        Just(MODULUS - (1u64 << 32)),
        Just(1u64 << 63),
        Just(1u64 << 48),
    ];
    prop_oneof![
        3 => 0..MODULUS,
        1 => (edges, 0u64..4).prop_map(|(e, d)| e.wrapping_add(d) % MODULUS),
    ]
    .prop_map(|v| Felt::from_canonical(v).expect("strategy yields canonical values"))
}

pub fn ext() -> impl Strategy<Value = Ext4> {
    (felt(), felt(), felt(), felt()).prop_map(|(a, b, c, d)| Ext4::new(a, b, c, d))
}

/// Elements whose every limb is p - 1 or near it: the largest sums of products.
pub fn heavy_ext() -> impl Strategy<Value = Ext4> {
    let limb = (0u64..3).prop_map(|d| Felt::from_canonical(MODULUS - 1 - d).unwrap());
    (limb.clone(), limb.clone(), limb.clone(), limb).prop_map(|(a, b, c, d)| Ext4::new(a, b, c, d))
}

pub fn nonzero_ext() -> impl Strategy<Value = Ext4> {
    ext().prop_filter("nonzero", |e| *e != Ext4::ZERO)
}

pub fn e(c: [u64; 4]) -> Ext4 {
    Ext4::from_canonical_u64s(c).expect("canonical vector")
}

/// Reference multiplication in F_p[x]/(x^4 - 7) with u128 arithmetic and the
/// reduction written out from x^4 = 7, x^5 = 7x, x^6 = 7x^2. Independent of the
/// crate's three multiplies and of its reductions.
pub fn reference_mul(a: [u64; 4], b: [u64; 4]) -> [u64; 4] {
    let p = MODULUS as u128;
    let m = |x: u64, y: u64| (x as u128 * y as u128) % p;
    let mut c = [0u128; 7];
    for i in 0..4 {
        for j in 0..4 {
            c[i + j] = (c[i + j] + m(a[i], b[j])) % p;
        }
    }
    let r0 = (c[0] + 7 * c[4]) % p;
    let r1 = (c[1] + 7 * c[5]) % p;
    let r2 = (c[2] + 7 * c[6]) % p;
    let r3 = c[3];
    [r0 as u64, r1 as u64, r2 as u64, r3 as u64]
}

/// Limbs (little-endian u64) of p^k - d, computed with a tiny schoolbook bigint.
/// p^4 < 2^256, so four limbs hold every k <= 4.
pub fn p_pow_minus(k: u32, d: u64) -> [u64; 4] {
    let mut acc = [1u64, 0, 0, 0];
    for _ in 0..k {
        let mut out = [0u64; 4];
        let mut carry: u128 = 0;
        for i in 0..4 {
            let t = acc[i] as u128 * MODULUS as u128 + carry;
            out[i] = t as u64;
            carry = t >> 64;
        }
        assert_eq!(carry, 0);
        acc = out;
    }
    let mut borrow = d as u128;
    for limb in acc.iter_mut() {
        let (v, b) = (*limb as u128).overflowing_sub(borrow);
        *limb = v as u64;
        borrow = if b { 1 } else { 0 };
        if borrow == 0 {
            break;
        }
    }
    acc
}
