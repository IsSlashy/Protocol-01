//! End to end on the test AIR (feature `test-air`), on each proof shape: an
//! honest proof has exactly the shape's length, verifies in each fragment and
//! in phase 2, for both circuits of the shape; phase 2 refuses another
//! statement; the prover refuses a witness that breaks the AIR (by the AIR's
//! row check, before any draw: founder decision D21), refuses a statement
//! whose padding past the AIR's public inputs is not zero, and accepts any
//! value in a mask row; the prover's two degree checks sit exactly at their
//! bounds (a composition polynomial of degree COMPOSITION_DEGREE_BOUND, up to
//! |D_q| - 1, a layer 5 of degree FINAL_POLY_LEN or more); q on D_q is q on
//! D0 at every s-th point.
#![cfg(feature = "test-air")]

#[macro_use]
mod each_shape;
mod common;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::domain::SHIFT;
use p01_compact_v2::layout::*;
use p01_compact_v2::ntt;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::prover::{
    composition_domain_size, composition_domain_stride, prove, prove_with_fault, AirProver, Csprng, Fault, ProverInput, Trace,
    TraceLde,
};
use p01_compact_v2::shape::FixedArray;
use p01_compact_v2::statement::{digest_for_proof, PublicStatement};
use p01_compact_v2::test_air::HashDrbg;
use p01_compact_v2::verify::{
    finalize, recombine_quotient, replay_transcript, verify_fragment, verify_phase2, verify_proof, FragmentReceipt,
};
use p01_compact_v2::{Error, Ext, Felt, Shape};
use p01_transcript_v2::Sha2Backend as H;

type Receipts<S> = <S as Shape>::Receipts;

fn receipts<S: Shape>(digest: &[u8; 32], proof: &[u8]) -> Receipts<S> {
    let mut r = Receipts::<S>::filled(FragmentReceipt::EMPTY);
    for (f, rc) in r.as_mut().iter_mut().enumerate() {
        *rc = verify_fragment::<S, H>(digest, proof, f).unwrap_or_else(|e| panic!("fragment {f}: {e:?}"));
    }
    r
}

shape_tests!(
    an_honest_main_proof_verifies_in_every_fragment_and_in_phase_2,
    an_honest_alt_proof_verifies_and_has_the_main_proofs_shape,
    every_honest_proof_has_the_fixed_length_whatever_the_witness_and_the_randomness,
    phase_2_refuses_another_statement,
    phase_2_checks_the_air_identity_at_z,
    the_prover_refuses_a_witness_that_breaks_the_air,
    the_prover_refuses_a_statement_whose_padding_is_not_zero,
    the_prover_bounds_the_composition_degree_at_exactly_its_bound,
    the_prover_refuses_an_air_that_returns_q_on_the_wrong_number_of_points,
    the_prover_refuses_a_layer_5_of_degree_final_poly_len_or_more,
    a_mask_row_takes_any_value,
    the_row_check_refuses_a_broken_witness_before_any_draw,
    the_composition_on_d_q_is_the_composition_on_d0_at_every_s_th_point,
    the_trace_view_takes_the_cosets_from_n_to_d0_points,
);

fn an_honest_main_proof_verifies_in_every_fragment_and_in_phase_2<S: Fixture>() {
    let proof = S::main_proof();
    assert_eq!(proof.len(), S::PROOF_BYTES);
    assert_eq!(proof.len(), S::SPEC_PROOF_BYTES);
    let digest = main_digest::<S>(proof);
    let r = receipts::<S>(&digest, proof);
    assert_eq!(r.as_ref().len(), S::SPEC_NUM_FRAGMENTS);
    for (f, rc) in r.as_ref().iter().enumerate() {
        assert_eq!(rc.fragment as usize, f);
        assert_eq!(rc.transcript_state, r.as_ref()[0].transcript_state, "every receipt carries one transcript state");
    }
    let main = S::main_pi(1);
    let got = finalize::<S::Main, H>(proof, &main, &DEPLOYMENT, &SUBMITTER, &r).expect("phase 2");
    assert_eq!(got, (<S::Main as AirV2>::CIRCUIT_ID, digest));
    assert_eq!(verify_proof::<S::Main, H>(proof, &main, &DEPLOYMENT, &SUBMITTER), Ok(got));
}

fn an_honest_alt_proof_verifies_and_has_the_main_proofs_shape<S: Fixture>() {
    let proof = S::alt_proof();
    assert_eq!(proof.len(), S::PROOF_BYTES);
    let alt = S::alt_pi(2);
    let digest = digest_for_proof::<S, H>(proof, &alt, &DEPLOYMENT, &SUBMITTER).unwrap();
    let r = receipts::<S>(&digest, proof);
    let got = finalize::<S::Alt, H>(proof, &alt, &DEPLOYMENT, &SUBMITTER, &r).expect("phase 2");
    assert_eq!(got, (<S::Alt as AirV2>::CIRCUIT_ID, digest));
    assert_ne!(<S::Alt as AirV2>::CIRCUIT_ID, <S::Main as AirV2>::CIRCUIT_ID);
    // One shape (D6): same length, same header prefix, same chunking. Nothing
    // on the wire names the circuit.
    let main = S::main_proof();
    assert_eq!(proof.len(), main.len());
    assert_eq!(proof[..H_SALT], main[..H_SALT]);
    assert_eq!(S::PAYLOAD_BYTES.div_ceil(CHUNK_BYTES), S::NUM_CHUNKS);
    assert_eq!(S::NUM_CHUNKS, S::SPEC_NUM_CHUNKS);
}

fn every_honest_proof_has_the_fixed_length_whatever_the_witness_and_the_randomness<S: Fixture>() {
    for (n, run) in [(3u64, 0u64), (3, 1), (4, 0)] {
        let p = prove_main::<S>(n, run).expect("honest");
        assert_eq!(p.len(), S::PROOF_BYTES, "witness {n}, run {run}");
        assert!(ProofView::<S>::new(&p).is_ok());
        assert_eq!(
            verify_proof::<S::Main, H>(&p, &S::main_pi(n), &DEPLOYMENT, &SUBMITTER).map(|v| v.0),
            Ok(<S::Main as AirV2>::CIRCUIT_ID)
        );
    }
    let p = prove_alt::<S>(5, 0).expect("honest");
    assert_eq!(p.len(), S::PROOF_BYTES);
}

/// Phase 2 under another digest: the replay stops at the proof of work (the
/// nonce was ground for the proof's own digest; it passes another state with
/// probability 2^-20), and if it passes, the receipts do not match.
fn other_statement(res: Result<(u16, [u8; 32]), Error>) -> bool {
    matches!(res, Err(Error::Transcript(p01_transcript_v2::Error::PowRejected)) | Err(Error::Receipts))
}

fn phase_2_refuses_another_statement<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    let r = receipts::<S>(&digest, proof);
    let main = S::main_pi(1);
    // Another submitter, another consuming program, other public inputs: the
    // recomputed digest differs, so the replay does not reach the receipts' state.
    assert!(other_statement(finalize::<S::Main, H>(proof, &main, &DEPLOYMENT, &[0x11; 32], &r)));
    assert!(other_statement(finalize::<S::Main, H>(proof, &main, &[0x22; 32], &SUBMITTER, &r)));
    assert!(other_statement(finalize::<S::Main, H>(proof, &S::main_pi(9), &DEPLOYMENT, &SUBMITTER, &r)));
    // The other circuit's AIR cannot finalize a main statement.
    assert_eq!(finalize::<S::Alt, H>(proof, &main, &DEPLOYMENT, &SUBMITTER, &r), Err(Error::PublicInputs));
    // Receipts missing, out of place, or from another proof.
    let mut swapped = r;
    swapped.as_mut().swap(0, 1);
    assert_eq!(finalize::<S::Main, H>(proof, &main, &DEPLOYMENT, &SUBMITTER, &swapped), Err(Error::Receipts));
    let last = S::NUM_FRAGMENTS - 1;
    let mut blank = r;
    blank.as_mut()[last] = FragmentReceipt { fragment: last as u8, transcript_state: [0u8; 32] };
    assert_eq!(finalize::<S::Main, H>(proof, &main, &DEPLOYMENT, &SUBMITTER, &blank), Err(Error::Receipts));
    let other = prove_main::<S>(1, 7).expect("second proof of the same witness");
    let other_digest = main_digest::<S>(&other);
    assert_ne!(other_digest, digest, "the statement salt is fresh per proof");
    let other_r = receipts::<S>(&other_digest, &other);
    assert_eq!(finalize::<S::Main, H>(proof, &main, &DEPLOYMENT, &SUBMITTER, &other_r), Err(Error::Receipts));
    // A fragment run under another digest does not verify.
    assert!(verify_fragment::<S, H>(&other_digest, proof, 0).is_err());
    let past = S::NUM_FRAGMENTS;
    assert!(matches!(verify_fragment::<S, H>(&digest, proof, past), Err(Error::BadFragment { got }) if got == past));
}

fn phase_2_checks_the_air_identity_at_z<S: Fixture>() {
    let proof = S::main_proof();
    let digest = main_digest::<S>(proof);
    let p = ProofView::<S>::new(proof).unwrap();
    let ch = replay_transcript::<S, H>(&digest, &p).unwrap();
    let frame = p.ood_frame().unwrap();
    let pi = S::main_pi(1).to_felts().unwrap();
    assert_eq!(verify_phase2::<S::Main>(&ch, &frame, &pi), Ok(()));
    // The chunks recombine with the shape's stride to q(z).
    let q_z = S::Main::quotient_at_z(ch.z, &frame.cur, &frame.next, &ch.alphas, &pi).unwrap();
    assert_eq!(recombine_quotient::<S>(ch.z, &frame.quot), q_z);
    // Any change to one chunk value, one column value at z or at z·g, or one
    // public input breaks the identity.
    let mut f2 = frame;
    f2.quot[7] += Ext::ONE;
    assert_eq!(verify_phase2::<S::Main>(&ch, &f2, &pi), Err(Error::Phase2Mismatch));
    let mut f3 = frame;
    f3.cur.as_mut()[S::CONSTRAINED_COLUMNS - 1] += Ext::ONE;
    assert_eq!(verify_phase2::<S::Main>(&ch, &f3, &pi), Err(Error::Phase2Mismatch));
    let mut f4 = frame;
    f4.next.as_mut()[0] += Ext::ONE;
    assert_eq!(verify_phase2::<S::Main>(&ch, &f4, &pi), Err(Error::Phase2Mismatch));
    let mut pi2 = pi;
    pi2.as_mut()[<S::Main as AirV2>::NUM_PUBLIC_INPUTS - 1] += Felt::ONE;
    assert_eq!(verify_phase2::<S::Main>(&ch, &frame, &pi2), Err(Error::Phase2Mismatch));
    // The other circuit's padding must be zero.
    let mut pad = S::alt_pi(2).to_felts().unwrap();
    assert!(<S::Alt as AirV2>::NUM_PUBLIC_INPUTS < S::PI_FELTS, "the other circuit has padding slots");
    pad.as_mut()[S::PI_FELTS - 1] = Felt::ONE;
    assert_eq!(verify_phase2::<S::Alt>(&ch, &frame, &pad), Err(Error::PublicInputs));
}

fn the_prover_refuses_a_witness_that_breaks_the_air<S: Fixture>() {
    let mut rng = HashDrbg::new([0x42; 32]);
    let mut trace = main_trace::<S>(6);
    trace.columns[3][5] += Felt::ONE; // witness row 5: breaks transitions 4 -> 5 and 5 -> 6
    let pi = S::main_pi(6);
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    assert_eq!(prove::<S::Main, H, _>(&input, &mut rng), Err(Error::Air));

    // Public inputs other than the witness's row 0: the boundary constraint fails.
    let mut rng = HashDrbg::new([0x43; 32]);
    let trace = main_trace::<S>(6);
    let wrong = S::main_pi(7);
    let input = ProverInput { trace: &trace, public_inputs: &wrong, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    assert_eq!(prove::<S::Main, H, _>(&input, &mut rng), Err(Error::Air));

    // A statement of the other circuit.
    let alt = S::alt_pi(6);
    let input = ProverInput { trace: &trace, public_inputs: &alt, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    assert_eq!(prove::<S::Main, H, _>(&input, &mut rng), Err(Error::PublicInputs));
}

/// The other circuit's test AIR (fewer public inputs: boundary constraints on
/// fewer columns of row 0) under the MAIN circuit id. A main statement fills
/// the main AIR's public-input slots, so for this AIR the slots past its own
/// public inputs are padding, which must be zero. A main witness satisfies its
/// constraints whatever those slots hold, so only the padding rule can refuse
/// such a statement.
struct PaddingProbeAir<S: Fixture>(core::marker::PhantomData<S>);

impl<S: Fixture> AirV2 for PaddingProbeAir<S> {
    type Shape = S;
    const CIRCUIT_ID: u16 = <S::Main as AirV2>::CIRCUIT_ID;
    const NUM_PUBLIC_INPUTS: usize = <S::Alt as AirV2>::NUM_PUBLIC_INPUTS;
    const NUM_CONSTRAINTS: usize = <S::Alt as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(z: Ext, cur: &S::Cols, next: &S::Cols, alphas: &S::Alphas, pi: &S::PiFelts) -> Result<Ext, Error> {
        S::Alt::quotient_at_z(z, cur, next, alphas, pi)
    }
}

impl<S: Fixture> AirProver for PaddingProbeAir<S> {
    const WITNESS_ROWS: usize = <S::Alt as AirProver>::WITNESS_ROWS;
    fn rows_hold(trace: &Trace, pi: &S::PiFelts) -> bool {
        S::Alt::rows_hold(trace, pi)
    }
    fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &S::Alphas, pi: &S::PiFelts) -> Vec<Ext> {
        S::Alt::composition_on_lde(lde, alphas, pi)
    }
}

/// The main statement of witness `n` with its limbs in the probe's padding
/// slots replaced by `pad` (index 0 = the lowest padding slot).
fn main_pi_with_padding<S: Fixture>(n: u64, pad: &[u64]) -> PublicStatement<S> {
    let mut st = S::main_pi(n);
    let lo = <S::Alt as AirV2>::NUM_PUBLIC_INPUTS;
    for (i, v) in pad.iter().enumerate() {
        st.limbs.as_mut()[lo + i] = *v;
    }
    st
}

fn the_prover_refuses_a_statement_whose_padding_is_not_zero<S: Fixture>() {
    let (probe_npi, main_npi) = (<PaddingProbeAir<S> as AirV2>::NUM_PUBLIC_INPUTS, <S::Main as AirV2>::NUM_PUBLIC_INPUTS);
    assert!(probe_npi < main_npi && main_npi <= S::PI_FELTS);
    let slots = S::PI_FELTS - probe_npi;
    let n = 16;
    // The main witness of `pi`: row 0 holds the main AIR's slots, so the
    // probe's boundary constraints and every transition hold.
    let prove_len = |pi: &PublicStatement<S>| {
        let trace = main_trace_for::<S>(pi, n);
        let input = ProverInput { trace: &trace, public_inputs: pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
        prove::<PaddingProbeAir<S>, H, _>(&input, &mut main_rng::<S>(n, 0)).map(|p| p.len())
    };
    // A non-zero value in the lowest padding slot only, in the highest only,
    // and in the main statement's own slots (the plain main statement):
    // refused before anything is drawn or committed. Ok(PROOF_BYTES) would be
    // a proof of a statement that phase 2 refuses (its own padding check, SPEC
    // §9 step 1).
    let mut lowest = vec![0u64; slots];
    lowest[0] = 1;
    let mut highest = vec![0u64; slots];
    highest[slots - 1] = 1;
    for pad in [lowest, highest] {
        assert_eq!(prove_len(&main_pi_with_padding::<S>(n, &pad)), Err(Error::PublicInputs), "padding {pad:?}");
    }
    let plain = S::main_pi(n);
    assert!(plain.limbs.as_ref()[probe_npi..main_npi].iter().all(|&l| l != 0), "the plain main statement fills its own slots");
    assert_eq!(prove_len(&plain), Err(Error::PublicInputs), "the plain main statement");
    // Control: the statement with zero padding, whose witness is built from
    // the same secret, proves, and the proof verifies under the probe AIR, so
    // the refusals above come from the padding alone.
    let zero = main_pi_with_padding::<S>(n, &vec![0u64; slots]);
    let trace = main_trace_for::<S>(&zero, n);
    let input = ProverInput { trace: &trace, public_inputs: &zero, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let p = prove::<PaddingProbeAir<S>, H, _>(&input, &mut main_rng::<S>(n, 0)).expect("zero padding proves");
    assert_eq!(
        verify_proof::<PaddingProbeAir<S>, H>(&p, &zero, &DEPLOYMENT, &SUBMITTER).map(|v| v.0),
        Ok(<S::Main as AirV2>::CIRCUIT_ID)
    );
}

/// The main test AIR with X^D added to its composition polynomial (and z^D to
/// its value at z), D = COMPOSITION_DEGREE_BOUND + OFF: an AIR whose
/// composition has degree exactly D, since the test AIR's own is below it.
struct DegreeProbeAir<S: Fixture, const OFF: i64>(core::marker::PhantomData<S>);

impl<S: Fixture, const OFF: i64> DegreeProbeAir<S, OFF> {
    const D: u64 = (S::COMPOSITION_DEGREE_BOUND as i64 + OFF) as u64;
}

impl<S: Fixture, const OFF: i64> AirV2 for DegreeProbeAir<S, OFF> {
    type Shape = S;
    const CIRCUIT_ID: u16 = <S::Main as AirV2>::CIRCUIT_ID;
    const NUM_PUBLIC_INPUTS: usize = <S::Main as AirV2>::NUM_PUBLIC_INPUTS;
    const NUM_CONSTRAINTS: usize = <S::Main as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(z: Ext, cur: &S::Cols, next: &S::Cols, alphas: &S::Alphas, pi: &S::PiFelts) -> Result<Ext, Error> {
        Ok(S::Main::quotient_at_z(z, cur, next, alphas, pi)? + z.exp_u64(Self::D))
    }
}

impl<S: Fixture, const OFF: i64> AirProver for DegreeProbeAir<S, OFF> {
    const WITNESS_ROWS: usize = <S::Main as AirProver>::WITNESS_ROWS;
    fn rows_hold(trace: &Trace, pi: &S::PiFelts) -> bool {
        S::Main::rows_hold(trace, pi)
    }
    fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &S::Alphas, pi: &S::PiFelts) -> Vec<Ext> {
        let mut q = S::Main::composition_on_lde(lde, alphas, pi);
        for (v, x) in q.iter_mut().zip(lde.points()) {
            *v += Ext::from_base(x.exp(Self::D));
        }
        q
    }
}

fn the_prover_bounds_the_composition_degree_at_exactly_its_bound<S: Fixture>() {
    assert_eq!(S::COMPOSITION_DEGREE_BOUND, S::SPEC_COMPOSITION_DEGREE_BOUND);
    assert!(S::SPEC_TEST_COMPOSITION_DEGREE < S::COMPOSITION_DEGREE_BOUND - 1);
    let n = 12;
    let (trace, pi) = (main_trace::<S>(n), S::main_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    // Degree bound - 1, the largest the randomized split takes (the top chunk
    // then fills all n coefficients): the prover proves, and the proof
    // verifies under that AIR, phase 2 included.
    assert_eq!(DegreeProbeAir::<S, -1>::D as usize, S::SPEC_COMPOSITION_DEGREE_BOUND - 1);
    let p = prove::<DegreeProbeAir<S, -1>, H, _>(&input, &mut main_rng::<S>(n, 0)).expect("degree bound - 1 is below the bound");
    assert_eq!(
        verify_proof::<DegreeProbeAir<S, -1>, H>(&p, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0),
        Ok(<S::Main as AirV2>::CIRCUIT_ID)
    );
    // Degree = COMPOSITION_DEGREE_BOUND: refused before anything is committed.
    // A check that let it through would truncate q and publish a proof of
    // another polynomial.
    assert_eq!(DegreeProbeAir::<S, 0>::D as usize, S::SPEC_COMPOSITION_DEGREE_BOUND);
    assert_eq!(prove::<DegreeProbeAir<S, 0>, H, _>(&input, &mut main_rng::<S>(n, 0)), Err(Error::Air));
}

/// The main test AIR returning q on |D_q| + DELTA points instead of the
/// |D_q| points of its view (cut short or padded with zeros), or on none
/// (EMPTY): a malformed AIR.
struct WrongLengthAir<S: Fixture, const DELTA: i64, const EMPTY: bool>(core::marker::PhantomData<S>);

impl<S: Fixture, const DELTA: i64, const EMPTY: bool> AirV2 for WrongLengthAir<S, DELTA, EMPTY> {
    type Shape = S;
    const CIRCUIT_ID: u16 = <S::Main as AirV2>::CIRCUIT_ID;
    const NUM_PUBLIC_INPUTS: usize = <S::Main as AirV2>::NUM_PUBLIC_INPUTS;
    const NUM_CONSTRAINTS: usize = <S::Main as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(z: Ext, cur: &S::Cols, next: &S::Cols, alphas: &S::Alphas, pi: &S::PiFelts) -> Result<Ext, Error> {
        S::Main::quotient_at_z(z, cur, next, alphas, pi)
    }
}

impl<S: Fixture, const DELTA: i64, const EMPTY: bool> AirProver for WrongLengthAir<S, DELTA, EMPTY> {
    const WITNESS_ROWS: usize = <S::Main as AirProver>::WITNESS_ROWS;
    fn rows_hold(trace: &Trace, pi: &S::PiFelts) -> bool {
        S::Main::rows_hold(trace, pi)
    }
    fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &S::Alphas, pi: &S::PiFelts) -> Vec<Ext> {
        let mut q = S::Main::composition_on_lde(lde, alphas, pi);
        assert_eq!(q.len(), lde.points().len());
        let len = if EMPTY { 0 } else { (lde.points().len() as i64 + DELTA) as usize };
        q.resize(len, Ext::ZERO);
        q
    }
}

fn the_prover_refuses_an_air_that_returns_q_on_the_wrong_number_of_points<S: Fixture>() {
    let n = 14;
    let (trace, pi) = (main_trace::<S>(n), S::main_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    assert_eq!(prove::<WrongLengthAir<S, -1, false>, H, _>(&input, &mut main_rng::<S>(n, 0)), Err(Error::Air));
    assert_eq!(prove::<WrongLengthAir<S, 1, false>, H, _>(&input, &mut main_rng::<S>(n, 0)), Err(Error::Air));
    assert_eq!(prove::<WrongLengthAir<S, 0, true>, H, _>(&input, &mut main_rng::<S>(n, 0)), Err(Error::Air));
    // Control: the same AIR at the right length proves.
    let p = prove::<WrongLengthAir<S, 0, false>, H, _>(&input, &mut main_rng::<S>(n, 0)).expect("q on all of D_q");
    assert_eq!(verify_proof::<S::Main, H>(&p, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(<S::Main as AirV2>::CIRCUIT_ID));
}

fn the_prover_refuses_a_layer_5_of_degree_final_poly_len_or_more<S: Fixture>() {
    let n = 13;
    let (trace, pi) = (main_trace::<S>(n), S::main_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    // A wrong fold upstream would leave layer 5 above the degree bound. The
    // prover's twin of the verifier's degree bound refuses it, at the lowest
    // and at the highest coefficient above the bound.
    assert_eq!((S::FINAL_POLY_LEN, S::FINAL_DOMAIN), (S::SPEC_FINAL_POLY_LEN, S::SPEC_FINAL_DOMAIN));
    for index in [S::FINAL_POLY_LEN, S::FINAL_DOMAIN - 1] {
        let fault = Fault::Layer5AboveBound { index, delta: Ext::ONE };
        assert_eq!(
            prove_with_fault::<S::Main, H, _>(&input, &mut main_rng::<S>(n, 0), fault),
            Err(Error::ProverInvariant),
            "coefficient {index} of layer 5"
        );
    }
    // Control: the same witness and randomness prove without the fault.
    let p = prove::<S::Main, H, _>(&input, &mut main_rng::<S>(n, 0)).expect("honest");
    assert_eq!(verify_proof::<S::Main, H>(&p, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(<S::Main as AirV2>::CIRCUIT_ID));
}

fn a_mask_row_takes_any_value<S: Fixture>() {
    // A4b: no constraint reads a mask row, so the AIR holds for every value in
    // it. Only the prover's randomness fills the mask rows, so a test source
    // chooses the values: every mask row of column 0 is 0, of the middle
    // column p - 1, of the last column its own row index; the other columns
    // keep their draws.
    let b = S::MASK_ROWS_MIN;
    let (mid, last) = (S::CONSTRAINED_COLUMNS / 2, S::CONSTRAINED_COLUMNS - 1);
    let n_rows = S::TRACE_LEN;
    let chosen = move |i: usize, v: Felt| {
        let col = i / b;
        if col == 0 {
            Felt::ZERO
        } else if col == mid {
            -Felt::ONE
        } else if col == last {
            Felt::from_u64_reduced((n_rows - b + i % b) as u64)
        } else {
            v
        }
    };
    let mut rng = Rewrite::new(HashDrbg::new([0x44; 32]), mask_row_draws::<S>(), chosen);
    let proof = prove_main_with::<S, _>(8, &mut rng).expect("mask rows are free");
    let pi = S::main_pi(8);
    assert_eq!(verify_proof::<S::Main, H>(&proof, &pi, &DEPLOYMENT, &SUBMITTER).map(|v| v.0), Ok(<S::Main as AirV2>::CIRCUIT_ID));
}

/// A V61 statement is its circuit id and its 40 limbs, as given; a
/// non-canonical limb is refused when the statement becomes felts, in every
/// slot (the profile-R encodings of C6v2 and C7v2 went with that profile).
#[test]
fn a_statement_with_a_non_canonical_limb_is_refused() {
    let st = <ProfileV61 as Fixture>::main_pi(3);
    assert_eq!(st.circuit_id, CIRCUIT_VJS);
    assert_eq!(st.limbs.len(), 40);
    let felts = st.to_felts().expect("canonical");
    assert!(felts.iter().zip(st.limbs.iter()).all(|(f, l)| f.as_u64() == *l));
    for slot in [0, 4, 39] {
        for v in [p01_ext4::MODULUS, u64::MAX] {
            let mut bad = st;
            bad.limbs[slot] = v;
            assert_eq!(bad.to_felts(), Err(Error::PublicInputs), "slot {slot}, limb {v}");
        }
        let mut edge = st;
        edge.limbs[slot] = p01_ext4::MODULUS - 1;
        assert!(edge.to_felts().is_ok(), "slot {slot}: p - 1 is canonical");
    }
}

/// A source that counts what `prove` asks of it.
struct Counting {
    inner: HashDrbg,
    felts: usize,
    bytes: usize,
}

impl Counting {
    fn new(seed: u8) -> Self {
        Counting { inner: HashDrbg::new([seed; 32]), felts: 0, bytes: 0 }
    }
}

impl Csprng for Counting {
    fn fill_felts(&mut self, out: &mut [Felt]) {
        self.felts += out.len();
        self.inner.fill_felts(out)
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        self.bytes += out.len();
        self.inner.fill_bytes(out)
    }
}

/// The row check of the main test AIR (founder decision D21) refuses a
/// witness that breaks its last enforced transition (W - 2 -> W - 1) or a
/// boundary constraint of row 0, and `prove` refuses such a witness with
/// `Error::Air` before it draws anything: no salt, mask row, randomizer or
/// seed is drawn, nothing is committed, and the error carries no value.
fn the_row_check_refuses_a_broken_witness_before_any_draw<S: Fixture>() {
    let n = 6;
    let w = <S::Main as AirProver>::WITNESS_ROWS;
    let pi = S::main_pi(n);
    let pf = pi.to_felts().unwrap();
    let honest = main_trace::<S>(n);
    assert!(<S::Main as AirProver>::rows_hold(&honest, &pf));
    // The last witness row: only the transition W - 2 -> W - 1 reads it (the
    // transition W - 1 -> W, into the mask rows, is not enforced).
    let mut last = main_trace::<S>(n);
    last.columns[0][w - 1] += Felt::ONE;
    assert!(!<S::Main as AirProver>::rows_hold(&last, &pf));
    // Row 0 of one witness under the statement of another: a boundary fails.
    let other = S::main_pi(n + 1);
    assert!(!<S::Main as AirProver>::rows_hold(&honest, &other.to_felts().unwrap()));
    // A trace that is not the witness rows: false, not a panic.
    let mut short = main_trace::<S>(n);
    short.columns[1].pop();
    assert!(!<S::Main as AirProver>::rows_hold(&short, &pf));
    for (trace, st) in [(&last, &pi), (&honest, &other)] {
        let mut rng = Counting::new(0x45);
        let input = ProverInput { trace, public_inputs: st, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
        assert_eq!(prove::<S::Main, H, _>(&input, &mut rng), Err(Error::Air));
        assert_eq!((rng.felts, rng.bytes), (0, 0), "refused before any draw");
    }
    // Control: the honest witness draws its randomness and proves.
    let mut rng = Counting::new(0x45);
    let input = ProverInput { trace: &honest, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let proof = prove::<S::Main, H, _>(&input, &mut rng).expect("an honest witness proves");
    assert_eq!(proof.len(), S::PROOF_BYTES);
    assert!(rng.felts > 0 && rng.bytes > 0);
}

/// The constrained columns of the main witness `n` on D0 (natural order),
/// with mask rows from `rng`, and the points of D0.
fn main_lde<S: Fixture>(n: u64, rng: &mut HashDrbg) -> (Vec<Vec<Felt>>, Vec<Felt>) {
    let cols = main_trace::<S>(n)
        .columns
        .into_iter()
        .map(|mut c| {
            let mut mask = vec![Felt::ZERO; S::TRACE_LEN - c.len()];
            rng.fill_felts(&mut mask);
            c.extend(mask);
            ntt::intt(&mut c, S::OMEGA_TRACE);
            ntt::coset_evaluate(&c, S::LDE_LOG2, SHIFT)
        })
        .collect();
    let mut xs = Vec::with_capacity(S::LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..S::LDE_SIZE {
        xs.push(x);
        x *= S::OMEGA_LDE;
    }
    (cols, xs)
}

/// The main test AIR's composition on D_q (|D_q| points, every s-th point
/// of D0, founder decision D21) is its composition on all of D0 at every
/// s-th point, and the interpolant from D_q has the D0 interpolant's
/// coefficients, both below the bound.
fn the_composition_on_d_q_is_the_composition_on_d0_at_every_s_th_point<S: Fixture>() {
    let n = 9;
    let mut rng = HashDrbg::new([0x46; 32]);
    let (cols, xs) = main_lde::<S>(n, &mut rng);
    let s = composition_domain_stride::<S>();
    let xq: Vec<Felt> = xs.iter().step_by(s).copied().collect();
    assert_eq!(xq.len(), composition_domain_size::<S>());
    let mut alphas = S::Alphas::filled(Ext::ZERO);
    for a in alphas.as_mut().iter_mut() {
        let mut v = [Felt::ZERO; 4];
        rng.fill_felts(&mut v);
        *a = Ext::new(v[0], v[1], v[2], v[3]);
    }
    let pi = S::main_pi(n).to_felts().unwrap();
    let on_d0 = S::Main::composition_on_lde(&TraceLde::<S>::new(&cols, &xs).unwrap(), &alphas, &pi);
    let on_dq = S::Main::composition_on_lde(&TraceLde::<S>::new(&cols, &xq).unwrap(), &alphas, &pi);
    assert_eq!((on_d0.len(), on_dq.len()), (S::LDE_SIZE, composition_domain_size::<S>()));
    assert!(on_dq.iter().zip(on_d0.iter().step_by(s)).all(|(a, b)| a == b), "every s-th point of D0");
    let full = ntt::coset_interpolate_ext(&on_d0, SHIFT);
    let quarter = ntt::coset_interpolate_ext(&on_dq, SHIFT);
    let bound = S::COMPOSITION_DEGREE_BOUND;
    assert!(full[bound..].iter().chain(&quarter[bound..]).all(|c| c.is_zero()));
    assert!(full[..bound] == quarter[..bound]);
}

/// The trace view takes the cosets of D0's group with n to |D0| points and
/// nothing else, and reads position p·s of D0 for point p (founder decision
/// D21).
fn the_trace_view_takes_the_cosets_from_n_to_d0_points<S: Fixture>() {
    let dq = composition_domain_size::<S>();
    assert_eq!(dq, S::COMPOSITION_DEGREE_BOUND.next_power_of_two());
    assert_eq!(dq * composition_domain_stride::<S>(), S::LDE_SIZE);
    let mut cols = vec![vec![Felt::ZERO; S::LDE_SIZE]; S::CONSTRAINED_COLUMNS];
    for (j, v) in cols[0].iter_mut().enumerate() {
        *v = Felt::from_u64_reduced(j as u64);
    }
    for m in [S::TRACE_LEN, dq, S::LDE_SIZE] {
        let xs = vec![Felt::ONE; m];
        let view = TraceLde::<S>::new(&cols, &xs).unwrap_or_else(|| panic!("{m} points"));
        let s = S::LDE_SIZE / m;
        for p in [0, 1, m / 2, m - 1] {
            assert_eq!(view.cur(0, p), Felt::from_u64_reduced((p * s) as u64), "{m} points, point {p}");
            let next = (p * s + BLOWUP) % S::LDE_SIZE;
            assert_eq!(view.next(0, p), Felt::from_u64_reduced(next as u64), "{m} points, point {p}");
        }
    }
    for m in [0, S::TRACE_LEN / 2, dq - 1, dq + 1, 2 * S::LDE_SIZE] {
        let xs = vec![Felt::ONE; m];
        assert!(TraceLde::<S>::new(&cols, &xs).is_none(), "{m} points");
    }
}

/// The tail check on D_q (founder decision D21) covers every index from the
/// composition degree bound to |D_q| - 1: X^31,907 and X^32,767 are refused.
/// X^32,768 takes the constant value 7^32,768 on D_q, so the prover takes it
/// for a constant and the proof it makes is refused at phase 2: an AIR must
/// keep q below the bound itself, by its row check and its degree analysis
/// (`AirProver::rows_hold`). Before D21 the prover refused it (on all of D0).
#[test]
fn the_tail_check_covers_the_window_to_d_q_and_degree_d_q_aliases() {
    type S = ProfileV61;
    assert_eq!(composition_domain_size::<S>(), 32_768);
    assert_eq!((DegreeProbeAir::<S, 860>::D, DegreeProbeAir::<S, 861>::D), (32_767, 32_768));
    let n = 15;
    let (trace, pi) = (main_trace::<S>(n), S::main_pi(n));
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    assert_eq!(prove::<DegreeProbeAir<S, 0>, H, _>(&input, &mut main_rng::<S>(n, 0)), Err(Error::Air));
    assert_eq!(prove::<DegreeProbeAir<S, 860>, H, _>(&input, &mut main_rng::<S>(n, 0)), Err(Error::Air));
    let p = prove::<DegreeProbeAir<S, 861>, H, _>(&input, &mut main_rng::<S>(n, 0)).expect("X^32,768 is a constant on D_q");
    assert_eq!(
        verify_proof::<DegreeProbeAir<S, 861>, H>(&p, &pi, &DEPLOYMENT, &SUBMITTER).err(),
        Some(Error::Phase2Mismatch)
    );
}
