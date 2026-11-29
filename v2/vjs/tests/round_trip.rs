//! Honest VJS proofs verify, on profile V61 (F_p^4, lane ext4), for every
//! scenario of the fixtures: a payment, a merge with a deposit note, an exit
//! with an abandoned change, a claim, a refund, and the three envelope
//! operations (creation, draw, take-back). Each scenario is held to the native
//! relation (`native::check`) before it is proved, the positive control of
//! the AIR.
#![cfg(feature = "prover")]
mod common;

use common::*;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::Shape;
use p01_vjs::layout::WITNESS_ROWS;

#[test]
fn every_scenario_is_in_the_native_relation() {
    for (name, sc) in scenarios() {
        assert_eq!(sc.check(), Ok(()), "{name}");
    }
}

#[test]
fn the_witness_fills_61_columns_of_3844_rows() {
    let b = honest(&payment());
    assert_eq!(b.trace.columns.len(), 61);
    assert!(b.trace.columns.iter().all(|c| c.len() == WITNESS_ROWS));
    assert_eq!(WITNESS_ROWS, 3_844);
    assert_eq!(b.public, payment().p, "the trace computes the nf, cm and root of the native relation");
}

#[test]
fn an_honest_payment_proves_and_verifies_on_v61() {
    let sc = payment();
    let b = honest(&sc);
    let proof = prove_built::<ProfileV61>(&b, "payment").expect("honest proof");
    assert_eq!(proof.len(), ProfileV61::PROOF_BYTES);
    assert_eq!(proof.len(), 230_144);
    let (circuit, _) = verify::<ProfileV61>(&proof, &sc.p).expect("verifies");
    assert_eq!(circuit, p01_compact_v2::params::CIRCUIT_VJS);
}

#[test]
fn every_scenario_proves_and_verifies_on_v61() {
    for (name, sc) in scenarios() {
        let b = honest(&sc);
        assert_eq!(b.public, sc.p, "{name}: the trace's nf, cm and root");
        let proof = prove_built::<ProfileV61>(&b, name).unwrap_or_else(|e| panic!("{name}: {e:?}"));
        verify::<ProfileV61>(&proof, &sc.p).unwrap_or_else(|e| panic!("{name}: {e:?}"));
    }
}

/// The shapes of F_p^3 are gone: an honest V61 proof under the header shape
/// field of V48 (2) or V36 (3), or cut to V48's length (173,664 bytes), is
/// refused before anything else; the untouched proof verifies (control).
#[test]
fn a_v61_proof_labelled_or_cut_as_a_removed_shape_is_refused() {
    use p01_compact_v2::Error;
    let sc = payment();
    let proof = prove_built::<ProfileV61>(&honest(&sc), "cross").unwrap();
    assert!(verify::<ProfileV61>(&proof, &sc.p).is_ok(), "control");
    for old in [2u16, 3] {
        let mut t = proof.clone();
        t[6..8].copy_from_slice(&old.to_le_bytes());
        assert_eq!(verify::<ProfileV61>(&t, &sc.p).err(), Some(Error::BadShape { got: old }), "shape field {old}");
    }
    assert_eq!(
        verify::<ProfileV61>(&proof[..173_664], &sc.p).err(),
        Some(Error::WrongLength { expected: 230_144, got: 173_664 })
    );
}
