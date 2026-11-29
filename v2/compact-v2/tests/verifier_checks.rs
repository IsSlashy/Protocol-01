//! Each check of the verifier, on an input that only that check can refuse
//! (feature `test-air`), on each proof shape. The tamper tests (`tamper.rs`)
//! flip bytes of honest proofs, and a flip is caught by the earliest check
//! that reads the byte: a Merkle path, the transcript, the proof of work. A
//! check that sits behind them never sees a bad input there, and could be
//! deleted with every tamper test still passing. So each test here builds a
//! proof that passes every check before the one it aims at, shows that it
//! does, and asserts that this check refuses:
//!
//! - the FRI terminal check: a prover fault puts a final polynomial that
//!   disagrees with the last fold into an otherwise consistent proof (the
//!   transcript absorbs it, the nonce is ground for it, every Merkle opening
//!   is honest): `Error::Terminal`;
//! - phase 2 inside `finalize` and `verify_proof`: a forger's AIR proves the
//!   honest composition polynomial plus a constant. That is still of low
//!   degree, so every fragment accepts and the receipts are valid; only the
//!   AIR identity at z refuses: `Error::Phase2Mismatch`;
//! - the circuit check of `finalize`: a proof of the shape's other circuit
//!   with its own statement (digest, zero padding, valid receipts), finalized
//!   under the main AIR: `Error::PublicInputs` before anything else;
//! - the decoders inside a fragment: a FRI sibling sent as a non-canonical
//!   encoding of its honest value. The verifier rebuilds the FRI leaf from the
//!   decoded value, so a decoder that reduced would accept it (audit F28).
#![cfg(feature = "test-air")]

#[macro_use]
mod each_shape;
mod common;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::layout::*;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::prover::{prove, prove_with_fault, AirProver, Fault, ProverInput, Trace, TraceLde};
use p01_compact_v2::shape::{fragment_queries, FixedArray};
use p01_compact_v2::statement::{digest_for_proof, PublicStatement};
use p01_compact_v2::verify::{finalize, replay_transcript, verify_fragment, verify_proof, FragmentReceipt};
use p01_compact_v2::{Error, Ext, Felt, Shape};
use p01_compact_v2::MODULUS;
use p01_transcript_v2::Sha2Backend as H;

fn receipts<S: Shape>(digest: &[u8; 32], proof: &[u8]) -> S::Receipts {
    let mut r = S::Receipts::filled(FragmentReceipt::EMPTY);
    for (f, rc) in r.as_mut().iter_mut().enumerate() {
        *rc = verify_fragment::<S, H>(digest, proof, f).unwrap_or_else(|e| panic!("fragment {f}: {e:?}"));
    }
    r
}

shape_tests!(
    the_terminal_check_refuses_a_final_polynomial_that_disagrees_with_the_last_fold,
    finalize_and_verify_proof_refuse_valid_receipts_when_the_air_identity_fails_at_z,
    finalize_refuses_a_statement_of_the_other_circuit_even_with_valid_receipts,
    a_fragment_refuses_a_fri_sibling_in_a_non_canonical_encoding_of_its_honest_value,
);

fn the_terminal_check_refuses_a_final_polynomial_that_disagrees_with_the_last_fold<S: Fixture>() {
    let n = 31;
    let (trace, pi) = (main_trace::<S>(n), S::main_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let index = 5;
    let fault = Fault::FinalPolyCoeff { index, delta: Ext::ONE };
    let faulty = prove_with_fault::<S::Main, H, _>(&input, &mut main_rng::<S>(n, 0), fault).expect("a faulty proof");
    let honest = prove::<S::Main, H, _>(&input, &mut main_rng::<S>(n, 0)).expect("its honest twin");
    assert_eq!(faulty.len(), S::PROOF_BYTES);

    // The prover was honest up to the final polynomial, which differs in the
    // one coefficient only.
    let c = S::H_FINAL_POLY + index * EXT_BYTES;
    assert!(faulty[..c] == honest[..c], "the header up to the faulty coefficient");
    assert!(faulty[c..c + EXT_BYTES] != honest[c..c + EXT_BYTES], "the faulty coefficient");
    assert!(faulty[c + EXT_BYTES..S::H_POW_NONCE] == honest[c + EXT_BYTES..S::H_POW_NONCE], "the other coefficients");

    // Every check before the terminal one holds: the transcript replays (the
    // nonce was ground for this header), and each fragment gets through the
    // Merkle openings and the folds of its lowest query ...
    let digest = digest_for_proof::<S, H>(&faulty, &pi, &DEPLOYMENT, &SUBMITTER).unwrap();
    assert!(replay_transcript::<S, H>(&digest, &ProofView::<S>::new(&faulty).unwrap()).is_ok());
    // ... and stops at its terminal check.
    for f in 0..S::NUM_FRAGMENTS {
        let lowest = fragment_queries::<S>(f).0 as u8;
        assert_eq!(verify_fragment::<S, H>(&digest, &faulty, f), Err(Error::Terminal { query: lowest }), "fragment {f}");
    }
    assert_eq!(verify_proof::<S::Main, H>(&faulty, &pi, &DEPLOYMENT, &SUBMITTER), Err(Error::Terminal { query: 0 }));
    // Control: the honest twin verifies.
    assert_eq!(
        verify_proof::<S::Main, H>(&honest, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0),
        Ok(<S::Main as AirV2>::CIRCUIT_ID)
    );
}

/// What the forger adds to the composition polynomial.
const OFFSET: Ext = Ext::ONE;

/// A forger's AIR: the main test AIR's circuit and public inputs, and a
/// composition polynomial equal to the honest q plus the constant OFFSET. Its
/// chunks encode q + OFFSET, which is still of degree < the bound.
struct OffsetMainAir<S: Fixture>(core::marker::PhantomData<S>);

impl<S: Fixture> AirV2 for OffsetMainAir<S> {
    type Shape = S;
    const CIRCUIT_ID: u16 = <S::Main as AirV2>::CIRCUIT_ID;
    const NUM_PUBLIC_INPUTS: usize = <S::Main as AirV2>::NUM_PUBLIC_INPUTS;
    const NUM_CONSTRAINTS: usize = <S::Main as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(z: Ext, cur: &S::Cols, next: &S::Cols, alphas: &S::Alphas, pi: &S::PiFelts) -> Result<Ext, Error> {
        Ok(<S::Main as AirV2>::quotient_at_z(z, cur, next, alphas, pi)? + OFFSET)
    }
}

impl<S: Fixture> AirProver for OffsetMainAir<S> {
    const WITNESS_ROWS: usize = <S::Main as AirProver>::WITNESS_ROWS;
    fn rows_hold(trace: &Trace, pi: &S::PiFelts) -> bool {
        <S::Main as AirProver>::rows_hold(trace, pi)
    }
    fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &S::Alphas, pi: &S::PiFelts) -> Vec<Ext> {
        let mut q = <S::Main as AirProver>::composition_on_lde(lde, alphas, pi);
        for v in q.iter_mut() {
            *v += OFFSET;
        }
        q
    }
}

fn finalize_and_verify_proof_refuse_valid_receipts_when_the_air_identity_fails_at_z<S: Fixture>() {
    let n = 32;
    let (trace, pi) = (main_trace::<S>(n), S::main_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let forged = prove::<OffsetMainAir<S>, H, _>(&input, &mut main_rng::<S>(n, 0)).expect("q + 1 is of low degree too");
    let digest = digest_for_proof::<S, H>(&forged, &pi, &DEPLOYMENT, &SUBMITTER).unwrap();
    // Phase 1 accepts the forgery: every receipt is valid ...
    let r = receipts::<S>(&digest, &forged);
    // ... and only the AIR identity at z tells it apart.
    assert_eq!(finalize::<S::Main, H>(&forged, &pi, &DEPLOYMENT, &SUBMITTER, &r), Err(Error::Phase2Mismatch));
    assert_eq!(verify_proof::<S::Main, H>(&forged, &pi, &DEPLOYMENT, &SUBMITTER), Err(Error::Phase2Mismatch));
    // Control: under the forger's own AIR the same proof and receipts pass
    // phase 2, so no other check was involved.
    assert_eq!(
        finalize::<OffsetMainAir<S>, H>(&forged, &pi, &DEPLOYMENT, &SUBMITTER, &r),
        Ok((<S::Main as AirV2>::CIRCUIT_ID, digest))
    );
}

fn finalize_refuses_a_statement_of_the_other_circuit_even_with_valid_receipts<S: Fixture>() {
    let proof = S::alt_proof();
    let pi = S::alt_pi(2);
    let digest = digest_for_proof::<S, H>(proof, &pi, &DEPLOYMENT, &SUBMITTER).unwrap();
    let r = receipts::<S>(&digest, proof);
    // The digest is the proof's, the padding is zero and the receipts are
    // valid: only the circuit check can refuse this under the main AIR.
    assert!(pi.to_felts().unwrap().as_ref()[<S::Alt as AirV2>::NUM_PUBLIC_INPUTS..].iter().all(|v| v.is_zero()));
    assert_eq!(finalize::<S::Main, H>(proof, &pi, &DEPLOYMENT, &SUBMITTER, &r), Err(Error::PublicInputs));
    assert_eq!(verify_proof::<S::Main, H>(proof, &pi, &DEPLOYMENT, &SUBMITTER), Err(Error::PublicInputs));
    // Control: under the other circuit's AIR it finalizes.
    assert_eq!(finalize::<S::Alt, H>(proof, &pi, &DEPLOYMENT, &SUBMITTER, &r), Ok((<S::Alt as AirV2>::CIRCUIT_ID, digest)));
}

fn a_fragment_refuses_a_fri_sibling_in_a_non_canonical_encoding_of_its_honest_value<S: Fixture>() {
    let pi = PublicStatement::<S>::new(<S::Main as AirV2>::CIRCUIT_ID, S::PiLimbs::filled(0));
    let npi = <S::Main as AirV2>::NUM_PUBLIC_INPUTS;
    let trace = S::build_main(&pi, &vec![Felt::ZERO; S::CONSTRAINED_COLUMNS - npi]).unwrap();
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    // With a source of zeros and the all-zero witness, every field value of
    // the proof is zero, so every value has a second encoding that fits in
    // its 8 bytes: p.
    let proof = prove::<S::Main, H, _>(&input, &mut Zeros).expect("the zero witness satisfies the test AIR");
    let digest = digest_for_proof::<S, H>(&proof, &pi, &DEPLOYMENT, &SUBMITTER).unwrap();
    // Control: the proof verifies.
    assert_eq!(
        verify_proof::<S::Main, H>(&proof, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0),
        Ok(<S::Main as AirV2>::CIRCUIT_ID)
    );
    let p = MODULUS.to_le_bytes();
    for q in 0..S::NUM_QUERIES {
        for i in 1..=FRI_COMMITTED_LAYERS {
            let off = query_offset::<S>(q) + q_fri_sibling::<S>(i);
            assert!(proof[off..off + EXT_BYTES] == [0u8; EXT_BYTES], "query {q}, layer {i}: the honest sibling is 0");
            for limb in 0..4 {
                // The same value, 0, written as p in one limb (the fourth included).
                let mut t = proof.clone();
                t[off + 8 * limb..off + 8 * limb + 8].copy_from_slice(&p);
                assert_eq!(
                    verify_fragment::<S, H>(&digest, &t, q / S::QUERIES_PER_FRAGMENT),
                    Err(Error::NonCanonical { offset: off }),
                    "query {q}, layer {i}, limb {limb}"
                );
            }
        }
    }
}
