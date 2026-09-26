//! Each check of the verifier, on an input that only that check can refuse
//! (feature `test-air`). The tamper tests (`tamper.rs`) flip bytes of honest
//! proofs, and a flip is caught by the earliest check that reads the byte: a
//! Merkle path, the transcript, the proof of work. A check that sits behind
//! them never sees a bad input there, and could be deleted with every tamper
//! test still passing. So each test here builds a proof that passes every
//! check before the one it aims at, shows that it does, and asserts that this
//! check refuses:
//!
//! - the FRI terminal check: a prover fault puts a final polynomial that
//!   disagrees with the last fold into an otherwise consistent proof (the
//!   transcript absorbs it, the nonce is ground for it, every Merkle opening
//!   is honest): `Error::Terminal`;
//! - phase 2 inside `finalize` and `verify_proof`: a forger's AIR proves the
//!   honest composition polynomial plus a constant. That is still of low
//!   degree, so the four fragments accept and the receipts are valid; only
//!   the AIR identity at z refuses: `Error::Phase2Mismatch`;
//! - the circuit check of `finalize`: an insert proof with its own statement
//!   (digest, zero padding, valid receipts), finalized under the spend AIR:
//!   `Error::PublicInputs` before anything else;
//! - the decoders inside a fragment: a FRI sibling sent as a non-canonical
//!   encoding of its honest value. The verifier rebuilds the FRI leaf from the
//!   decoded value, so a decoder that reduced would accept it (audit F28).

#![cfg(feature = "test-air")]

mod common;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::layout::*;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::prover::{prove, prove_with_fault, AirProver, Csprng, Fault, ProverInput, TraceLde};
use p01_compact_v2::statement::{digest_for_proof, PublicInputs};
use p01_compact_v2::test_air::{build_trace, TestInsertAir, TestSpendAir};
use p01_compact_v2::verify::{finalize, replay_transcript, verify_fragment, verify_proof, FragmentReceipt};
use p01_compact_v2::{Error, Ext3, Felt};
use p01_ext3::MODULUS;
use p01_poseidon2::hash::Digest;
use p01_transcript_v2::Sha2Backend as H;

fn receipts(digest: &[u8; 32], proof: &[u8]) -> [FragmentReceipt; NUM_FRAGMENTS] {
    core::array::from_fn(|f| verify_fragment::<H>(digest, proof, f).unwrap_or_else(|e| panic!("fragment {f}: {e:?}")))
}

#[test]
fn the_terminal_check_refuses_a_final_polynomial_that_disagrees_with_the_last_fold() {
    let n = 31;
    let (trace, pi) = (spend_trace(n), spend_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let index = 5;
    let fault = Fault::FinalPolyCoeff { index, delta: Ext3::ONE };
    let faulty = prove_with_fault::<TestSpendAir, H, _>(&input, &mut spend_rng(n, 0), fault).expect("a faulty proof");
    let honest = prove::<TestSpendAir, H, _>(&input, &mut spend_rng(n, 0)).expect("its honest twin");
    assert_eq!(faulty.len(), PROOF_BYTES);

    // The prover was honest up to the final polynomial, which differs in the
    // one coefficient only.
    let c = H_FINAL_POLY + index * EXT_BYTES;
    assert!(faulty[..c] == honest[..c], "the header up to the faulty coefficient");
    assert!(faulty[c..c + EXT_BYTES] != honest[c..c + EXT_BYTES], "the faulty coefficient");
    assert!(faulty[c + EXT_BYTES..H_POW_NONCE] == honest[c + EXT_BYTES..H_POW_NONCE], "the other coefficients");

    // Every check before the terminal one holds: the transcript replays (the
    // nonce was ground for this header), and each fragment gets through the
    // Merkle openings and the folds of its lowest query ...
    let digest = digest_for_proof::<H>(&faulty, &pi, &DEPLOYMENT, &SUBMITTER).unwrap();
    assert!(replay_transcript::<H>(&digest, &ProofView::new(&faulty).unwrap()).is_ok());
    // ... and stops at its terminal check.
    for f in 0..NUM_FRAGMENTS {
        let lowest = (f * QUERIES_PER_FRAGMENT) as u8;
        assert_eq!(verify_fragment::<H>(&digest, &faulty, f), Err(Error::Terminal { query: lowest }), "fragment {f}");
    }
    assert_eq!(verify_proof::<TestSpendAir, H>(&faulty, &pi, &DEPLOYMENT, &SUBMITTER), Err(Error::Terminal { query: 0 }));
    // Control: the honest twin verifies.
    assert_eq!(verify_proof::<TestSpendAir, H>(&honest, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(CIRCUIT_SPEND));
}

/// What the forger adds to the composition polynomial.
const OFFSET: Ext3 = Ext3::ONE;

/// A forger's AIR: the test spend AIR's circuit and public inputs, and a
/// composition polynomial equal to the honest q plus the constant OFFSET. Its
/// chunks encode q + OFFSET, which is still of degree < 7,681.
struct OffsetSpendAir;

impl AirV2 for OffsetSpendAir {
    const CIRCUIT_ID: u16 = CIRCUIT_SPEND;
    const NUM_PUBLIC_INPUTS: usize = <TestSpendAir as AirV2>::NUM_PUBLIC_INPUTS;
    const NUM_CONSTRAINTS: usize = <TestSpendAir as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(
        z: Ext3,
        cur: &[Ext3; CONSTRAINED_COLUMNS],
        next: &[Ext3; CONSTRAINED_COLUMNS],
        alphas: &[Ext3; NUM_COMPOSITION_COEFFS],
        pi: &[Felt; PI_FELTS],
    ) -> Result<Ext3, Error> {
        Ok(TestSpendAir::quotient_at_z(z, cur, next, alphas, pi)? + OFFSET)
    }
}

impl AirProver for OffsetSpendAir {
    const WITNESS_ROWS: usize = <TestSpendAir as AirProver>::WITNESS_ROWS;
    fn composition_on_lde(lde: &TraceLde<'_>, alphas: &[Ext3; NUM_COMPOSITION_COEFFS], pi: &[Felt; PI_FELTS]) -> Vec<Ext3> {
        let mut q = TestSpendAir::composition_on_lde(lde, alphas, pi);
        for v in q.iter_mut() {
            *v += OFFSET;
        }
        q
    }
}

#[test]
fn finalize_and_verify_proof_refuse_valid_receipts_when_the_air_identity_fails_at_z() {
    let n = 32;
    let (trace, pi) = (spend_trace(n), spend_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let forged = prove::<OffsetSpendAir, H, _>(&input, &mut spend_rng(n, 0)).expect("q + 1 is of low degree too");
    let digest = digest_for_proof::<H>(&forged, &pi, &DEPLOYMENT, &SUBMITTER).unwrap();
    // Phase 1 accepts the forgery: the four receipts are valid ...
    let r = receipts(&digest, &forged);
    // ... and only the AIR identity at z tells it apart.
    assert_eq!(finalize::<TestSpendAir, H>(&forged, &pi, &DEPLOYMENT, &SUBMITTER, &r), Err(Error::Phase2Mismatch));
    assert_eq!(verify_proof::<TestSpendAir, H>(&forged, &pi, &DEPLOYMENT, &SUBMITTER), Err(Error::Phase2Mismatch));
    // Control: under the forger's own AIR the same proof and receipts pass
    // phase 2, so no other check was involved.
    assert_eq!(finalize::<OffsetSpendAir, H>(&forged, &pi, &DEPLOYMENT, &SUBMITTER, &r), Ok((CIRCUIT_SPEND, digest)));
}

#[test]
fn finalize_refuses_a_statement_of_the_other_circuit_even_with_valid_receipts() {
    let proof = insert_proof();
    let pi = insert_pi(2);
    let digest = digest_for_proof::<H>(proof, &pi, &DEPLOYMENT, &SUBMITTER).unwrap();
    let r = receipts(&digest, proof);
    // The digest is the proof's, the padding is zero and the receipts are
    // valid: only the circuit check can refuse this under the spend AIR.
    assert!(pi.to_felts().unwrap()[<TestInsertAir as AirV2>::NUM_PUBLIC_INPUTS..].iter().all(|v| v.is_zero()));
    assert_eq!(finalize::<TestSpendAir, H>(proof, &pi, &DEPLOYMENT, &SUBMITTER, &r), Err(Error::PublicInputs));
    assert_eq!(verify_proof::<TestSpendAir, H>(proof, &pi, &DEPLOYMENT, &SUBMITTER), Err(Error::PublicInputs));
    // Control: under the insert AIR it finalizes.
    assert_eq!(finalize::<TestInsertAir, H>(proof, &pi, &DEPLOYMENT, &SUBMITTER, &r), Ok((CIRCUIT_INSERT, digest)));
}

/// A source of zeros (tests only). With it and the all-zero witness, every
/// field value of the proof is zero, so every value has a second encoding
/// that fits in its 8 bytes: p.
struct Zeros;

impl Csprng for Zeros {
    fn fill_felts(&mut self, out: &mut [Felt]) {
        out.fill(Felt::ZERO);
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        out.fill(0);
    }
}

#[test]
fn a_fragment_refuses_a_fri_sibling_in_a_non_canonical_encoding_of_its_honest_value() {
    let zero = Digest::from_limbs([0; 4]).expect("zero is canonical");
    let pi = PublicInputs::Spend { nullifier: zero, root: zero, pool_tag: zero, bind: zero };
    let npi = <TestSpendAir as AirV2>::NUM_PUBLIC_INPUTS;
    let trace = build_trace::<CIRCUIT_SPEND>(&pi, &vec![Felt::ZERO; CONSTRAINED_COLUMNS - npi]).unwrap();
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let proof = prove::<TestSpendAir, H, _>(&input, &mut Zeros).expect("the zero witness satisfies the test AIR");
    let digest = digest_for_proof::<H>(&proof, &pi, &DEPLOYMENT, &SUBMITTER).unwrap();
    // Control: the proof verifies.
    assert_eq!(verify_proof::<TestSpendAir, H>(&proof, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(CIRCUIT_SPEND));
    let p = MODULUS.to_le_bytes();
    for q in 0..NUM_QUERIES {
        for i in 1..=FRI_COMMITTED_LAYERS {
            let off = query_offset(q) + q_fri_sibling(i);
            assert!(proof[off..off + EXT_BYTES] == [0u8; EXT_BYTES], "query {q}, layer {i}: the honest sibling is 0");
            for limb in 0..3 {
                // The same value, 0, written as p in one limb.
                let mut t = proof.clone();
                t[off + 8 * limb..off + 8 * limb + 8].copy_from_slice(&p);
                assert_eq!(
                    verify_fragment::<H>(&digest, &t, q / QUERIES_PER_FRAGMENT),
                    Err(Error::NonCanonical { offset: off }),
                    "query {q}, layer {i}, limb {limb}"
                );
            }
        }
    }
}
