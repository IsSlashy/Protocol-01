//! The edges of `air.rs` the other suites do not reach (T1 of the frontier
//! run, 2026-11-04, mutation lane L1): `Invert::pow` on any exponent,
//! `Invert for Felt`, the public-input length guard of `quotient_part_at_z`,
//! and the split of the event rows between the phase-2 event parts.
//! (Ported to V61 in the T7 merge, 2026-11-04: Ext is F_p^4, the trace is
//! ProfileV61's, phase 2 has 4 parts with PHASE2_EVENT_BOUNDS.)
//!
//! `Invert::pow` is reached today only with n = 4,096, a power of two, so a
//! wrong bit test still gives the right value there; and the verifier runs on
//! Ext, so `Invert for Felt` is reached only by `ctx_at::<Felt>`. Both are
//! public and generic: these tests hold them to their meaning for every
//! input, against `Felt::exp`, `Ext::exp_u64` and the field inverse.

use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::shape::Shape;
use p01_compact_v2::{Error, Ext, Felt};
use p01_vjs::air::{ev_inv_into, quotient_part_at_z, Invert, PHASE2_EVENT_BOUNDS, PHASE2_PARTS};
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
    fn ext(&mut self) -> Ext {
        Ext::new(self.felt(), self.felt(), self.felt(), self.felt())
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
            assert_eq!(<Ext as Invert>::pow(y, e), y.exp_u64(e), "Ext, e = {e}");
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
        assert_eq!(y * <Ext as Invert>::invert(y).unwrap(), Ext::ONE);
    }
}

/// A random frame, point, coefficients and public inputs.
fn frame(r: &mut Rng) -> (Ext, Vec<Ext>, Vec<Ext>, Vec<Ext>, Vec<Felt>) {
    let z = r.ext();
    let cur: Vec<Ext> = (0..W_C).map(|_| r.ext()).collect();
    let nxt: Vec<Ext> = (0..W_C).map(|_| r.ext()).collect();
    let alphas: Vec<Ext> = (0..NUM_CONSTRAINTS).map(|_| r.ext()).collect();
    let pis: Vec<Felt> = (0..pi::COUNT).map(|_| r.felt()).collect();
    (z, cur, nxt, alphas, pis)
}

#[test]
fn a_short_public_input_list_is_refused_by_every_part() {
    let mut r = Rng(0x5401);
    let (z, cur, nxt, alphas, pis) = frame(&mut r);
    let g = ProfileV61::OMEGA_TRACE;
    let cur: &[Ext; W_C] = cur.as_slice().try_into().unwrap();
    let nxt: &[Ext; W_C] = nxt.as_slice().try_into().unwrap();
    for part in 0..PHASE2_PARTS {
        quotient_part_at_z(part, z, g, cur, nxt, &alphas, &pis).expect("the full list is accepted");
        for short in [0, 1, pi::COUNT - 1] {
            let e = quotient_part_at_z(part, z, g, cur, nxt, &alphas, &pis[..short]);
            assert!(matches!(e, Err(Error::PublicInputs)), "part {part}, {short} inputs: {e:?}");
        }
    }
}

#[test]
fn each_event_part_holds_its_own_event_rows() {
    // V48 had two event parts split at row 24; V61 has PHASE2_PARTS - 1 = 3, part k holding the event rows
    // PHASE2_EVENT_BOUNDS[k - 1]..PHASE2_EVENT_BOUNDS[k] (T7 merge port of this test).
    assert_eq!(PHASE2_EVENT_BOUNDS[0], 0);
    assert_eq!(PHASE2_EVENT_BOUNDS[PHASE2_PARTS - 1], NUM_EVENT_ROWS);
    let mut r = Rng(0x9a27);
    let g = ProfileV61::OMEGA_TRACE;
    for _ in 0..4 {
        let (z, cur, nxt, alphas, pis) = frame(&mut r);
        let cur: &[Ext; W_C] = cur.as_slice().try_into().unwrap();
        let nxt: &[Ext; W_C] = nxt.as_slice().try_into().unwrap();
        let mut ctx = Ctx::<Ext>::zero();
        ev_inv_into(z, g, &mut ctx.ev_inv).unwrap();
        let p: [Ext; pi::COUNT] = core::array::from_fn(|k| Ext::from_base(pis[k]));
        let mut seen = Vec::new();
        for k in 1..PHASE2_PARTS {
            let own = composition_events(&ctx, cur, nxt, &p, &alphas, PHASE2_EVENT_BOUNDS[k - 1], PHASE2_EVENT_BOUNDS[k]);
            assert_eq!(quotient_part_at_z(k, z, g, cur, nxt, &alphas, &pis).unwrap(), own, "part {k}");
            assert!(!seen.contains(&own), "part {k} differs from the earlier parts");
            seen.push(own);
        }
        let all = composition_events(&ctx, cur, nxt, &p, &alphas, 0, NUM_EVENT_ROWS);
        assert_eq!(seen.iter().fold(Ext::ZERO, |a, x| a + *x), all, "the event parts sum to every event row");
    }
}

fn limbs(x: Ext) -> [u64; 4] {
    let c = x.coeffs();
    [c[0].as_u64(), c[1].as_u64(), c[2].as_u64(), c[3].as_u64()]
}

/// The composition is a protocol constant: the deployed verifier and every prover in the field compute the same
/// q(z), so any change to it (a sign, a coefficient's channel, a selector) is a change of protocol and must be
/// deliberate. Values first recorded 2026-11-04 from master 5d2ef286 (V48: degree-3 extension, 3 parts);
/// re-recorded the same day at V61 (F_p^4, 4 parts) on the T7 merged tree, as planned for the proof-shape change of
/// T2. V61 left the constraints unchanged (27807eac); only the extension, the trace generator and the split changed.
#[test]
fn the_composition_is_frozen() {
    let mut r = Rng(0xc0_4105_17e);
    let (z, cur, nxt, alphas, pis) = frame(&mut r);
    let g = ProfileV61::OMEGA_TRACE;
    let cur: &[Ext; W_C] = cur.as_slice().try_into().unwrap();
    let nxt: &[Ext; W_C] = nxt.as_slice().try_into().unwrap();
    let got: Vec<[u64; 4]> = (0..PHASE2_PARTS).map(|k| limbs(quotient_part_at_z(k, z, g, cur, nxt, &alphas, &pis).unwrap())).collect();
    if std::env::var("P01_RECORD_KAT").is_ok() {
        println!("KAT {got:?}");
    }
    assert_eq!(got, KAT);
}

const KAT: [[u64; 4]; PHASE2_PARTS] = [
    [10_767_524_903_227_934_878, 3_658_680_151_687_426_020, 17_403_468_844_692_604_064, 9_379_082_750_101_047_477],
    [3_215_515_276_049_240_475, 7_435_961_348_731_886_048, 16_918_981_798_086_890_507, 14_177_854_028_434_633_777],
    [7_073_267_826_927_891_621, 16_101_403_276_924_872_607, 12_581_097_176_973_993_525, 2_652_964_473_614_285_852],
    [4_699_446_832_306_771_967, 14_688_356_317_058_510_634, 10_549_179_493_901_246_732, 7_863_763_332_925_227_349],
];
