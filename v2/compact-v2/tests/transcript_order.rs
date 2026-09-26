//! The transcript order of SPEC.md §5, checked two ways (feature `test-air`):
//!
//! 1. An independent replay, written here with the low-level
//!    `p01_transcript_v2::Transcript` (explicit step tags and round numbers,
//!    none of `StarkTranscript`'s bookkeeping), reproduces every challenge of
//!    `verify::replay_transcript` and its final state on an honest proof.
//! 2. Each challenge depends on exactly the prover messages before it: a
//!    change to one header field moves the challenges drawn after it and none
//!    drawn before it.

#![cfg(feature = "test-air")]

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

fn independent_replay(digest: &[u8; 32], proof: &[u8], check_pow: bool) -> Option<Replay> {
    let field = |off: usize, len: usize| &proof[off..off + len];
    let mut t = Transcript::<H>::new(digest);
    // 1. TRACE_COMMIT (the cap binds R too).
    t.absorb(Step::TraceCommit, 0, field(H_TRACE_CAP, COMMITMENT_BYTES));
    // 2. COMPOSITION_COEFFS: 64.
    let mut alphas = vec![Ext3::ZERO; 64];
    t.challenge_exts(Step::CompositionCoeffs, 0, &mut alphas);
    // 3. QUOTIENT_COMMIT.
    t.absorb(Step::QuotientCommit, 0, field(H_QUOTIENT_CAP, COMMITMENT_BYTES));
    // 4. OOD_POINT.
    let z = t.challenge_ood_point();
    // 5. OOD_EVALS: 70 values, T(z), T(z·g), chunks(z).
    t.absorb(Step::OodEvals, 0, field(H_OOD, 70 * 24));
    // 6. DEEP_COEFFS: gamma_0..30, delta_0..7, beta_0 (option B: 40).
    let mut deep = vec![Ext3::ZERO; 40];
    t.challenge_exts(Step::DeepCoeffs, 0, &mut deep);
    // 7. Layers 1..4: FRI_LAYER_COMMIT round i-1, then FRI_FOLD round i-1.
    let mut betas = vec![deep[39]];
    for i in 1..=4u32 {
        t.absorb(Step::FriLayerCommit, i - 1, field(h_fri_cap(i as usize), COMMITMENT_BYTES));
        betas.push(t.challenge_ext(Step::FriFold, i - 1));
    }
    // 8. FRI_FINAL_POLY: 32 coefficients.
    t.absorb(Step::FriFinalPoly, 0, field(H_FINAL_POLY, 32 * 24));
    // 9. GRINDING: the nonce, 16 bits.
    let mut nonce = [0u8; 8];
    nonce.copy_from_slice(field(H_POW_NONCE, 8));
    if check_pow {
        if !t.check_pow(16, u64::from_le_bytes(nonce)) {
            return None;
        }
    } else {
        t.absorb(Step::Grinding, 0, &nonce);
    }
    // 10. QUERY_POSITIONS: 36 in [0, 32,768).
    let mut positions = vec![0u64; 36];
    t.challenge_indices(Step::QueryPositions, 0, NonZeroU64::new(32_768).unwrap(), &mut positions);
    Some(Replay { alphas, z, deep, betas, positions, state: t.state() })
}

#[test]
fn the_verifier_replays_the_documented_order() {
    let proof = spend_proof();
    let digest = spend_digest(proof);
    let ours = independent_replay(&digest, proof, true).expect("the honest nonce passes");
    let ch = replay_transcript::<H>(&digest, &ProofView::new(proof).unwrap()).expect("replay");
    assert_eq!(ours.alphas, ch.alphas.to_vec());
    assert_eq!(ours.z, ch.z);
    assert!(!ch.z.is_base(), "z lies outside F_p");
    assert_eq!(&ours.deep[..31], &ch.deep.gamma[..]);
    assert_eq!(&ours.deep[31..39], &ch.deep.delta[..]);
    assert_eq!(ours.deep[39], ch.deep.beta0);
    assert_eq!(ours.betas, ch.betas.to_vec());
    assert_eq!(ours.positions, ch.positions.to_vec());
    assert!(ch.positions.iter().all(|&p| p < LDE_SIZE as u64));
    assert_eq!(ours.state, ch.final_state, "the receipt state is the documented schedule's");
    // The constants the schedule uses are the crate's.
    assert_eq!(
        (NUM_COMPOSITION_COEFFS, NUM_OOD_EVALS, NUM_DEEP_COEFFS, FINAL_POLY_LEN, NUM_QUERIES, LDE_SIZE),
        (64, 70, 40, 32, 36, 32_768)
    );
}

#[test]
fn each_challenge_depends_on_exactly_the_messages_before_it() {
    let proof = spend_proof();
    let digest = spend_digest(proof);
    let base = independent_replay(&digest, proof, false).unwrap();
    let with = |off: usize| {
        let mut t = proof.to_vec();
        t[off] ^= 0x01;
        independent_replay(&digest, &t, false).unwrap()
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
    let r = with(H_OOD + 24 * 69);
    assert_eq!((r.alphas.clone(), r.z), (base.alphas.clone(), base.z));
    assert_ne!(r.deep, base.deep);
    assert_ne!(r.betas[0], base.betas[0]);
    assert_ne!(r.positions, base.positions);

    // FRI layer i's cap: betas 0..i-1 fixed, beta_i and after move.
    for i in 1..=FRI_COMMITTED_LAYERS {
        let r = with(h_fri_cap(i) + 31);
        assert_eq!(r.deep, base.deep, "layer {i}");
        assert_eq!(r.betas[..i], base.betas[..i], "layer {i}");
        assert_ne!(r.betas[i], base.betas[i], "layer {i}");
        assert_ne!(r.positions, base.positions, "layer {i}");
    }

    // The final polynomial and the nonce: every beta fixed, the positions move.
    for off in [H_FINAL_POLY + 100, H_POW_NONCE] {
        let r = with(off);
        assert_eq!(r.betas, base.betas);
        assert_ne!(r.positions, base.positions);
    }

    // The queries are never absorbed: they cannot move a challenge.
    let r = with(query_offset(17) + 40);
    assert_eq!(r, base);
}
