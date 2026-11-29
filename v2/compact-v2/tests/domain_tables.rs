//! The compile-time power tables of `domain.rs` (lane ext4): a domain point
//! from the table is the point by `Felt::exp`, for every position of profile
//! V61's LDE domain, and x_j · (1/x_j) = 1.

use p01_compact_v2::domain::{lde_x, lde_x_inv, pow2_table, pow_by_table, Pow2, SHIFT, SHIFT_INV};
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::shape::Shape;
use p01_compact_v2::Felt;

type S = ProfileV61;

#[test]
fn every_lde_point_and_its_inverse_match_the_exponentiation() {
    let n = S::LDE_SIZE;
    assert_eq!(n, 131_072);
    let w = S::OMEGA_LDE;
    let mut wj = Felt::ONE;
    for j in 0..n {
        let x = lde_x::<S>(j);
        assert_eq!(x, SHIFT * wj, "x_{j}");
        if j % 4_099 == 0 {
            assert_eq!(x, SHIFT * w.exp(j as u64), "x_{j} by exp");
        }
        let xi = lde_x_inv::<S>(j);
        assert_eq!(xi, SHIFT_INV * w.exp(((n - j) % n) as u64), "1/x_{j}");
        assert_eq!(x * xi, Felt::ONE, "x_{j}·(1/x_{j})");
        wj *= w;
    }
    // the position wraps at |D0|
    assert_eq!(lde_x_inv::<S>(n), lde_x_inv::<S>(0));
}

#[test]
fn the_tables_hold_the_squares_of_omega_and_of_its_inverse() {
    let t = Pow2::<S>::OMEGA;
    let ti = Pow2::<S>::OMEGA_INV;
    let mut x = S::OMEGA_LDE;
    let mut xi = S::OMEGA_LDE.inv().unwrap();
    for k in 0..32 {
        assert_eq!(t[k], x, "omega^(2^{k})");
        assert_eq!(ti[k], xi, "omega^-(2^{k})");
        x = x.square();
        xi = xi.square();
    }
    // omega has order |D0| = 2^17: omega^(2^16) = -1, omega^(2^17) = 1
    assert_eq!(t[16], -Felt::ONE);
    assert_eq!(t[17], Felt::ONE);
}

#[test]
fn pow_by_table_is_exp_below_2_to_the_32() {
    let w = Felt::from_canonical(0x1234_5678_9abc_def1).unwrap();
    let t = pow2_table(w);
    let mut es = vec![0u64, 1, 2, 3, 0xFFFF, 0x1_0000, 0xFFFF_FFFF, 0x8000_0000, 0x5555_5555, 0xAAAA_AAAA];
    let mut v = 0x9e37_79b9_7f4a_7c15u64;
    for _ in 0..2_000 {
        v ^= v << 13;
        v ^= v >> 7;
        v ^= v << 17;
        es.push(v & 0xFFFF_FFFF);
    }
    for e in es {
        assert_eq!(pow_by_table(&t, e), w.exp(e), "e = {e}");
    }
}
