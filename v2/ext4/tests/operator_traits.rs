//! The operator traits (`+ - * -x += -= *=`), `From<Felt>`, `Ext4::is_zero`,
//! `coeffs`, `new` and the `Display` of `DecodeError` against independent
//! references.
//!
//! Mirrors `v2/ext3/tests/operator_traits.rs` of the perfect-circuits run
//! (2026-11-03), written because ext3's own tests called only the inherent
//! `const fn`s and left every operator trait unkilled by mutation. The verifier
//! code downstream uses both forms, so each form gets its own check here,
//! against u128 arithmetic (base field) and against `reference_mul`
//! (extension), never against the code under test.

mod common;
use common::*;
use p01_ext4::{DecodeError, Ext4, Felt, MODULUS};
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

fn limbs(x: Ext4) -> [u64; 4] {
    let c = x.coeffs();
    [c[0].as_u64(), c[1].as_u64(), c[2].as_u64(), c[3].as_u64()]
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
    fn ext4_operator_traits_match_the_reference(a in ext(), b in ext()) {
        let (la, lb) = (limbs(a), limbs(b));
        let add: [u64; 4] = core::array::from_fn(|i| ((la[i] as u128 + lb[i] as u128) % p()) as u64);
        let sub: [u64; 4] = core::array::from_fn(|i| ((la[i] as u128 + p() - lb[i] as u128) % p()) as u64);
        let neg: [u64; 4] = core::array::from_fn(|i| ((p() - la[i] as u128) % p()) as u64);
        let dbl: [u64; 4] = core::array::from_fn(|i| ((2 * la[i] as u128) % p()) as u64);
        let mul = reference_mul(la, lb);
        prop_assert_eq!(limbs(a + b), add);
        prop_assert_eq!(limbs(a - b), sub);
        prop_assert_eq!(limbs(a * b), mul);
        prop_assert_eq!(limbs(-a), neg);
        prop_assert_eq!(limbs(a.double()), dbl);
        prop_assert_eq!(limbs(Ext4::add(a, b)), add);
        prop_assert_eq!(limbs(Ext4::sub(a, b)), sub);
        prop_assert_eq!(limbs(Ext4::neg(a)), neg);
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
    fn mul_mixed_is_mul_for_base_mixed_and_general_operands(a in ext(), b in ext(), s in felt(), t in felt()) {
        // `*` runs mul_mixed on SBF (lane ext4): the same product whichever
        // operand is in the base field, both, or neither.
        let (bs, bt) = (Ext4::from_base(s), Ext4::from_base(t));
        for (x, y) in [(a, b), (a, bs), (bs, a), (bs, bt), (a, Ext4::ZERO), (Ext4::ZERO, a), (a, Ext4::ONE), (Ext4::ONE, b)] {
            let want = reference_mul(limbs(x), limbs(y));
            prop_assert_eq!(limbs(x.mul_mixed(y)), want);
            prop_assert_eq!(limbs(x.mul(y)), want);
        }
        prop_assert_eq!(a.mul_mixed(bs), a.mul_base(s));
        prop_assert_eq!(bs.mul_mixed(a), a.mul_base(s));
    }

    #[test]
    fn new_and_coeffs_are_inverse(a in felt(), b in felt(), c in felt(), d in felt()) {
        let x = Ext4::new(a, b, c, d);
        prop_assert_eq!(x.coeffs(), [a, b, c, d]);
        prop_assert_eq!(x.to_u64s(), [a.as_u64(), b.as_u64(), c.as_u64(), d.as_u64()]);
    }

    #[test]
    fn from_felt_is_the_base_embedding(a in felt()) {
        let e: Ext4 = Ext4::from(a);
        prop_assert_eq!(limbs(e), [a.as_u64(), 0, 0, 0]);
        let e2: Ext4 = a.into();
        prop_assert_eq!(e2, e);
        prop_assert_eq!(Ext4::from_base(a), e);
    }

    #[test]
    fn is_zero_holds_exactly_for_zero(a in ext()) {
        prop_assert_eq!(a.is_zero(), limbs(a) == [0, 0, 0, 0]);
    }
}

#[test]
fn constants_are_what_they_say() {
    assert_eq!(limbs(Ext4::ZERO), [0, 0, 0, 0]);
    assert_eq!(limbs(Ext4::ONE), [1, 0, 0, 0]);
    assert_eq!(limbs(Ext4::X), [0, 1, 0, 0]);
    assert_eq!(Ext4::default(), Ext4::ZERO);
}

#[test]
fn is_zero_on_each_limb() {
    assert!(Ext4::ZERO.is_zero());
    assert!(e([0, 0, 0, 0]).is_zero());
    for pos in 0..4 {
        let mut c = [0u64; 4];
        c[pos] = 1;
        assert!(!e(c).is_zero(), "limb {pos}");
        c[pos] = MODULUS - 1;
        assert!(!e(c).is_zero(), "limb {pos}");
        assert_eq!(e(c).is_base(), pos == 0, "is_base limb {pos}");
    }
    assert!(!Ext4::X.is_zero());
}

#[test]
fn decode_error_display_names_the_fault() {
    assert_eq!(DecodeError::NonCanonical { limb: 3 }.to_string(), "limb 3 is not canonical (>= p)");
    assert_eq!(DecodeError::WrongLength { expected: 32, got: 31 }.to_string(), "expected 32 bytes, got 31");
}
