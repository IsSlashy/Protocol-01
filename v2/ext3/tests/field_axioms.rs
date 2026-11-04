//! Field axioms and identities on random elements (proptest), for the base
//! field and for F_p^3 = F_p[x]/(x^3 - x - 1).

mod common;
use common::*;
use p01_ext3::{Ext3, Felt, MODULUS};
use proptest::prelude::*;

fn cfg() -> ProptestConfig {
    ProptestConfig { cases: 2048, ..ProptestConfig::default() }
}

// ------------------------------------------------------------------ base field

#[test]
fn base_mul_matches_u128_on_structured_edges() {
    // The v1 verifier shipped a reduce128 that random sampling could not break
    // (programs/p01_stark_verifier/src/goldilocks.rs). Walk the edges on purpose.
    let mut edges = Vec::new();
    for base in [0u64, 1, 2, 0xFFFF_FFFF, 0x1_0000_0000, 1 << 63, MODULUS - 1] {
        for d in 0..=4u64 {
            edges.push(base.wrapping_add(d) % MODULUS);
            edges.push(base.wrapping_sub(d) % MODULUS);
        }
    }
    edges.extend([4294967300, 18446744065119617031, 4294967301, 18446744060824649742, 4294967302, 18446744056529682455]);
    for &a in &edges {
        for &b in &edges {
            let want = ((a as u128 * b as u128) % MODULUS as u128) as u64;
            let got = Felt::from_canonical(a).unwrap().mul(Felt::from_canonical(b).unwrap());
            assert_eq!(got.as_u64(), want, "mul({a}, {b})");
        }
    }
}

proptest! {
    #![proptest_config(cfg())]

    #[test]
    fn base_ops_match_u128(a in felt(), b in felt()) {
        let p = MODULUS as u128;
        let (x, y) = (a.as_u64() as u128, b.as_u64() as u128);
        prop_assert_eq!(a.add(b).as_u64() as u128, (x + y) % p);
        prop_assert_eq!(a.sub(b).as_u64() as u128, (x + p - y) % p);
        prop_assert_eq!(a.mul(b).as_u64() as u128, (x * y) % p);
        prop_assert_eq!(a.square().as_u64() as u128, (x * x) % p);
        prop_assert_eq!(a.neg().as_u64() as u128, (p - x) % p);
        prop_assert_eq!(a.double().as_u64() as u128, (2 * x) % p);
    }

    #[test]
    fn base_inverse(a in felt()) {
        match a.inv() {
            None => prop_assert_eq!(a, Felt::ZERO),
            Some(i) => prop_assert_eq!(a.mul(i), Felt::ONE),
        }
        // The addition chain is the Fermat power (lane ext4).
        prop_assert_eq!(a.inv(), a.inv_fermat());
    }

    // -------------------------------------------------------------- extension

    #[test]
    fn add_is_a_commutative_group(a in ext(), b in ext(), c in ext()) {
        prop_assert_eq!(a + b, b + a);
        prop_assert_eq!((a + b) + c, a + (b + c));
        prop_assert_eq!(a + Ext3::ZERO, a);
        prop_assert_eq!(a + (-a), Ext3::ZERO);
        prop_assert_eq!(a - b, a + (-b));
        prop_assert_eq!(a.double(), a + a);
    }

    #[test]
    fn mul_is_a_commutative_monoid_and_distributes(a in ext(), b in ext(), c in ext()) {
        prop_assert_eq!(a * b, b * a);
        prop_assert_eq!((a * b) * c, a * (b * c));
        prop_assert_eq!(a * Ext3::ONE, a);
        prop_assert_eq!(a * Ext3::ZERO, Ext3::ZERO);
        prop_assert_eq!(a * (b + c), a * b + a * c);
        prop_assert_eq!((a - b) * c, a * c - b * c);
    }

    #[test]
    fn karatsuba_matches_schoolbook_and_reference(a in ext(), b in ext()) {
        let k = a.mul(b);
        prop_assert_eq!(k, a.mul_schoolbook(b));
        prop_assert_eq!(k.to_u64s(), reference_mul(a.to_u64s(), b.to_u64s()));
    }

    #[test]
    fn square_matches_mul(a in ext()) {
        prop_assert_eq!(a.square(), a * a);
    }

    #[test]
    fn mul_base_matches_embedding(a in ext(), s in felt()) {
        prop_assert_eq!(a.mul_base(s), a * Ext3::from_base(s));
    }

    #[test]
    fn base_embedding_is_a_ring_homomorphism(x in felt(), y in felt()) {
        prop_assert_eq!(Ext3::from_base(x) + Ext3::from_base(y), Ext3::from_base(x.add(y)));
        prop_assert_eq!(Ext3::from_base(x) * Ext3::from_base(y), Ext3::from_base(x.mul(y)));
        prop_assert!(Ext3::from_base(x).is_base());
    }

    #[test]
    fn inverse(a in ext()) {
        match a.inv() {
            None => prop_assert_eq!(a, Ext3::ZERO),
            Some(i) => {
                prop_assert_eq!(a * i, Ext3::ONE);
                prop_assert_eq!(i.inv(), Some(a));
            }
        }
    }

    #[test]
    fn inverse_of_product(a in nonzero_ext(), b in nonzero_ext()) {
        prop_assert_eq!((a * b).inv().unwrap(), a.inv().unwrap() * b.inv().unwrap());
    }

    #[test]
    fn frobenius_is_a_field_automorphism_of_order_3(a in ext(), b in ext(), s in felt()) {
        let f = |x: Ext3| x.frobenius();
        prop_assert_eq!(f(a + b), f(a) + f(b));
        prop_assert_eq!(f(a * b), f(a) * f(b));
        prop_assert_eq!(f(Ext3::from_base(s)), Ext3::from_base(s));
        prop_assert_eq!(f(f(f(a))), a);
        prop_assert_eq!(a.frobenius2(), f(f(a)));
    }

    #[test]
    fn norm_is_in_the_base_field_and_multiplicative(a in ext(), b in ext()) {
        let n = a * a.frobenius() * a.frobenius2();
        prop_assert!(n.is_base());
        prop_assert_eq!(Ext3::from_base(a.norm()), n);
        prop_assert_eq!((a * b).norm(), a.norm().mul(b.norm()));
    }

    #[test]
    fn exponent_laws(a in ext(), m in 0u64..1_000_000, n in 0u64..1_000_000) {
        prop_assert_eq!(a.exp_u64(m) * a.exp_u64(n), a.exp_u64(m + n));
        prop_assert_eq!(a.exp_limbs(&[m]), a.exp_u64(m));
        prop_assert_eq!(a.exp_limbs(&[m, 0, 0]), a.exp_u64(m));
    }
}

#[test]
fn frobenius_is_the_p_power_map() {
    // phi(a) = a^p, checked by exponentiation on a sweep of elements.
    let mut s = 0x9E37_79B9_7F4A_7C15u64;
    let mut next = || {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        s % MODULUS
    };
    for _ in 0..64 {
        let a = e([next(), next(), next()]);
        assert_eq!(a.frobenius(), a.exp_u64(MODULUS), "phi(a) != a^p for {a:?}");
        assert_eq!(a.frobenius2(), a.exp_u64(MODULUS).exp_u64(MODULUS));
    }
}

#[test]
fn multiplicative_group_order_is_p3_minus_1() {
    let order = p_pow_minus(3, 1);
    let mut s = 0xD1B5_4A32_D192_ED03u64;
    let mut next = || {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        s % MODULUS
    };
    for _ in 0..16 {
        let a = e([next(), next(), next()]);
        assert_eq!(a.exp_limbs(&order), Ext3::ONE);
        // Inverse by Fermat agrees with inverse by norm.
        let fermat = a.exp_limbs(&p_pow_minus(3, 2));
        assert_eq!(Some(fermat), a.inv());
    }
}

#[test]
fn generator_x_satisfies_the_modulus() {
    // x^3 = x + 1
    let x = Ext3::X;
    assert_eq!(x * x * x, x + Ext3::ONE);
    assert_eq!(x.exp_u64(3) - x - Ext3::ONE, Ext3::ZERO);
}

#[test]
fn zero_has_no_inverse() {
    assert_eq!(Ext3::ZERO.inv(), None);
    assert_eq!(Felt::ZERO.inv(), None);
    assert_eq!(Felt::ZERO.inv_fermat(), None);
    // The addition chain on the edges of the field (lane ext4).
    for v in [1u64, 2, 3, 7, 0xFFFF_FFFF, 1 << 32, (1 << 32) + 1, 1 << 63, MODULUS - 2, MODULUS - 1] {
        let a = Felt::from_canonical(v).unwrap();
        assert_eq!(a.inv(), a.inv_fermat(), "{v}");
        assert_eq!(a.mul(a.inv().unwrap()), Felt::ONE, "{v}");
    }
}
