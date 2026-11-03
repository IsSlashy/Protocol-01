//! The edges of `air.rs` the other suites do not reach (T1 of the frontier
//! run, 2026-11-04, mutation lane L1): `Invert::pow` on any exponent,
//! `Invert for Felt`, the public-input length guard of `quotient_part_at_z`,
//! and the split of the event rows between phase-2 parts 1 and 2.
//!
//! `Invert::pow` is reached today only with n = 4,096, a power of two, so a
//! wrong bit test still gives the right value there; and the verifier runs on
//! Ext3, so `Invert for Felt` is reached only by `ctx_at::<Felt>`. Both are
//! public and generic: these tests hold them to their meaning for every
//! input, against `Felt::exp`, `Ext3::exp_u64` and the field inverse.

use p01_compact_v2::params::ProfileV48;
use p01_compact_v2::shape::Shape;
use p01_compact_v2::{Error, Ext3};
use p01_ext3::Felt;
use p01_vjs::air::{ev_inv_into, quotient_part_at_z, Invert, PHASE2_EVENT_SPLIT, PHASE2_PARTS};
use p01_vjs::constraints::{composition_events, Ctx, NUM_CONSTRAINTS};
use p01_vjs::layout::{NUM_EVENT_ROWS, W_C};
use p01_vjs::native::pi;

/// splitmix64: a fixed, reproducible stream.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn felt(&mut self) -> Felt {
        Felt::from_u64_reduced(self.next())
    }
    fn ext(&mut self) -> Ext3 {
        Ext3::new(self.felt(), self.felt(), self.felt())
    }
}

fn exponents(r: &mut Rng) -> Vec<u64> {
    let mut e = vec![0, 1, 2, 3, 5, 6, 7, 4_095, 4_096, 4_097, 12_345, u64::MAX, u64::MAX - 1, 1 << 63, (1 << 63) + 1];
    e.extend((0..40).map(|_| r.next()));
    e.extend((0..40).map(|_| r.next() % 100_000));
    e
}

#[test]
fn invert_pow_is_the_power_for_every_exponent() {
    let mut r = Rng(0x41_7e_d9e5);
    for _ in 0..16 {
        let x = r.felt();
        let y = r.ext();
        for e in exponents(&mut r) {
            assert_eq!(<Felt as Invert>::pow(x, e), x.exp(e), "Felt, e = {e}");
            assert_eq!(<Ext3 as Invert>::pow(y, e), y.exp_u64(e), "Ext3, e = {e}");
        }
    }
}

#[test]
fn invert_for_felt_is_the_inverse() {
    let mut r = Rng(0x1e_47);
    assert_eq!(<Felt as Invert>::invert(Felt::ZERO), None);
    assert_eq!(<Felt as Invert>::invert(Felt::ONE), Some(Felt::ONE));
    for _ in 0..1_000 {
        let x = r.felt();
        if x.is_zero() {
            continue;
        }
        let i = <Felt as Invert>::invert(x).expect("x != 0 has an inverse");
        assert_eq!(x * i, Felt::ONE);
    }
    for _ in 0..200 {
        let y = r.ext();
        if y.is_zero() {
            continue;
        }
        assert_eq!(y * <Ext3 as Invert>::invert(y).unwrap(), Ext3::ONE);
    }
}

/// A random frame, point, coefficients and public inputs.
fn frame(r: &mut Rng) -> (Ext3, Vec<Ext3>, Vec<Ext3>, Vec<Ext3>, Vec<Felt>) {
    let z = r.ext();
    let cur: Vec<Ext3> = (0..W_C).map(|_| r.ext()).collect();
    let nxt: Vec<Ext3> = (0..W_C).map(|_| r.ext()).collect();
    let alphas: Vec<Ext3> = (0..NUM_CONSTRAINTS).map(|_| r.ext()).collect();
    let pis: Vec<Felt> = (0..pi::COUNT).map(|_| r.felt()).collect();
    (z, cur, nxt, alphas, pis)
}

#[test]
fn a_short_public_input_list_is_refused_by_every_part() {
    let mut r = Rng(0x5401);
    let (z, cur, nxt, alphas, pis) = frame(&mut r);
    let g = ProfileV48::OMEGA_TRACE;
    let cur: &[Ext3; W_C] = cur.as_slice().try_into().unwrap();
    let nxt: &[Ext3; W_C] = nxt.as_slice().try_into().unwrap();
    for part in 0..PHASE2_PARTS {
        quotient_part_at_z(part, z, g, cur, nxt, &alphas, &pis).expect("the full list is accepted");
        for short in [0, 1, pi::COUNT - 1] {
            let e = quotient_part_at_z(part, z, g, cur, nxt, &alphas, &pis[..short]);
            assert!(matches!(e, Err(Error::PublicInputs)), "part {part}, {short} inputs: {e:?}");
        }
    }
}

#[test]
fn part_one_holds_the_event_rows_before_the_split_and_part_two_the_rest() {
    let mut r = Rng(0x9a27);
    let g = ProfileV48::OMEGA_TRACE;
    for _ in 0..4 {
        let (z, cur, nxt, alphas, pis) = frame(&mut r);
        let cur: &[Ext3; W_C] = cur.as_slice().try_into().unwrap();
        let nxt: &[Ext3; W_C] = nxt.as_slice().try_into().unwrap();
        let mut ctx = Ctx::<Ext3>::zero();
        ev_inv_into(z, g, &mut ctx.ev_inv).unwrap();
        let p: [Ext3; pi::COUNT] = core::array::from_fn(|k| Ext3::from_base(pis[k]));
        let first = composition_events(&ctx, cur, nxt, &p, &alphas, 0, PHASE2_EVENT_SPLIT);
        let rest = composition_events(&ctx, cur, nxt, &p, &alphas, PHASE2_EVENT_SPLIT, NUM_EVENT_ROWS);
        assert_eq!(quotient_part_at_z(1, z, g, cur, nxt, &alphas, &pis).unwrap(), first);
        assert_eq!(quotient_part_at_z(2, z, g, cur, nxt, &alphas, &pis).unwrap(), rest);
        assert_ne!(first, rest);
    }
}
