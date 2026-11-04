//! A refused call leaves the transcript exactly as it was (gate WP2+WP3, 2026-09-23, item 3).
//! Tests taken from the round-2 break verifier (logs/verify-wp3-break-r2/edges/), where each one
//! kills a mutant that survived the lane's suite:
//! * B20: a refused PoW nonce still advanced the step to QueryPositions;
//! * B21: a refused PoW nonce was absorbed anyway (state mutated);
//! * B22: a wrong composition-coefficient count ratcheted the state before the refusal;
//! * V55: `leading_zero_bits` counted whole zero bytes only.
//!
//! (V35, V36, B25a, B25b, the four untested `Params::valid` clauses, are in
//! `order_and_encoding.rs::params_are_validated`.)
use p01_ext4::Ext4;
use p01_transcript_v2::{leading_zero_bits, Error, Params, Sha2Backend, StarkTranscript, Step};

type T = StarkTranscript<Sha2Backend>;

fn params() -> Params {
    Params {
        commitment_bytes: 32,
        num_composition_coeffs: 2,
        num_ood_evals: 2,
        num_deep_coeffs: 2,
        num_fri_layers: 1,
        fri_final_poly_len: 2,
        grinding_bits: 16,
        num_queries: 36,
        lde_domain_size: 1 << 15,
    }
}

/// Runs every step up to (not including) grinding.
fn to_grinding(t: &mut T, p: &Params) {
    t.commit_trace(&vec![1u8; p.commitment_bytes]).unwrap();
    let mut c = vec![Ext4::ZERO; p.num_composition_coeffs];
    t.draw_composition_coeffs(&mut c).unwrap();
    t.commit_quotient(&vec![2u8; p.commitment_bytes]).unwrap();
    t.draw_ood_point().unwrap();
    t.absorb_ood_evals(&vec![0u8; 32 * p.num_ood_evals]).unwrap();
    let mut d = vec![Ext4::ZERO; p.num_deep_coeffs];
    t.draw_deep_coeffs(&mut d).unwrap();
    for _ in 0..p.num_fri_layers {
        t.commit_fri_layer(&vec![3u8; p.commitment_bytes]).unwrap();
        t.draw_fri_fold().unwrap();
    }
    t.absorb_fri_final_poly(&vec![0u8; 32 * p.fri_final_poly_len]).unwrap();
}

#[test]
fn refused_pow_nonce_leaves_step_and_state_unchanged() {
    let p = params();
    let mut clean = T::new(&[7; 32], p).unwrap();
    to_grinding(&mut clean, &p);
    let good = clean.grind().unwrap(); // the smallest valid nonce
    assert!(good > 0, "this seed must need at least one refused nonce");

    let mut t = T::new(&[7; 32], p).unwrap();
    to_grinding(&mut t, &p);
    let s0 = t.state();
    assert_eq!(t.verify_pow(good - 1), Err(Error::PowRejected));
    assert_eq!(t.state(), s0, "a refused PoW nonce mutated the state (B21)");
    let mut q = vec![0u64; p.num_queries];
    assert!(
        matches!(t.draw_query_positions(&mut q), Err(Error::OutOfOrder { expected: Some(Step::Grinding), .. })),
        "a refused PoW nonce advanced the step (B20)"
    );
    assert_eq!(t.state(), s0);
    // the good nonce still works afterwards, and gives the same transcript as a clean run
    t.verify_pow(good).unwrap();
    assert_eq!(t.state(), clean.state());
}

#[test]
fn refused_composition_count_leaves_state_unchanged() {
    let p = params();
    let mut t = T::new(&[7; 32], p).unwrap();
    t.commit_trace(&[1u8; 32]).unwrap();
    let s0 = t.state();
    for n in [0usize, 1, 3, 64] {
        let mut c = vec![Ext4::ZERO; n];
        assert!(
            matches!(t.draw_composition_coeffs(&mut c), Err(Error::WrongLength { step: Step::CompositionCoeffs, .. })),
            "count {n}"
        );
        assert_eq!(t.state(), s0, "a refused composition draw (count {n}) mutated the state (B22)");
    }
    // the right count still draws the same coefficients as a transcript that never saw a refusal
    let mut fresh = T::new(&[7; 32], p).unwrap();
    fresh.commit_trace(&[1u8; 32]).unwrap();
    let (mut a, mut b) = (vec![Ext4::ZERO; 2], vec![Ext4::ZERO; 2]);
    t.draw_composition_coeffs(&mut a).unwrap();
    fresh.draw_composition_coeffs(&mut b).unwrap();
    assert_eq!(a, b);
}

#[test]
fn leading_zero_bits_is_exact() {
    let mut h = [0u8; 32];
    assert_eq!(leading_zero_bits(&h), 256);
    h[0] = 0x80;
    assert_eq!(leading_zero_bits(&h), 0);
    h[0] = 0x01;
    assert_eq!(leading_zero_bits(&h), 7);
    h[0] = 0;
    h[2] = 0x10;
    assert_eq!(leading_zero_bits(&h), 19); // 2 zero bytes + 3 zero bits (V55 gave 16)
    h[2] = 0;
    h[31] = 1;
    assert_eq!(leading_zero_bits(&h), 255);
    // every single-bit position
    for bit in 0..256u32 {
        let mut h = [0u8; 32];
        h[(bit / 8) as usize] = 0x80 >> (bit % 8);
        assert_eq!(leading_zero_bits(&h), bit);
    }
}
