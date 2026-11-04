//! The Rust transcript reproduces the independent Python implementation of
//! SPEC.md byte for byte, and is deterministic.

mod common;
#[allow(dead_code)]
#[path = "data/py_vectors.rs"]
mod py_vectors;

use common::*;
use p01_ext4::Ext4;
use p01_transcript_v2::{statement_digest, Sha2Backend, Statement};
use py_vectors::*;

fn e(c: [u64; 4]) -> Ext4 {
    Ext4::from_canonical_u64s(c).unwrap()
}

fn pis_bytes() -> Vec<u8> {
    PY_PIS.iter().flat_map(|v| v.to_le_bytes()).collect()
}

fn digest_for(submitter: [u8; 32], pis: &[u8]) -> [u8; 32] {
    let deployment: [u8; 32] = core::array::from_fn(|i| i as u8);
    let salt = [0x5Au8; 32];
    statement_digest::<Sha2Backend>(&Statement {
        version: 2,
        air_id: 7,
        circuit_id: 1,
        deployment: &deployment,
        submitter: &submitter,
        salt: &salt,
        public_inputs: pis,
    })
    .unwrap()
}

#[test]
fn statement_digest_matches_python() {
    assert_eq!(hex(&digest_for([0xA1; 32], &pis_bytes())), PY_DIGEST_A);
    assert_eq!(hex(&digest_for([0xB2; 32], &pis_bytes())), PY_DIGEST_B);
    assert_eq!(hex(&digest_for([0xA1; 32], &[])), PY_DIGEST_EMPTY);
}

fn check_run(o: &Outputs, py: &PyRun) {
    assert_eq!(o.comp, py.comp.iter().map(|c| e(*c)).collect::<Vec<_>>(), "composition coefficients");
    assert_eq!(o.z, e(py.z), "ood point");
    assert_eq!(o.deep, py.deep.iter().map(|c| e(*c)).collect::<Vec<_>>(), "deep coefficients");
    assert_eq!(o.folds, py.fold.iter().map(|c| e(*c)).collect::<Vec<_>>(), "fri folds");
    assert_eq!(o.nonce, py.nonce, "grinding nonce (smallest valid)");
    assert_eq!(o.queries, py.queries.to_vec(), "query positions");
    assert_eq!(hex(&o.final_state), py.final_state, "final state");
}

#[test]
fn full_transcript_matches_python() {
    let a = run(&fixed_inputs(digest_for([0xA1; 32], &pis_bytes())), None).unwrap();
    check_run(&a, &PY_RUN_A);
    let b = run(&fixed_inputs(digest_for([0xB2; 32], &pis_bytes())), None).unwrap();
    check_run(&b, &PY_RUN_B);
}

#[test]
fn verifier_side_replay_matches_prover_side() {
    let inp = fixed_inputs(digest_for([0xA1; 32], &pis_bytes()));
    let prover = run(&inp, None).unwrap();
    let verifier = run(&inp, Some(prover.nonce)).unwrap();
    assert_eq!(prover, verifier);
}

#[test]
fn transcript_is_deterministic() {
    let inp = fixed_inputs([7u8; 32]);
    let a = run(&inp, None).unwrap();
    for _ in 0..3 {
        assert_eq!(run(&inp, None).unwrap(), a);
    }
}

#[test]
fn grinding_nonce_is_the_smallest_valid_one() {
    let inp = fixed_inputs(digest_for([0xA1; 32], &pis_bytes()));
    let o = run(&inp, None).unwrap();
    // smallest valid nonce: every smaller nonce is rejected by the verifier path
    for bad in [0, 1, o.nonce - 1] {
        assert!(run(&inp, Some(bad)).is_err(), "nonce {bad} must be rejected");
    }
}

#[test]
fn deployed_grinding_matches_python() {
    // The vector runs above grind 16 bits (cheap, many tests replay them); this
    // one runs the deployed GRINDING_BITS_V2 = 20 (lane ext4, 2026-11-03) once.
    assert_eq!(p01_transcript_v2::GRINDING_BITS_V2, 20);
    let mut p = params();
    p.grinding_bits = p01_transcript_v2::GRINDING_BITS_V2;
    let inp = fixed_inputs(digest_for([0xA1; 32], &pis_bytes()));
    let o = run_with(&inp, None, p).unwrap();
    assert_eq!(o.nonce, PY_RUN_A20.nonce, "grinding nonce at 20 bits (smallest valid)");
    assert_eq!(o.queries, PY_RUN_A20.queries.to_vec(), "query positions after 20-bit grinding");
    assert_eq!(hex(&o.final_state), PY_RUN_A20.final_state, "final state");
    // the verifier side accepts it and refuses the nonce just below
    assert_eq!(run_with(&inp, Some(o.nonce), p).unwrap(), o);
    assert!(run_with(&inp, Some(o.nonce - 1), p).is_err());
}
