//! Honest VJS proofs verify, on profile V48 and on its fallback V36, for every
//! scenario of the fixtures: a payment, a merge with a deposit note, an exit
//! with an abandoned change, a claim, a refund, and the three envelope
//! operations (creation, draw, take-back). Each scenario is held to the native
//! relation (`native::check`) before it is proved, the positive control of
//! the AIR.
#![cfg(feature = "prover")]
mod common;

use common::*;
use p01_compact_v2::params::{ProfileV36, ProfileV48};
use p01_compact_v2::Shape;
use p01_vjs::layout::WITNESS_ROWS;

#[test]
fn every_scenario_is_in_the_native_relation() {
    for (name, sc) in scenarios() {
        assert_eq!(sc.check(), Ok(()), "{name}");
    }
}

#[test]
fn the_witness_fills_61_columns_of_3898_rows() {
    let b = honest(&payment());
    assert_eq!(b.trace.columns.len(), 61);
    assert!(b.trace.columns.iter().all(|c| c.len() == WITNESS_ROWS));
    assert_eq!(b.public, payment().p, "the trace computes the nf, cm and root of the native relation");
}

#[test]
fn an_honest_payment_proves_and_verifies_on_v48() {
    let sc = payment();
    let b = honest(&sc);
    let proof = prove_built::<ProfileV48>(&b, "payment").expect("honest proof");
    assert_eq!(proof.len(), ProfileV48::PROOF_BYTES);
    assert_eq!(proof.len(), 173_664);
    let (circuit, _) = verify::<ProfileV48>(&proof, &sc.p).expect("verifies");
    assert_eq!(circuit, p01_compact_v2::params::CIRCUIT_VJS);
}

#[test]
fn every_scenario_proves_and_verifies_on_v48() {
    for (name, sc) in scenarios() {
        let b = honest(&sc);
        assert_eq!(b.public, sc.p, "{name}: the trace's nf, cm and root");
        let proof = prove_built::<ProfileV48>(&b, name).unwrap_or_else(|e| panic!("{name}: {e:?}"));
        verify::<ProfileV48>(&proof, &sc.p).unwrap_or_else(|e| panic!("{name}: {e:?}"));
    }
}

#[test]
fn the_same_air_proves_and_verifies_on_the_v36_fallback() {
    for (name, sc) in [("payment", payment()), ("envelope_draw", envelope_draw())] {
        let b = honest(&sc);
        let proof = prove_built::<ProfileV36>(&b, name).expect("honest V36 proof");
        assert_eq!(proof.len(), 133_344);
        verify::<ProfileV36>(&proof, &sc.p).unwrap_or_else(|e| panic!("{name}: {e:?}"));
    }
}

#[test]
fn a_v48_proof_is_not_a_v36_proof() {
    let sc = payment();
    let proof = prove_built::<ProfileV48>(&honest(&sc), "cross").unwrap();
    assert!(verify::<ProfileV36>(&proof, &sc.p).is_err());
}
