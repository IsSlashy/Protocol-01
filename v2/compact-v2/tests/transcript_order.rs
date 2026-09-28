//! The transcript order of SPEC.md §5, checked two ways (feature `test-air`),
//! on each proof shape:
//!
//! 1. An independent replay, written here with the low-level
//!    `p01_transcript_v2::Transcript` (explicit step tags and round numbers,
//!    none of `StarkTranscript`'s bookkeeping, the counts written from SPEC
//!    §5 as numbers), reproduces every challenge of `verify::replay_transcript`
//!    and its final state on an honest proof.
//! 2. Each challenge depends on exactly the prover messages before it: a
//!    change to one header field moves the challenges drawn after it and none
//!    drawn before it.
#![cfg(feature = "test-air")]

#[macro_use]
mod each_shape;
mod common;

use std::num::NonZeroU64;

use common::*;
use p01_compact_v2::layout::*;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::verify::replay_transcript;
use p01_compact_v2::Ext3;
use p01_transcript_v2::{Sha2Backend as H, Step, Transcript};

/// Every challenge in draw order, from the low-level transcript, following
/// the numbered list of SPEC §5 literally.
#[derive(Clone, Debug, PartialEq)]
struct Replay {
    alphas: Vec<Ext3>,
    z: Ext3,
    deep: Vec<Ext3>,
    betas: Vec<Ext3>,
    positions: Vec<u64>,
    state: [u8; 32],
}

fn independent_replay<S: Fixture>(digest: &[u8; 32], proof: &[u8], check_pow: bool) -> Option<Replay> {
    let field = |off: usize, len: usize| &proof[off..off + len];
    let mut t = Transcript::<H>::new(digest);
    // 1. TRACE_COMMIT (the cap binds R too).
    t.absorb(Step::TraceCommit, 0, field(H_TRACE_CAP, COMMITMENT_BYTES));
    // 2. COMPOSITION_COEFFS: C of them (R: 64; V48 and V36: 256).
    let mut alphas = vec![Ext3::ZERO; S::SPEC_NUM_COMPOSITION_COEFFS];
    t.challenge_exts(Step::CompositionCoeffs, 0, &mut alphas);
    // 3. QUOTIENT_COMMIT.
    t.absorb(Step::QuotientCommit, 0, field(H_QUOTIENT_CAP, COMMITMENT_BYTES));
    // 4. OOD_POINT.
    let z = t.challenge_ood_point();
    // 5. OOD_EVALS: 2 w_c + 8 values, T(z), T(z·g), chunks(z) (R: 70; V48 and V36: 130).
    t.absorb(Step::OodEvals, 0, field(H_OOD, S::SPEC_NUM_OOD_EVALS * 24));
    // 6. DEEP_COEFFS: gamma_c, delta_0..7, beta_0 (option B: R 40; V48 and V36 70).
    let mut deep = vec![Ext3::ZERO; S::SPEC_NUM_DEEP_COEFFS];
    t.challenge_exts(Step::DeepCoeffs, 0, &mut deep);
    // 7. Layers 1..4: FRI_LAYER_COMMIT round i-1, then FRI_FOLD round i-1.
    let mut betas = vec![deep[S::SPEC_NUM_DEEP_COEFFS - 1]];
    for i in 1..=4u32 {
        t.absorb(Step::FriLayerCommit, i - 1, field(S::SPEC_H_FRI_CAPS[i as usize - 1], COMMITMENT_BYTES));
        betas.push(t.challenge_ext(Step::FriFold, i - 1));
    }
    // 8. FRI_FINAL_POLY: n / 32 coefficients (R: 32; V48 and V36: 128).
    t.absorb(Step::FriFinalPoly, 0, field(S::SPEC_H_FINAL_POLY, S::SPEC_FINAL_POLY_LEN * 24));
    // 9. GRINDING: the nonce, 16 bits.
    let mut nonce = [0u8; 8];
    nonce.copy_from_slice(field(S::SPEC_H_POW_NONCE, 8));
    if check_pow {
        if !t.check_pow(16, u64::from_le_bytes(nonce)) {
            return None;
        }
    } else {
        t.absorb(Step::Grinding, 0, &nonce);
    }
    // 10. QUERY_POSITIONS: q in [0, |D0|) (R: 36 in 32,768; V48: 48 in 131,072; V36: 36 in 131,072).
    let mut positions = vec![0u64; S::SPEC_NUM_QUERIES];
    t.challenge_indices(Step::QueryPositions, 0, NonZeroU64::new(S::SPEC_LDE_SIZE as u64).unwrap(), &mut positions);
    Some(Replay { alphas, z, deep, betas, positions, state: t.state() })
}

shape_tests!(the_verifier_replays_the_documented_order, each_challenge_depends_on_exactly_the_messages_before_it);

fn the_verifier_replays_the_documented_order<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    let ours = independent_replay::<S>(&digest, proof, true).expect("the honest nonce passes");
    let ch = replay_transcript::<S, H>(&digest, &ProofView::<S>::new(proof).unwrap()).expect("replay");
    let wc = S::SPEC_CONSTRAINED_COLUMNS;
    assert_eq!(ours.alphas, ch.alphas.as_ref().to_vec());
    assert_eq!(ours.z, ch.z);
    assert!(!ch.z.is_base(), "z lies outside F_p");
    assert_eq!(&ours.deep[..wc], ch.deep.gamma.as_ref());
    assert_eq!(&ours.deep[wc..wc + 8], &ch.deep.delta[..]);
    assert_eq!(ours.deep[wc + 8], ch.deep.beta0);
    assert_eq!(ours.betas, ch.betas.to_vec());
    assert_eq!(ours.positions, ch.positions.as_ref().to_vec());
    assert!(ch.positions.as_ref().iter().all(|&p| p < S::LDE_SIZE as u64));
    assert_eq!(ours.state, ch.final_state, "the receipt state is the documented schedule's");
    // The constants the schedule uses are the crate's.
    assert_eq!(
        (S::NUM_COMPOSITION_COEFFS, S::NUM_OOD_EVALS, S::NUM_DEEP_COEFFS, S::FINAL_POLY_LEN, S::NUM_QUERIES, S::LDE_SIZE),
        (
            S::SPEC_NUM_COMPOSITION_COEFFS,
            S::SPEC_NUM_OOD_EVALS,
            S::SPEC_NUM_DEEP_COEFFS,
            S::SPEC_FINAL_POLY_LEN,
            S::SPEC_NUM_QUERIES,
            S::SPEC_LDE_SIZE
        )
    );
}

fn each_challenge_depends_on_exactly_the_messages_before_it<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    let base = independent_replay::<S>(&digest, proof, false).unwrap();
    let with = |off: usize| {
        let mut t = proof.to_vec();
        t[off] ^= 0x01;
        independent_replay::<S>(&digest, &t, false).unwrap()
    };

    // The trace cap moves every challenge.
    let r = with(H_TRACE_CAP + 5);
    assert_ne!(r.alphas, base.alphas);
    assert_ne!(r.z, base.z);

    // The quotient cap: not the alphas; z and everything after.
    let r = with(H_QUOTIENT_CAP + 700);
    assert_eq!(r.alphas, base.alphas);
    assert_ne!(r.z, base.z);
    assert_ne!(r.deep, base.deep);

    // The OOD values: not the alphas, not z; the DEEP draw (beta_0 included) and after.
    let r = with(H_OOD + 24 * (S::SPEC_NUM_OOD_EVALS - 1));
    assert_eq!((r.alphas.clone(), r.z), (base.alphas.clone(), base.z));
    assert_ne!(r.deep, base.deep);
    assert_ne!(r.betas[0], base.betas[0]);
    assert_ne!(r.positions, base.positions);

    // FRI layer i's cap: betas 0..i-1 fixed, beta_i and after move.
    for i in 1..=FRI_COMMITTED_LAYERS {
        let r = with(h_fri_cap::<S>(i) + 31);
        assert_eq!(r.deep, base.deep, "layer {i}");
        assert_eq!(r.betas[..i], base.betas[..i], "layer {i}");
        assert_ne!(r.betas[i], base.betas[i], "layer {i}");
        assert_ne!(r.positions, base.positions, "layer {i}");
    }

    // The final polynomial and the nonce: every beta fixed, the positions move.
    for off in [S::H_FINAL_POLY + 100, S::H_POW_NONCE] {
        let r = with(off);
        assert_eq!(r.betas, base.betas);
        assert_ne!(r.positions, base.positions);
    }

    // The queries are never absorbed: they cannot move a challenge.
    let r = with(query_offset::<S>(17) + 40);
    assert_eq!(r, base);
}
