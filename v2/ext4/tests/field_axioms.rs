//! Field axioms and identities on random elements (proptest) for
//! F_p^4 = F_p[x]/(x^4 - 7), and the base-field reduction the multiply uses.

mod common;
use common::*;
use p01_ext4::{Ext4, Felt, FROBENIUS_GAMMA, MODULUS, W};
use proptest::prelude::*;

fn cfg() -> ProptestConfig {
    ProptestConfig { cases: 2048, ..ProptestConfig::default() }
}

// ------------------------------------------------------------------ base field

#[test]
fn from_u128_reduced_matches_u128_rem_on_structured_edges() {
    // The reduction `mul_wide` and `square_wide` run once per coefficient. Walk the
    // edges of both halves on purpose (the v1 verifier shipped a reduction that
    // random sampling could not break).
    let p = MODULUS as u128;
    let mut parts = Vec::new();
    for base in [0u64, 1, 2, 0xFFFF_FFFF, 0x1_0000_0000, 1 << 63, MODULUS - 1, MODULUS, u64::MAX] {
        for d in 0..=3u64 {
            parts.push(base.wrapping_add(d));
            parts.push(base.wrapping_sub(d));
        }
    }
    for &hi in &parts {
        for &lo in &parts {
            let v = ((hi as u128) << 64) | lo as u128;
            assert_eq!(Felt::from_u128_reduced(v).as_u64() as u128, v % p, "reduce({hi:#x}:{lo:#x})");
        }
    }
    // the largest product of two canonical values, and the largest u128
    let m = (p - 1) * (p - 1);
    assert_eq!(Felt::from_u128_reduced(m).as_u64() as u128, m % p);
    assert_eq!(Felt::from_u128_reduced(u128::MAX).as_u64() as u128, u128::MAX % p);
}

proptest! {
    #![proptest_config(cfg())]

    #[test]
    fn from_u128_reduced_matches_u128_rem(v in any::<u128>()) {
        prop_assert_eq!(Felt::from_u128_reduced(v).as_u64() as u128, v % MODULUS as u128);
    }

    // -------------------------------------------------------------- extension

    #[test]
    fn add_is_a_commutative_group(a in ext(), b in ext(), c in ext()) {
        prop_assert_eq!(a + b, b + a);
        prop_assert_eq!((a + b) + c, a + (b + c));
        prop_assert_eq!(a + Ext4::ZERO, a);
        prop_assert_eq!(a + (-a), Ext4::ZERO);
        prop_assert_eq!(a - b, a + (-b));
        prop_assert_eq!(a.double(), a + a);
    }

    #[test]
    fn mul_is_a_commutative_monoid_and_distributes(a in ext(), b in ext(), c in ext()) {
        prop_assert_eq!(a * b, b * a);
        prop_assert_eq!((a * b) * c, a * (b * c));
        prop_assert_eq!(a * Ext4::ONE, a);
        prop_assert_eq!(a * Ext4::ZERO, Ext4::ZERO);
        prop_assert_eq!(a * (b + c), a * b + a * c);
        prop_assert_eq!((a - b) * c, a * c - b * c);
    }

    #[test]
    fn the_three_multiplies_match_the_reference(a in ext(), b in ext()) {
        let want = reference_mul(a.to_u64s(), b.to_u64s());
        prop_assert_eq!(a.mul(b).to_u64s(), want);
        prop_assert_eq!(a.mul_wide(b).to_u64s(), want);
        prop_assert_eq!(a.mul_schoolbook(b).to_u64s(), want);
        prop_assert_eq!(a.mul_karatsuba(b).to_u64s(), want);
    }

    #[test]
    fn the_multiplies_match_the_reference_on_the_largest_limbs(a in heavy_ext(), b in heavy_ext()) {
        // Every limb near p - 1: the exact sums of `mul_wide` reach their
        // largest high parts here (the times-7 carry and the 2^128 fold).
        let want = reference_mul(a.to_u64s(), b.to_u64s());
        prop_assert_eq!(a.mul_wide(b).to_u64s(), want);
        prop_assert_eq!(a.mul_schoolbook(b).to_u64s(), want);
        prop_assert_eq!(a.mul_karatsuba(b).to_u64s(), want);
        prop_assert_eq!(a.mul(b).to_u64s(), want);
        let sq = reference_mul(a.to_u64s(), a.to_u64s());
        prop_assert_eq!(a.square().to_u64s(), sq);
        prop_assert_eq!(a.square_wide().to_u64s(), sq);
    }

    #[test]
    fn square_matches_the_reference(a in ext()) {
        prop_assert_eq!(a.square().to_u64s(), reference_mul(a.to_u64s(), a.to_u64s()));
        prop_assert_eq!(a.square_wide().to_u64s(), reference_mul(a.to_u64s(), a.to_u64s()));
        prop_assert_eq!(a.square(), a * a);
    }

    #[test]
    fn mul_base_matches_embedding(a in ext(), s in felt()) {
        prop_assert_eq!(a.mul_base(s), a * Ext4::from_base(s));
        let want = reference_mul(a.to_u64s(), [s.as_u64(), 0, 0, 0]);
        prop_assert_eq!(a.mul_base(s).to_u64s(), want);
    }

    #[test]
    fn base_embedding_is_a_ring_homomorphism(x in felt(), y in felt()) {
        prop_assert_eq!(Ext4::from_base(x) + Ext4::from_base(y), Ext4::from_base(x.add(y)));
        prop_assert_eq!(Ext4::from_base(x) * Ext4::from_base(y), Ext4::from_base(x.mul(y)));
        prop_assert!(Ext4::from_base(x).is_base());
    }

    #[test]
    fn is_base_holds_exactly_without_x_terms(a in ext()) {
        let c = a.to_u64s();
        prop_assert_eq!(a.is_base(), c[1] == 0 && c[2] == 0 && c[3] == 0);
    }

    #[test]
    fn inverse(a in ext()) {
        match a.inv() {
            None => prop_assert_eq!(a, Ext4::ZERO),
            Some(i) => {
                prop_assert_eq!(a * i, Ext4::ONE);
                prop_assert_eq!(reference_mul(a.to_u64s(), i.to_u64s()), [1, 0, 0, 0]);
                prop_assert_eq!(i.inv(), Some(a));
            }
        }
    }

    #[test]
    fn inverse_of_product(a in nonzero_ext(), b in nonzero_ext()) {
        prop_assert_eq!((a * b).inv().unwrap(), a.inv().unwrap() * b.inv().unwrap());
    }

    #[test]
    fn frobenius_is_a_field_automorphism_of_order_4(a in ext(), b in ext(), s in felt()) {
        let f = |x: Ext4| x.frobenius();
        prop_assert_eq!(f(a + b), f(a) + f(b));
        prop_assert_eq!(f(a * b), f(a) * f(b));
        prop_assert_eq!(f(Ext4::from_base(s)), Ext4::from_base(s));
        prop_assert_eq!(f(f(f(f(a)))), a);
        prop_assert_eq!(a.frobenius2(), f(f(a)));
        prop_assert_eq!(a.frobenius3(), f(f(f(a))));
    }

    #[test]
    fn norm_is_in_the_base_field_and_multiplicative(a in ext(), b in ext()) {
        let n = a * a.frobenius() * a.frobenius2() * a.frobenius3();
        prop_assert!(n.is_base());
        prop_assert_eq!(Ext4::from_base(a.norm()), n);
        prop_assert_eq!((a * b).norm(), a.norm().mul(b.norm()));
        prop_assert_eq!(a.norm().is_zero(), a.is_zero());
    }

    #[test]
    fn exponent_laws(a in ext(), m in 0u64..1_000_000, n in 0u64..1_000_000) {
        prop_assert_eq!(a.exp_u64(m) * a.exp_u64(n), a.exp_u64(m + n));
        prop_assert_eq!(a.exp_limbs(&[m]), a.exp_u64(m));
        prop_assert_eq!(a.exp_limbs(&[m, 0, 0, 0]), a.exp_u64(m));
    }

    #[test]
    fn exp_u64_matches_repeated_multiplication(a in ext(), n in 0u64..40) {
        let mut want = Ext4::ONE;
        for _ in 0..n {
            want = Ext4::from_canonical_u64s(reference_mul(want.to_u64s(), a.to_u64s())).unwrap();
        }
        prop_assert_eq!(a.exp_u64(n), want);
        prop_assert_eq!(a.exp_limbs(&[n]), want);
    }
}

fn xorshift(mut s: u64) -> impl FnMut() -> u64 {
    move || {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        s % MODULUS
    }
}

#[test]
fn frobenius_is_the_p_power_map() {
    // phi^k(a) = a^(p^k), checked by exponentiation on a sweep of elements.
    let mut next = xorshift(0x9E37_79B9_7F4A_7C15);
    for _ in 0..48 {
        let a = e([next(), next(), next(), next()]);
        let ap = a.exp_u64(MODULUS);
        assert_eq!(a.frobenius(), ap, "phi(a) != a^p for {a:?}");
        let ap2 = ap.exp_u64(MODULUS);
        assert_eq!(a.frobenius2(), ap2);
        assert_eq!(a.frobenius3(), ap2.exp_u64(MODULUS));
    }
}

#[test]
fn multiplicative_group_order_is_p4_minus_1() {
    let order = p_pow_minus(4, 1);
    let mut next = xorshift(0xD1B5_4A32_D192_ED03);
    for _ in 0..16 {
        let a = e([next(), next(), next(), next()]);
        assert_eq!(a.exp_limbs(&order), Ext4::ONE);
        // Inverse by Fermat agrees with inverse by norm.
        let fermat = a.exp_limbs(&p_pow_minus(4, 2));
        assert_eq!(Some(fermat), a.inv());
    }
}

#[test]
fn x_satisfies_the_modulus_and_gamma_is_a_4th_root_of_unity() {
    let x = Ext4::X;
    let w = Ext4::from_base(Felt::from_canonical(W).unwrap());
    assert_eq!(x * x * x * x, w);
    assert_eq!(x.exp_u64(4) - w, Ext4::ZERO);
    assert_ne!(x.exp_u64(2), w, "x^2 is not in F_p");
    let g = Felt::from_canonical(FROBENIUS_GAMMA).unwrap();
    assert_eq!(g.mul(g).as_u64(), MODULUS - 1, "gamma^2 = -1");
    assert_eq!(g.exp(4), Felt::ONE);
    // gamma = 7^((p-1)/4), recomputed in F_p.
    assert_eq!(Felt::from_canonical(7).unwrap().exp((MODULUS - 1) / 4), g);
}

#[test]
fn inverse_of_sparse_and_extreme_elements() {
    // Elements with structure the random strategy rarely draws: pure powers of
    // x, elements of the subfield F_p2 = F_p[x^2], all limbs p - 1.
    let cases = [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
        [3, 0, 5, 0],
        [0, 2, 0, 9],
        [MODULUS - 1; 4],
        [MODULUS - 1, 0, 0, 0],
        [0, 0, 0, MODULUS - 1],
        [FROBENIUS_GAMMA, 1, FROBENIUS_GAMMA, 1],
    ];
    for c in cases {
        let a = e(c);
        let i = a.inv().expect("nonzero");
        assert_eq!(reference_mul(c, i.to_u64s()), [1, 0, 0, 0], "inverse of {c:?}");
    }
}

#[test]
fn zero_has_no_inverse() {
    assert_eq!(Ext4::ZERO.inv(), None);
    assert_eq!(Felt::ZERO.inv(), None);
    assert_eq!(Ext4::ZERO.norm(), Felt::ZERO);
}
