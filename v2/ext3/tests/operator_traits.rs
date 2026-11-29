//! The operator traits (`+ - * -x += -= *=`), `From<Felt>`, `Ext3::is_zero` and the
//! `Display` of `DecodeError` against independent references.
//!
//! Added 2026-11-03 by the perfect-circuits run: the mutation lane L3 (ext3 crate tests only)
//! left every operator trait, `From<Felt> for Ext3`, `Ext3::is_zero` and `DecodeError::fmt`
//! unkilled, because the other test files call the inherent `const fn`s. The verifier code
//! downstream uses both forms, so each form gets its own check here, against u128 arithmetic
//! (base field) and against `reference_mul` (extension), never against the code under test.

mod common;
use common::*;
use p01_ext3::{DecodeError, Ext3, Felt, MODULUS};
use proptest::prelude::*;

fn cfg() -> ProptestConfig {
    ProptestConfig { cases: 2048, ..ProptestConfig::default() }
}

fn u(x: Felt) -> u128 {
    x.as_u64() as u128
}

fn p() -> u128 {
    MODULUS as u128
}

fn limbs(x: Ext3) -> [u64; 3] {
    let c = x.coeffs();
    [c[0].as_u64(), c[1].as_u64(), c[2].as_u64()]
}

proptest! {
    #![proptest_config(cfg())]

    #[test]
    fn felt_operator_traits_match_u128(a in felt(), b in felt()) {
        prop_assert_eq!(u(a + b), (u(a) + u(b)) % p());
        prop_assert_eq!(u(a - b), (u(a) + p() - u(b)) % p());
        prop_assert_eq!(u(a * b), (u(a) * u(b)) % p());
        prop_assert_eq!(u(-a), (p() - u(a)) % p());
        let mut x = a;
        x += b;
        prop_assert_eq!(u(x), (u(a) + u(b)) % p());
        let mut x = a;
        x -= b;
        prop_assert_eq!(u(x), (u(a) + p() - u(b)) % p());
        let mut x = a;
        x *= b;
        prop_assert_eq!(u(x), (u(a) * u(b)) % p());
    }

    #[test]
    fn ext3_operator_traits_match_the_reference(a in ext(), b in ext()) {
        let (la, lb) = (limbs(a), limbs(b));
        let add: [u64; 3] = core::array::from_fn(|i| ((la[i] as u128 + lb[i] as u128) % p()) as u64);
        let sub: [u64; 3] = core::array::from_fn(|i| ((la[i] as u128 + p() - lb[i] as u128) % p()) as u64);
        let neg: [u64; 3] = core::array::from_fn(|i| ((p() - la[i] as u128) % p()) as u64);
        let mul = reference_mul(la, lb);
        prop_assert_eq!(limbs(a + b), add);
        prop_assert_eq!(limbs(a - b), sub);
        prop_assert_eq!(limbs(a * b), mul);
        prop_assert_eq!(limbs(-a), neg);
        let mut x = a;
        x += b;
        prop_assert_eq!(limbs(x), add);
        let mut x = a;
        x -= b;
        prop_assert_eq!(limbs(x), sub);
        let mut x = a;
        x *= b;
        prop_assert_eq!(limbs(x), mul);
    }

    #[test]
    fn from_felt_is_the_base_embedding(a in felt()) {
        let e: Ext3 = Ext3::from(a);
        prop_assert_eq!(limbs(e), [a.as_u64(), 0, 0]);
        let e2: Ext3 = a.into();
        prop_assert_eq!(e2, e);
    }

    #[test]
    fn is_zero_holds_exactly_for_zero(a in ext()) {
        prop_assert_eq!(a.is_zero(), limbs(a) == [0, 0, 0]);
    }
}

#[test]
fn is_zero_on_each_limb() {
    assert!(Ext3::ZERO.is_zero());
    assert!(e([0, 0, 0]).is_zero());
    assert!(!e([1, 0, 0]).is_zero());
    assert!(!e([0, 1, 0]).is_zero());
    assert!(!e([0, 0, 1]).is_zero());
    assert!(!e([MODULUS - 1, 0, 0]).is_zero());
    assert!(!Ext3::X.is_zero());
}

#[test]
fn decode_error_display_names_the_fault() {
    assert_eq!(DecodeError::NonCanonical { limb: 2 }.to_string(), "limb 2 is not canonical (>= p)");
    assert_eq!(DecodeError::WrongLength { expected: 24, got: 23 }.to_string(), "expected 24 bytes, got 23");
}
