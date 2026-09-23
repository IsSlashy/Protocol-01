#![allow(dead_code)]
use p01_ext3::{Ext3, Felt, MODULUS};
use proptest::prelude::*;

/// A canonical base-field element, with edges over-weighted: 0, 1, 2^32 - 1,
/// 2^32, p - 1, p - 2^32 and values near them (where reductions go wrong).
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
    ];
    prop_oneof![
        3 => 0..MODULUS,
        1 => (edges, 0u64..4).prop_map(|(e, d)| e.wrapping_add(d) % MODULUS),
    ]
    .prop_map(|v| Felt::from_canonical(v).expect("strategy yields canonical values"))
}

pub fn ext() -> impl Strategy<Value = Ext3> {
    (felt(), felt(), felt()).prop_map(|(a, b, c)| Ext3::new(a, b, c))
}

pub fn nonzero_ext() -> impl Strategy<Value = Ext3> {
    ext().prop_filter("nonzero", |e| *e != Ext3::ZERO)
}

pub fn e(c: [u64; 3]) -> Ext3 {
    Ext3::from_canonical_u64s(c).expect("canonical vector")
}

/// Reference multiplication in F_p[x]/(x^3 - x - 1) with u128 arithmetic and
/// the reduction written out from x^3 = x + 1, x^4 = x^2 + x. Independent of
/// the crate's Karatsuba and of its `reduce128`.
pub fn reference_mul(a: [u64; 3], b: [u64; 3]) -> [u64; 3] {
    let p = MODULUS as u128;
    let m = |x: u64, y: u64| (x as u128 * y as u128) % p;
    let mut c = [0u128; 5];
    for i in 0..3 {
        for j in 0..3 {
            c[i + j] = (c[i + j] + m(a[i], b[j])) % p;
        }
    }
    // x^3 -> x + 1 ; x^4 -> x^2 + x
    let r0 = (c[0] + c[3]) % p;
    let r1 = (c[1] + c[3] + c[4]) % p;
    let r2 = (c[2] + c[4]) % p;
    [r0 as u64, r1 as u64, r2 as u64]
}

/// Limbs (little-endian u64) of p^k - d, computed with a tiny schoolbook bigint.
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
    // subtract d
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
