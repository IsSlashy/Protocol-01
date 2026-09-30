//! compact-v2 SPEC 16 on the real AIR: each check of the verifier on a VJS
//! proof that only that check can refuse (the tests of compact-v2's
//! `tests/verifier_checks.rs`), on profile V48 and on the V36 fallback:
//!
//! - the FRI terminal check: a prover fault in the final polynomial;
//! - phase 2 inside `finalize` and `verify_proof`: the VJS composition plus a
//!   constant, still of low degree, so every receipt is valid;
//! - the circuit check of `finalize`: a proof of the shape's test-only circuit
//!   with valid receipts, finalized under the VJS AIR;
//! - the decoders of a fragment: a FRI sibling limb at or above p is refused as
//!   non-canonical at its offset, before any Merkle check reads it.
#![cfg(feature = "prover")]
mod common;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::layout::*;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::prover::{prove, prove_with_fault, AirProver, Fault, ProverInput, TraceLde};
use p01_compact_v2::shape::{fragment_queries, FixedArray};
use p01_compact_v2::statement::{digest_for_proof, PublicStatement};
use p01_compact_v2::test_air::{build_trace, test_num_pi, TestAir, TEST_CIRCUIT_ALT};
use p01_compact_v2::verify::{finalize, replay_transcript, verify_fragment, verify_proof, FragmentReceipt};
use p01_compact_v2::{Error, Ext3, Felt, Shape};
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::VjsAir;

macro_rules! both_shapes {
    ($($name:ident),* $(,)?) => {
        $(
            mod $name {
                #[test]
                fn profile_v48() {
                    super::$name::<p01_compact_v2::params::ProfileV48>()
                }
                #[test]
                fn profile_v36() {
                    super::$name::<p01_compact_v2::params::ProfileV36>()
                }
            }
        )*
    };
}

fn receipts<S: Shape>(digest: &[u8; 32], proof: &[u8]) -> S::Receipts {
    let mut r = S::Receipts::filled(FragmentReceipt::EMPTY);
    for (f, rc) in r.as_mut().iter_mut().enumerate() {
        *rc = verify_fragment::<S, H>(digest, proof, f).unwrap_or_else(|e| panic!("fragment {f}: {e:?}"));
    }
    r
}

both_shapes!(
    the_terminal_check_refuses_a_final_polynomial_that_disagrees_with_the_last_fold,
    finalize_and_verify_proof_refuse_valid_receipts_when_the_vjs_identity_fails_at_z,
    finalize_refuses_a_statement_of_another_circuit_even_with_valid_receipts,
    a_fragment_refuses_a_fri_sibling_limb_at_or_above_p,
);

fn input_of<'a, S: Shape>(b: &'a p01_vjs::trace::Built, st: &'a PublicStatement<S>) -> ProverInput<'a, S> {
    ProverInput { trace: &b.trace, public_inputs: st, deployment: &DEPLOYMENT, submitter: &SUBMITTER }
}

fn the_terminal_check_refuses_a_final_polynomial_that_disagrees_with_the_last_fold<S: Shape>() {
    let sc = envelope_draw();
    let b = honest(&sc);
    let st = statement::<S>(&b.public);
    let index = 5;
    let fault = Fault::FinalPolyCoeff { index, delta: Ext3::ONE };
    let faulty = prove_with_fault::<VjsAir<S>, H, _>(&input_of(&b, &st), &mut rng("terminal"), fault).expect("faulty");
    let honest_p = prove::<VjsAir<S>, H, _>(&input_of(&b, &st), &mut rng("terminal")).expect("honest twin");
    let c = S::H_FINAL_POLY + index * EXT_BYTES;
    assert!(faulty[..c] == honest_p[..c]);
    assert!(faulty[c..c + EXT_BYTES] != honest_p[c..c + EXT_BYTES]);
    let digest = digest_for_proof::<S, H>(&faulty, &st, &DEPLOYMENT, &SUBMITTER).unwrap();
    assert!(replay_transcript::<S, H>(&digest, &ProofView::<S>::new(&faulty).unwrap()).is_ok());
    for f in 0..S::NUM_FRAGMENTS {
        let lowest = fragment_queries::<S>(f).0 as u8;
        assert_eq!(verify_fragment::<S, H>(&digest, &faulty, f), Err(Error::Terminal { query: lowest }), "fragment {f}");
    }
    assert_eq!(verify_proof::<VjsAir<S>, H>(&faulty, &st, &DEPLOYMENT, &SUBMITTER), Err(Error::Terminal { query: 0 }));
    assert_eq!(verify_proof::<VjsAir<S>, H>(&honest_p, &st, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(CIRCUIT_VJS));
}

const OFFSET: Ext3 = Ext3::ONE;

/// A forger's AIR: the VJS composition plus a constant.
struct Offset<S: Shape>(core::marker::PhantomData<S>);

impl<S: Shape> AirV2 for Offset<S> {
    type Shape = S;
    const CIRCUIT_ID: u16 = CIRCUIT_VJS;
    const NUM_PUBLIC_INPUTS: usize = 40;
    const NUM_CONSTRAINTS: usize = <VjsAir<S> as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(z: Ext3, cur: &S::Cols, next: &S::Cols, alphas: &S::Alphas, pi: &S::PiFelts) -> Result<Ext3, Error> {
        Ok(<VjsAir<S> as AirV2>::quotient_at_z(z, cur, next, alphas, pi)? + OFFSET)
    }
}

impl<S: Shape> AirProver for Offset<S> {
    const WITNESS_ROWS: usize = <VjsAir<S> as AirProver>::WITNESS_ROWS;
    fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &S::Alphas, pi: &S::PiFelts) -> Vec<Ext3> {
        let mut q = <VjsAir<S> as AirProver>::composition_on_lde(lde, alphas, pi);
        for v in q.iter_mut() {
            *v += OFFSET;
        }
        q
    }
}

fn finalize_and_verify_proof_refuse_valid_receipts_when_the_vjs_identity_fails_at_z<S: Shape>() {
    let b = honest(&payment());
    let st = statement::<S>(&b.public);
    let forged = prove::<Offset<S>, H, _>(&input_of(&b, &st), &mut rng("offset")).expect("q + 1 is of low degree too");
    let digest = digest_for_proof::<S, H>(&forged, &st, &DEPLOYMENT, &SUBMITTER).unwrap();
    let r = receipts::<S>(&digest, &forged);
    assert_eq!(finalize::<VjsAir<S>, H>(&forged, &st, &DEPLOYMENT, &SUBMITTER, &r), Err(Error::Phase2Mismatch));
    assert_eq!(verify_proof::<VjsAir<S>, H>(&forged, &st, &DEPLOYMENT, &SUBMITTER), Err(Error::Phase2Mismatch));
    assert_eq!(finalize::<Offset<S>, H>(&forged, &st, &DEPLOYMENT, &SUBMITTER, &r), Ok((CIRCUIT_VJS, digest)));
}

fn finalize_refuses_a_statement_of_another_circuit_even_with_valid_receipts<S: Shape>() {
    // The shape's test-only circuit (36 public inputs), proved by the test AIR.
    let npi = test_num_pi(TEST_CIRCUIT_ALT);
    let mut limbs = S::PiLimbs::filled(0);
    for (i, l) in limbs.as_mut().iter_mut().enumerate().take(npi) {
        *l = 1 + i as u64;
    }
    let st = PublicStatement::<S>::new(TEST_CIRCUIT_ALT, limbs);
    let mut src = rng("alt");
    let mut secret = vec![Felt::ZERO; S::CONSTRAINED_COLUMNS - npi];
    p01_compact_v2::prover::Csprng::fill_felts(&mut src, &mut secret);
    let trace = build_trace::<S, TEST_CIRCUIT_ALT>(&st, &secret).expect("alt witness");
    let input = ProverInput { trace: &trace, public_inputs: &st, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let proof = prove::<TestAir<S, TEST_CIRCUIT_ALT>, H, _>(&input, &mut src).expect("alt proof");
    let digest = digest_for_proof::<S, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER).unwrap();
    let r = receipts::<S>(&digest, &proof);
    assert_eq!(finalize::<VjsAir<S>, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER, &r), Err(Error::PublicInputs));
    assert_eq!(verify_proof::<VjsAir<S>, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER), Err(Error::PublicInputs));
    assert_eq!(
        finalize::<TestAir<S, TEST_CIRCUIT_ALT>, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER, &r),
        Ok((TEST_CIRCUIT_ALT, digest))
    );
}

fn a_fragment_refuses_a_fri_sibling_limb_at_or_above_p<S: Shape>() {
    let b = honest(&merge());
    let st = statement::<S>(&b.public);
    let proof = prove::<VjsAir<S>, H, _>(&input_of(&b, &st), &mut rng("sibling")).expect("honest");
    let digest = digest_for_proof::<S, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER).unwrap();
    assert!(verify_proof::<VjsAir<S>, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER).is_ok());
    for q in [0, S::NUM_QUERIES / 2, S::NUM_QUERIES - 1] {
        for i in 1..=FRI_COMMITTED_LAYERS {
            let off = query_offset::<S>(q) + q_fri_sibling::<S>(i);
            for (limb, v) in [(0usize, u64::MAX), (1, p01_ext3::MODULUS), (2, p01_ext3::MODULUS + 7)] {
                let mut t = proof.clone();
                t[off + 8 * limb..off + 8 * limb + 8].copy_from_slice(&v.to_le_bytes());
                assert_eq!(
                    verify_fragment::<S, H>(&digest, &t, q / S::QUERIES_PER_FRAGMENT),
                    Err(Error::NonCanonical { offset: off }),
                    "query {q}, layer {i}, limb {limb}"
                );
            }
        }
    }
}
