//! WP7 V6 and V7 (compact-v2 SPEC 12.7) on the VJS AIR at V61, n = 4,096:
//! the simulator S_v2^ROM run on real VJS statements (okinds 0, 1 and 2),
//! its output through the real verifier with a programmed SHA-256 (V7), and
//! the relation battery on honest and simulated proofs at one fixed
//! challenge tuple with a forced coincidence g·x_a = x_b (V6). Each check
//! has a positive control that must fail.
#![cfg(feature = "prover")]
mod common;
mod zk;

use common::*;
use p01_compact_v2::test_air::HashDrbg;
use p01_compact_v2::verify::verify_proof;
use p01_transcript_v2::Sha2Backend;
use zk::*;

/// The law of the honest nonce at g = 20 grinding bits: the first success of
/// a trial that succeeds with probability 2^-20 (20 zero bits of 3 bytes).
fn geometric_nu(rng: &mut HashDrbg) -> u64 {
    use p01_compact_v2::prover::Csprng;
    let mut n = 0u64;
    loop {
        let mut b = [0u8; 3];
        rng.fill_bytes(&mut b);
        if b[0] == 0 && b[1] == 0 && b[2] & 0x0F == 0 {
            return n;
        }
        n += 1;
    }
}

fn verifies(proof: &[u8], sc: &Scenario) -> bool {
    verify_proof::<A, Prog>(proof, &statement::<S>(&sc.p), &DEPLOYMENT, &SUBMITTER).is_ok()
}

#[test]
fn v7_the_simulated_proof_passes_every_fragment_and_phase_2_for_each_okind() {
    for (name, sc) in [("payment", payment()), ("claim", claim()), ("envelope_draw", envelope_draw())] {
        let mut rng = HashDrbg::new(seed(&format!("v7-sim-{name}")));
        let nu = geometric_nu(&mut rng);
        oracle::set(Some(program(&format!("v7-{name}"), None, nu)));
        let sim = sim::simulate(&sc.p, &mut rng, true);
        assert!(verifies(&sim, &sc), "{name}: S_v2^ROM output must verify (all fragments and phase 2)");
        // Controls: one OOD byte changed, or the oracle unprogrammed, must fail.
        let mut bad = sim.clone();
        bad[p01_compact_v2::layout::H_OOD] ^= 1;
        assert!(!verifies(&bad, &sc), "{name}: control, a changed OOD value");
        oracle::set(None);
        assert!(!verifies(&sim, &sc), "{name}: control, the real SHA-256 refuses the programmed proof");
        println!("V7 {name}: nu {nu}, simulated proof verifies in all fragments and phase 2; controls refused");
    }
}

#[test]
fn v6_the_relation_battery_holds_on_honest_and_simulated_proofs_and_catches_an_unmerged_simulator() {
    let a = 12_345;
    let sc = payment();
    oracle::set(Some(program("v6", Some(positions_with_coincidence(a)), 5)));
    let hp = prove_h::<Prog>(&honest(&sc), &mut rng("v6-honest"));
    let c_h = battery::<Prog>(&hp, &sc.p).expect("honest proof: every relation holds");
    let mut srng = HashDrbg::new(seed("v6-sim"));
    let sim = sim::simulate(&sc.p, &mut srng, true);
    let c_s = battery::<Prog>(&sim, &sc.p).expect("S_v2: every relation holds");
    // The same challenges in both worlds.
    assert_eq!(challenges_h::<Prog>(&hp, &sc.p).positions, challenges_h::<Prog>(&sim, &sc.p).positions);
    assert_eq!(c_h, c_s);
    assert!(c_h >= 2, "the forced coincidence is checked at x_a and -x_a, got {c_h}");
    // Negative control: a simulator that draws T(g·x_a) afresh.
    let bad = sim::simulate(&sc.p, &mut srng, false);
    let e = battery::<Prog>(&bad, &sc.p).expect_err("an unmerged simulator must be caught");
    assert!(e.contains("per-row identity"), "{e}");
    println!("V6 honest and S_v2: phase 2, {c_h} per-row identities at coincidences, all fragments: hold; unmerged control: {e}");
    // Honest proofs at real challenges (the real SHA-256), each okind.
    oracle::set(None);
    for (name, sc) in [("claim", claim()), ("envelope_take_back", envelope_take_back())] {
        let pr = prove_h::<Sha2Backend>(&honest(&sc), &mut rng(&format!("v6-real-{name}")));
        let c = battery::<Sha2Backend>(&pr, &sc.p).expect("honest proof at real challenges");
        println!("V6 {name} at real challenges: holds, {c} coincidences");
    }
}
