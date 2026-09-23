//! Differential test against winter-math 0.10.2 (`CubeExtension<f64::BaseElement>`,
//! the same field F_p[x]/(x^3 - x - 1) over Goldilocks, a published, independently
//! written implementation). winter-math stores base elements in Montgomery form,
//! so agreement is not an accident of shared representation.
//!
//! winter-math 0.10.2 has a defect (same `add`, `sub`, `double` and cubic
//! `mul`/`square` code on winterfell main 0.13.1, fetched 2026-09-23):
//! `BaseElement::double` can return a non-canonical internal (Montgomery) value
//! >= M (here M + 1). What happens next depends on the operator:
//! - cubic `square` ADDS it: `Add` computes `M - rhs.0` with a plain `-`, which
//!   panics with overflow checks on and is off by 1 with them off;
//! - cubic `mul` SUBTRACTS it: `Sub` uses overflowing_sub/wrapping_sub, so there
//!   is NO panic even with overflow checks on, and the product is silently off
//!   by 1 (`winter_math_0_10_2_mul_is_silently_wrong`).
//!
//! Overflow checks are therefore not a safety net. So every disagreement is
//! settled by the independent u128 reference (`common::reference_mul`):
//! p01-ext3 must match the reference ALWAYS, and must match winter-math
//! everywhere except where winter-math disagrees with it.

mod common;
use common::*;
use p01_ext3::{Ext3, MODULUS};
use proptest::prelude::*;
use winter_math::fields::{f64::BaseElement as W, CubeExtension};
use winter_math::FieldElement;

type WE = CubeExtension<W>;

fn to_w(a: Ext3) -> WE {
    let [x, y, z] = a.to_u64s();
    WE::new(W::new(x), W::new(y), W::new(z))
}

fn from_w(a: WE) -> [u64; 3] {
    let s = a.to_base_elements();
    [s[0].as_int(), s[1].as_int(), s[2].as_int()]
}

fn ref_pow(a: [u64; 3], mut e: u64) -> [u64; 3] {
    let (mut acc, mut b) = ([1, 0, 0], a);
    while e > 0 {
        if e & 1 == 1 {
            acc = reference_mul(acc, b);
        }
        b = reference_mul(b, b);
        e >>= 1;
    }
    acc
}

/// ours must equal the reference; winter-math must equal ours unless it is the one
/// that disagrees with the reference. Returns true if winter-math was wrong.
fn settle(op: &str, ours: [u64; 3], winter: [u64; 3], reference: [u64; 3]) -> Result<bool, TestCaseError> {
    prop_assert_eq!(ours, reference, "p01-ext3 {} disagrees with the u128 reference", op);
    Ok(winter != reference)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 8192, ..ProptestConfig::default() })]

    #[test]
    fn agrees_with_winter_math_or_winter_math_is_wrong(a in ext(), b in ext()) {
        let (au, bu) = (a.to_u64s(), b.to_u64s());
        // add / sub do not go through `double`: exact agreement required.
        prop_assert_eq!((a + b).to_u64s(), from_w(to_w(a) + to_w(b)));
        prop_assert_eq!((a - b).to_u64s(), from_w(to_w(a) - to_w(b)));
        settle("mul", (a * b).to_u64s(), from_w(to_w(a) * to_w(b)), reference_mul(au, bu))?;
        settle("square", a.square().to_u64s(), from_w(to_w(a).square()), reference_mul(au, au))?;
        let fr = a.frobenius().to_u64s();
        if fr != from_w(to_w(a).conjugate()) {
            prop_assert_eq!(fr, ref_pow(au, MODULUS), "frobenius disagrees with a^p");
        }
        if a != Ext3::ZERO {
            let inv = a.inv().unwrap().to_u64s();
            prop_assert_eq!(reference_mul(au, inv), [1, 0, 0]);
            let w = from_w(to_w(a).inv());
            if inv != w {
                prop_assert_ne!(reference_mul(au, w), [1, 0, 0], "two different inverses cannot both be right");
            }
        }
    }
}

#[test]
fn winter_math_agrees_on_most_random_inputs() {
    // Measure how often winter-math is the one that is wrong (it must be rare:
    // the defect needs a Montgomery value in the top ~2^31 of the u64 range).
    let mut s = 0x0123_4567_89AB_CDEFu64;
    let mut next = || {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        s % MODULUS
    };
    let (mut n, mut mul_bad, mut sq_bad) = (0u64, 0u64, 0u64);
    for _ in 0..200_000 {
        let a = e([next(), next(), next()]);
        let b = e([next(), next(), next()]);
        n += 1;
        let r = reference_mul(a.to_u64s(), b.to_u64s());
        assert_eq!((a * b).to_u64s(), r);
        if from_w(to_w(a) * to_w(b)) != r {
            mul_bad += 1;
        }
        if from_w(to_w(a).square()) != reference_mul(a.to_u64s(), a.to_u64s()) {
            sq_bad += 1;
        }
    }
    println!("winter-math 0.10.2 vs u128 reference over {n} random pairs: mul wrong {mul_bad}, square wrong {sq_bad}; p01-ext3 wrong 0");
    assert!(mul_bad + sq_bad < n / 1000);
}

#[test]
fn winter_math_0_10_2_double_defect_minimal_repro() {
    // Found by proptest (shrunk): a = 1 + (2^32 - 1)·x + 2^63·x^2, a^2.
    let a = e([1, 0xFFFF_FFFF, 1 << 63]);
    let truth = reference_mul(a.to_u64s(), a.to_u64s());
    assert_eq!(truth, [18446744065119617026, 3221225470, 18446744068340842496]);
    assert_eq!(a.square().to_u64s(), truth);
    assert_eq!(from_w(to_w(a).square()), [18446744065119617025, 3221225470, 18446744068340842496]);
    // Base-field root cause: d = (a1·a2).double() is right in value but its
    // internal form is M + 1; then a0^2 + d underflows in `M - rhs.0`.
    const M: u64 = MODULUS;
    let (a0, a1, a2) = (W::new(1), W::new(0xFFFF_FFFF), W::new(1 << 63));
    let d = (a1 * a2).double();
    let two_a1a2 = ((2 * (0xFFFF_FFFFu128 * (1u128 << 63))) % M as u128) as u64;
    assert_eq!(d.as_int(), two_a1a2, "double is right in value");
    assert!(d.inner() >= M, "but its internal value {} is not canonical", d.inner());
    let want = two_a1a2 + 1;
    assert_eq!((d + a0.square()).as_int(), want, "non-canonical LEFT operand: right");
    assert_eq!((a0.square() + d).as_int(), want - 1, "non-canonical RIGHT operand: short by exactly 1");
}

#[test]
fn winter_math_0_10_2_mul_is_silently_wrong() {
    // Round 2 (verifier finding W1): the cubic `mul` is wrong WITHOUT any panic,
    // even with overflow checks on (winter-math is built without them in this
    // workspace; the checks-on run is logs/wp3/w1-scope-r2.log and
    // w1-trace-r2.log). Its formula computes `... - a1b1.double() - a0b0`, and
    // `Sub` uses overflowing_sub/wrapping_sub, so a non-canonical `double()`
    // result goes through unchecked.
    let (a, b) = ([2u64, 0xFFFF_FFFF, 0], [1u64, 1 << 63, 0xFFFF_FFFF]);
    let truth = reference_mul(a, b);
    assert_eq!(truth, [18446744065119617027, 4294967294, 6442450942]);
    assert_eq!((e(a) * e(b)).to_u64s(), truth);
    assert_eq!(e(a).mul_schoolbook(e(b)).to_u64s(), truth);
    assert_eq!(from_w(to_w(e(a)) * to_w(e(b))), [18446744065119617027, 4294967295, 6442450942], "winter-math c1 is 1 too large");
    // Step by step, winter-math's own operator order for c1:
    const M: u64 = MODULUS;
    let (a0, a1, a2) = (W::new(a[0]), W::new(a[1]), W::new(a[2]));
    let (b0, b1, b2) = (W::new(b[0]), W::new(b[1]), W::new(b[2]));
    let t1 = (a0 + a1) * (b0 + b1) + (a1 + a2) * (b1 + b2);
    assert_eq!(t1.as_int(), 0);
    let d = (a1 * b1).double();
    assert!(d.inner() >= M, "double() left a non-canonical internal value {}", d.inner());
    let t2 = t1 - d;
    assert_eq!(t2.inner(), u64::MAX, "0 - (M + 1) wraps to a non-canonical 2^64 - 1");
    let true_t2 = ((2 * M as u128 - 2 * (a1 * b1).as_int() as u128) % M as u128) as u64;
    assert_eq!(t2.as_int(), true_t2 + 1, "and its value is off by one");
    assert_eq!((t2 - a0 * b0).as_int(), truth[1] + 1);
}
