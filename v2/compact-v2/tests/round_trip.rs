//! End to end on the test AIR (feature `test-air`): an honest proof is
//! exactly 98,496 bytes, verifies in each of the 4 fragments and in phase 2,
//! for both circuit shapes; phase 2 refuses another statement; the prover
//! refuses a witness that breaks the AIR, refuses a statement whose padding
//! past the AIR's public inputs is not zero, and accepts any value in a mask
//! row; the prover's two degree checks sit exactly at their bounds (a
//! composition polynomial of degree 7,681, a layer 5 of degree 32 or more).
#![cfg(feature = "test-air")]

mod common;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::layout::*;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::prover::{prove, prove_with_fault, AirProver, Fault, ProverInput, TraceLde};
use p01_compact_v2::statement::{digest_for_proof, PublicInputs};
use p01_compact_v2::test_air::{build_trace, HashDrbg, TestInsertAir, TestSpendAir};
use p01_compact_v2::verify::{
    finalize, recombine_quotient, replay_transcript, verify_fragment, verify_phase2, verify_proof, FragmentReceipt,
};
use p01_compact_v2::{Error, Ext3, Felt};
use p01_poseidon2::hash::Digest;
use p01_transcript_v2::Sha2Backend as H;

fn receipts(digest: &[u8; 32], proof: &[u8]) -> [FragmentReceipt; NUM_FRAGMENTS] {
    core::array::from_fn(|f| verify_fragment::<H>(digest, proof, f).unwrap_or_else(|e| panic!("fragment {f}: {e:?}")))
}

#[test]
fn an_honest_spend_proof_verifies_in_all_four_fragments_and_in_phase_2() {
    let proof = spend_proof();
    assert_eq!(proof.len(), PROOF_BYTES);
    assert_eq!(proof.len(), 98_496);
    let digest = spend_digest(proof);
    let r = receipts(&digest, proof);
    for (f, rc) in r.iter().enumerate() {
        assert_eq!(rc.fragment as usize, f);
        assert_eq!(rc.transcript_state, r[0].transcript_state, "the four receipts carry one transcript state");
    }
    let got = finalize::<TestSpendAir, H>(proof, &spend_pi(1), &DEPLOYMENT, &SUBMITTER, &r).expect("phase 2");
    assert_eq!(got, (CIRCUIT_SPEND, digest));
    assert_eq!(verify_proof::<TestSpendAir, H>(proof, &spend_pi(1), &DEPLOYMENT, &SUBMITTER), Ok(got));
}

#[test]
fn an_honest_insert_proof_verifies_and_has_the_spend_proofs_shape() {
    let proof = insert_proof();
    assert_eq!(proof.len(), PROOF_BYTES);
    let digest = digest_for_proof::<H>(proof, &insert_pi(2), &DEPLOYMENT, &SUBMITTER).unwrap();
    let r = receipts(&digest, proof);
    let got = finalize::<TestInsertAir, H>(proof, &insert_pi(2), &DEPLOYMENT, &SUBMITTER, &r).expect("phase 2");
    assert_eq!(got, (CIRCUIT_INSERT, digest));
    // One shape (D6): same length, same header prefix, same chunking. Nothing
    // on the wire names the circuit.
    let spend = spend_proof();
    assert_eq!(proof.len(), spend.len());
    assert_eq!(proof[..H_SALT], spend[..H_SALT]);
    assert_eq!(proof.len().div_ceil(CHUNK_BYTES), NUM_CHUNKS);
    assert_eq!(NUM_CHUNKS, 26);
}

#[test]
fn every_honest_proof_has_the_fixed_length_whatever_the_witness_and_the_randomness() {
    for (n, run) in [(3u64, 0u64), (3, 1), (4, 0)] {
        let p = prove_spend(n, run).expect("honest");
        assert_eq!(p.len(), PROOF_BYTES, "witness {n}, run {run}");
        assert!(ProofView::new(&p).is_ok());
        assert_eq!(verify_proof::<TestSpendAir, H>(&p, &spend_pi(n), &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(CIRCUIT_SPEND));
    }
    let p = prove_insert(5, 0).expect("honest");
    assert_eq!(p.len(), PROOF_BYTES);
}

/// Phase 2 under another digest: the replay stops at the proof of work (the
/// nonce was ground for the proof's own digest; it passes another state with
/// probability 2^-16), and if it passes, the receipts do not match.
fn other_statement(res: Result<(u16, [u8; 32]), Error>) -> bool {
    matches!(res, Err(Error::Transcript(p01_transcript_v2::Error::PowRejected)) | Err(Error::Receipts))
}

#[test]
fn phase_2_refuses_another_statement() {
    let proof = spend_proof();
    let digest = spend_digest(proof);
    let r = receipts(&digest, proof);
    // Another submitter, another consuming program, other public inputs: the
    // recomputed digest differs, so the replay does not reach the receipts' state.
    assert!(other_statement(finalize::<TestSpendAir, H>(proof, &spend_pi(1), &DEPLOYMENT, &[0x11; 32], &r)));
    assert!(other_statement(finalize::<TestSpendAir, H>(proof, &spend_pi(1), &[0x22; 32], &SUBMITTER, &r)));
    assert!(other_statement(finalize::<TestSpendAir, H>(proof, &spend_pi(9), &DEPLOYMENT, &SUBMITTER, &r)));
    // The insert AIR cannot finalize a spend statement.
    assert_eq!(finalize::<TestInsertAir, H>(proof, &spend_pi(1), &DEPLOYMENT, &SUBMITTER, &r), Err(Error::PublicInputs));
    // Receipts missing, out of place, or from another proof.
    let mut swapped = r;
    swapped.swap(0, 1);
    assert_eq!(finalize::<TestSpendAir, H>(proof, &spend_pi(1), &DEPLOYMENT, &SUBMITTER, &swapped), Err(Error::Receipts));
    let mut blank = r;
    blank[3] = FragmentReceipt { fragment: 3, transcript_state: [0u8; 32] };
    assert_eq!(finalize::<TestSpendAir, H>(proof, &spend_pi(1), &DEPLOYMENT, &SUBMITTER, &blank), Err(Error::Receipts));
    let other = prove_spend(1, 7).expect("second proof of the same witness");
    let other_digest = spend_digest(&other);
    assert_ne!(other_digest, digest, "the statement salt is fresh per proof");
    let other_r = receipts(&other_digest, &other);
    assert_eq!(finalize::<TestSpendAir, H>(proof, &spend_pi(1), &DEPLOYMENT, &SUBMITTER, &other_r), Err(Error::Receipts));
    // A fragment run under another digest does not verify.
    assert!(verify_fragment::<H>(&other_digest, proof, 0).is_err());
    assert!(matches!(verify_fragment::<H>(&digest, proof, 4), Err(Error::BadFragment { got: 4 })));
}

#[test]
fn phase_2_checks_the_air_identity_at_z() {
    let proof = spend_proof();
    let digest = spend_digest(proof);
    let p = ProofView::new(proof).unwrap();
    let ch = replay_transcript::<H>(&digest, &p).unwrap();
    let frame = p.ood_frame().unwrap();
    let pi = spend_pi(1).to_felts().unwrap();
    assert_eq!(verify_phase2::<TestSpendAir>(&ch, &frame, &pi), Ok(()));
    // The chunks recombine with the stride 951 to q(z).
    let q_z = <TestSpendAir as p01_compact_v2::air::AirV2>::quotient_at_z(ch.z, &frame.cur, &frame.next, &ch.alphas, &pi)
        .unwrap();
    assert_eq!(recombine_quotient(ch.z, &frame.quot), q_z);
    // Any change to one chunk value, one column value at z or at z·g, or one
    // public input breaks the identity.
    let mut f2 = frame;
    f2.quot[7] += Ext3::ONE;
    assert_eq!(verify_phase2::<TestSpendAir>(&ch, &f2, &pi), Err(Error::Phase2Mismatch));
    let mut f3 = frame;
    f3.cur[30] += Ext3::ONE;
    assert_eq!(verify_phase2::<TestSpendAir>(&ch, &f3, &pi), Err(Error::Phase2Mismatch));
    let mut f4 = frame;
    f4.next[0] += Ext3::ONE;
    assert_eq!(verify_phase2::<TestSpendAir>(&ch, &f4, &pi), Err(Error::Phase2Mismatch));
    let mut pi2 = pi;
    pi2[15] += Felt::ONE;
    assert_eq!(verify_phase2::<TestSpendAir>(&ch, &frame, &pi2), Err(Error::Phase2Mismatch));
    // The insert shape's padding must be zero.
    let mut pad = insert_pi(2).to_felts().unwrap();
    pad[15] = Felt::ONE;
    assert_eq!(verify_phase2::<TestInsertAir>(&ch, &frame, &pad), Err(Error::PublicInputs));
}

#[test]
fn the_prover_refuses_a_witness_that_breaks_the_air() {
    let mut rng = HashDrbg::new([0x42; 32]);
    let mut trace = spend_trace(6);
    trace.columns[3][5] += Felt::ONE; // witness row 5: breaks transitions 4 -> 5 and 5 -> 6
    let pi = spend_pi(6);
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    assert_eq!(prove::<TestSpendAir, H, _>(&input, &mut rng), Err(Error::Air));

    // Public inputs other than the witness's row 0: the boundary constraint fails.
    let mut rng = HashDrbg::new([0x43; 32]);
    let trace = spend_trace(6);
    let wrong = spend_pi(7);
    let input = ProverInput { trace: &trace, public_inputs: &wrong, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    assert_eq!(prove::<TestSpendAir, H, _>(&input, &mut rng), Err(Error::Air));

    // A statement of the other circuit.
    let ipi = insert_pi(6);
    let input = ProverInput { trace: &trace, public_inputs: &ipi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    assert_eq!(prove::<TestSpendAir, H, _>(&input, &mut rng), Err(Error::PublicInputs));
}

/// The insert-shaped test AIR (13 public inputs: boundary constraints on
/// columns 0..13 of row 0) under the SPEND circuit id. A spend statement fills
/// all 16 public-input slots, so for this AIR slots 13..16 are padding, which
/// must be zero. A spend witness satisfies its constraints whatever those
/// slots hold, so only the padding rule can refuse such a statement.
struct PaddingProbeAir;

impl AirV2 for PaddingProbeAir {
    const CIRCUIT_ID: u16 = CIRCUIT_SPEND;
    const NUM_PUBLIC_INPUTS: usize = <TestInsertAir as AirV2>::NUM_PUBLIC_INPUTS;
    const NUM_CONSTRAINTS: usize = <TestInsertAir as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(
        z: Ext3,
        cur: &[Ext3; CONSTRAINED_COLUMNS],
        next: &[Ext3; CONSTRAINED_COLUMNS],
        alphas: &[Ext3; NUM_COMPOSITION_COEFFS],
        pi: &[Felt; PI_FELTS],
    ) -> Result<Ext3, Error> {
        TestInsertAir::quotient_at_z(z, cur, next, alphas, pi)
    }
}

impl AirProver for PaddingProbeAir {
    const WITNESS_ROWS: usize = <TestInsertAir as AirProver>::WITNESS_ROWS;
    fn composition_on_lde(lde: &TraceLde<'_>, alphas: &[Ext3; NUM_COMPOSITION_COEFFS], pi: &[Felt; PI_FELTS]) -> Vec<Ext3> {
        TestInsertAir::composition_on_lde(lde, alphas, pi)
    }
}

/// The spend statement of witness `n` with public-input slots 13, 14 and 15
/// (limbs 1, 2 and 3 of `bind`) set to `pad`.
fn spend_pi_with_padding(n: u64, pad: [u64; 3]) -> PublicInputs {
    let PublicInputs::Spend { nullifier, root, pool_tag, bind } = spend_pi(n) else {
        unreachable!("spend_pi returns a spend statement")
    };
    let bind = Digest::from_limbs([bind.limbs()[0], pad[0], pad[1], pad[2]]).expect("canonical limbs");
    PublicInputs::Spend { nullifier, root, pool_tag, bind }
}

#[test]
fn the_prover_refuses_a_statement_whose_padding_is_not_zero() {
    assert_eq!(<PaddingProbeAir as AirV2>::NUM_PUBLIC_INPUTS, 13);
    let n = 16;
    // The spend witness of `pi`: row 0 holds all 16 slots, so the probe's 13
    // boundary constraints and every transition hold.
    let prove_len = |pi: &PublicInputs| {
        let trace = build_trace::<CIRCUIT_SPEND>(pi, &secret(16, n)).expect("spend witness");
        let input = ProverInput { trace: &trace, public_inputs: pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
        prove::<PaddingProbeAir, H, _>(&input, &mut spend_rng(n, 0)).map(|p| p.len())
    };
    // A non-zero value in slot 13 only, in slot 15 only, and in all three
    // padding slots (the plain spend statement): refused before anything is
    // drawn or committed. Ok(98496) would be a proof of a statement that
    // phase 2 refuses (its own padding check, SPEC §9 step 1).
    for pad in [[1, 0, 0], [0, 0, 1]] {
        assert_eq!(prove_len(&spend_pi_with_padding(n, pad)), Err(Error::PublicInputs), "padding {pad:?}");
    }
    let plain = spend_pi(n);
    assert!(plain.to_limbs()[13..].iter().all(|&l| l != 0), "the plain spend statement fills slots 13..16");
    assert_eq!(prove_len(&plain), Err(Error::PublicInputs), "the plain spend statement");
    // Control: the statement with zero padding, whose witness is built from
    // the same secret, proves, and the proof verifies under the probe AIR, so
    // the refusals above come from the padding alone.
    let zero = spend_pi_with_padding(n, [0, 0, 0]);
    let trace = build_trace::<CIRCUIT_SPEND>(&zero, &secret(16, n)).expect("spend witness");
    let input = ProverInput { trace: &trace, public_inputs: &zero, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let p = prove::<PaddingProbeAir, H, _>(&input, &mut spend_rng(n, 0)).expect("zero padding proves");
    assert_eq!(verify_proof::<PaddingProbeAir, H>(&p, &zero, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(CIRCUIT_SPEND));
}

/// The test spend AIR with X^D added to its composition polynomial (and z^D
/// to its value at z): an AIR whose composition has degree exactly D, since
/// the test AIR's own is 7,311 < D.
struct DegreeProbeAir<const D: usize>;

impl<const D: usize> AirV2 for DegreeProbeAir<D> {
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
        Ok(TestSpendAir::quotient_at_z(z, cur, next, alphas, pi)? + z.exp_u64(D as u64))
    }
}

impl<const D: usize> AirProver for DegreeProbeAir<D> {
    const WITNESS_ROWS: usize = <TestSpendAir as AirProver>::WITNESS_ROWS;
    fn composition_on_lde(lde: &TraceLde<'_>, alphas: &[Ext3; NUM_COMPOSITION_COEFFS], pi: &[Felt; PI_FELTS]) -> Vec<Ext3> {
        let mut q = TestSpendAir::composition_on_lde(lde, alphas, pi);
        for (v, x) in q.iter_mut().zip(lde.points()) {
            *v += Ext3::from_base(x.exp(D as u64));
        }
        q
    }
}

#[test]
fn the_prover_bounds_the_composition_degree_at_exactly_7681() {
    assert_eq!(COMPOSITION_DEGREE_BOUND, 7_681);
    let n = 12;
    let (trace, pi) = (spend_trace(n), spend_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    // Degree 7,680, the largest the randomized split takes (the top chunk
    // then fills all n coefficients): the prover proves, and the proof
    // verifies under that AIR, phase 2 included.
    let p = prove::<DegreeProbeAir<7_680>, H, _>(&input, &mut spend_rng(n, 0)).expect("degree 7,680 is below the bound");
    assert_eq!(verify_proof::<DegreeProbeAir<7_680>, H>(&p, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(CIRCUIT_SPEND));
    // Degree 7,681 = COMPOSITION_DEGREE_BOUND: refused before anything is
    // committed. A check that let it through would truncate q and publish a
    // proof of another polynomial.
    assert_eq!(prove::<DegreeProbeAir<7_681>, H, _>(&input, &mut spend_rng(n, 0)), Err(Error::Air));
}

/// The test spend AIR returning q on LEN points instead of LDE_SIZE (cut
/// short or padded with zeros): a malformed AIR.
struct WrongLengthAir<const LEN: usize>;

impl<const LEN: usize> AirV2 for WrongLengthAir<LEN> {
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
        TestSpendAir::quotient_at_z(z, cur, next, alphas, pi)
    }
}

impl<const LEN: usize> AirProver for WrongLengthAir<LEN> {
    const WITNESS_ROWS: usize = <TestSpendAir as AirProver>::WITNESS_ROWS;
    fn composition_on_lde(lde: &TraceLde<'_>, alphas: &[Ext3; NUM_COMPOSITION_COEFFS], pi: &[Felt; PI_FELTS]) -> Vec<Ext3> {
        let mut q = TestSpendAir::composition_on_lde(lde, alphas, pi);
        q.resize(LEN, Ext3::ZERO);
        q
    }
}

#[test]
fn the_prover_refuses_an_air_that_returns_q_on_the_wrong_number_of_points() {
    let n = 14;
    let (trace, pi) = (spend_trace(n), spend_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    assert_eq!(prove::<WrongLengthAir<{ LDE_SIZE - 1 }>, H, _>(&input, &mut spend_rng(n, 0)), Err(Error::Air));
    assert_eq!(prove::<WrongLengthAir<{ LDE_SIZE + 1 }>, H, _>(&input, &mut spend_rng(n, 0)), Err(Error::Air));
    assert_eq!(prove::<WrongLengthAir<0>, H, _>(&input, &mut spend_rng(n, 0)), Err(Error::Air));
    // Control: the same AIR at the right length proves.
    let p = prove::<WrongLengthAir<LDE_SIZE>, H, _>(&input, &mut spend_rng(n, 0)).expect("q on all of D0");
    assert_eq!(verify_proof::<TestSpendAir, H>(&p, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(CIRCUIT_SPEND));
}

#[test]
fn the_prover_refuses_a_layer_5_of_degree_32_or_more() {
    let n = 13;
    let (trace, pi) = (spend_trace(n), spend_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    // A wrong fold upstream would leave layer 5 above the degree bound. The
    // prover's twin of the verifier's degree bound refuses it, at the lowest
    // and at the highest coefficient above the bound.
    for index in [FINAL_POLY_LEN, FINAL_DOMAIN - 1] {
        let fault = Fault::Layer5AboveBound { index, delta: Ext3::ONE };
        assert_eq!(
            prove_with_fault::<TestSpendAir, H, _>(&input, &mut spend_rng(n, 0), fault),
            Err(Error::ProverInvariant),
            "coefficient {index} of layer 5"
        );
    }
    // Control: the same witness and randomness prove without the fault.
    let p = prove::<TestSpendAir, H, _>(&input, &mut spend_rng(n, 0)).expect("honest");
    assert_eq!(verify_proof::<TestSpendAir, H>(&p, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(CIRCUIT_SPEND));
}

#[test]
fn a_mask_row_takes_any_value() {
    // A4b: no constraint reads a mask row, so the AIR holds for every value in
    // it. Only the prover's randomness fills the mask rows, so a test source
    // chooses the values: every mask row of column 0 is 0, of column 15 p - 1,
    // of column 30 its own row index; the other columns keep their draws.
    let b = TRACE_LEN - p01_compact_v2::test_air::TEST_WITNESS_ROWS;
    let chosen = move |i: usize, v: Felt| match i / b {
        0 => Felt::ZERO,
        15 => -Felt::ONE,
        30 => Felt::from_u64_reduced((TRACE_LEN - b + i % b) as u64),
        _ => v,
    };
    let mut rng = Rewrite::new(HashDrbg::new([0x44; 32]), MASK_ROW_DRAWS, chosen);
    let proof = prove_spend_with(8, &mut rng).expect("mask rows are free");
    let pi = spend_pi(8);
    assert_eq!(verify_proof::<TestSpendAir, H>(&proof, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(CIRCUIT_SPEND));
}

#[test]
fn the_public_input_encodings_are_the_documented_ones() {
    // Insert: C ‖ old_root ‖ new_root ‖ leaf_index ‖ 0 0 0.
    let limbs = insert_pi(3).to_limbs();
    assert_eq!(&limbs[13..], &[0, 0, 0]);
    assert_eq!(limbs[12], 1_003);
    if let PublicInputs::Insert { commitment, .. } = insert_pi(3) {
        assert_eq!(&limbs[..4], &commitment.limbs());
    }
    // Spend: N ‖ root ‖ pool_tag ‖ bind.
    if let PublicInputs::Spend { bind, .. } = spend_pi(3) {
        assert_eq!(&spend_pi(3).to_limbs()[12..], &bind.limbs());
    }
}
