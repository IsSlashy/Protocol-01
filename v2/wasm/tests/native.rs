//! The client blob's Rust surface, natively: the byte codec round-trips every
//! fixture of p01-vjs, a proof made through `prove_vjs_with` verifies through
//! `verify_vjs_bytes` (positive control) and fails on any changed statement
//! felt, a witness outside the relation is refused before any proving work,
//! and decoders refuse non-canonical felts.
#[path = "../../vjs/tests/common/mod.rs"]
#[allow(unused_imports, dead_code)]
mod common;

use common::*;
use p01_compact_v2::params::{ProfileV61, CIRCUIT_VJS};
use p01_compact_v2::shape::{FixedArray, Shape};
use p01_compact_v2::statement::{digest_for_proof, PublicStatement};
use p01_transcript_v2::Sha2Backend as H;
use p01_v2_wasm::codec::{decode_public, decode_witness, encode_public, encode_witness, CodecError, PUBLIC_BYTES, WITNESS_BYTES};
use p01_v2_wasm::{digest_vjs_bytes, prove_vjs_with, verify_vjs_bytes, OsCsprng};

#[test]
fn the_codec_round_trips_every_fixture() {
    for (name, sc) in contrasting() {
        let wb = encode_witness(&sc.w);
        assert_eq!(wb.len(), WITNESS_BYTES, "{name}");
        assert_eq!(decode_witness(&wb).unwrap(), sc.w, "{name}: witness");
        let pb = encode_public(&sc.p);
        assert_eq!(pb.len(), PUBLIC_BYTES, "{name}");
        assert_eq!(decode_public(&pb).unwrap(), sc.p, "{name}: statement");
    }
}

#[test]
fn a_proof_made_through_the_blob_surface_verifies_and_binds_every_felt() {
    let sc = payment();
    let (wb, pb) = (encode_witness(&sc.w), encode_public(&sc.p));
    let proof = prove_vjs_with(&wb, &pb, &DEPLOYMENT, &SUBMITTER, 61, &mut rng("blob-surface")).expect("honest proof");
    assert_eq!(proof.len(), ProfileV61::PROOF_BYTES);
    assert_eq!(proof.len(), 230_144);
    // Positive control: the honest statement verifies.
    verify_vjs_bytes(&proof, &pb, &DEPLOYMENT, &SUBMITTER, 61).expect("verifies");
    // Each of the 40 felts changed after proving is refused.
    for k in 0..40 {
        let mut bad = pb.clone();
        let v = u64::from_le_bytes(bad[8 * k..8 * k + 8].try_into().unwrap());
        let nv = if v == 0 { 1 } else { v - 1 };
        bad[8 * k..8 * k + 8].copy_from_slice(&nv.to_le_bytes());
        assert!(verify_vjs_bytes(&proof, &bad, &DEPLOYMENT, &SUBMITTER, 61).is_err(), "felt {k} changed still verifies");
    }
    // Another submitter or deployment: refused.
    assert!(verify_vjs_bytes(&proof, &pb, &DEPLOYMENT, &[0x11; 32], 61).is_err());
    assert!(verify_vjs_bytes(&proof, &pb, &[0x22; 32], &SUBMITTER, 61).is_err());
    // The digest the relayer puts in VerifyFragment is the proof's own.
    let limbs = sc.p.to_limbs();
    let mut l = <<ProfileV61 as Shape>::PiLimbs as FixedArray<u64>>::filled(0);
    l.as_mut().copy_from_slice(&limbs);
    let st = PublicStatement::<ProfileV61>::new(CIRCUIT_VJS, l);
    let want = digest_for_proof::<ProfileV61, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER).unwrap();
    assert_eq!(digest_vjs_bytes(&proof, &pb, &DEPLOYMENT, &SUBMITTER, 61).unwrap(), want);
}

#[test]
fn the_os_csprng_proves_too() {
    let sc = envelope_creation();
    let (wb, pb) = (encode_witness(&sc.w), encode_public(&sc.p));
    let a = prove_vjs_with(&wb, &pb, &DEPLOYMENT, &SUBMITTER, 61, &mut OsCsprng).expect("honest proof");
    let b = prove_vjs_with(&wb, &pb, &DEPLOYMENT, &SUBMITTER, 61, &mut OsCsprng).expect("honest proof");
    verify_vjs_bytes(&a, &pb, &DEPLOYMENT, &SUBMITTER, 61).expect("verifies");
    verify_vjs_bytes(&b, &pb, &DEPLOYMENT, &SUBMITTER, 61).expect("verifies");
    assert_ne!(a, b, "two proofs of one witness share their randomness");
}

/// `OsCsprng::fill_felts` draws up to 4,096 felts per OS call (lane prover,
/// decision D13): every felt of a slice longer than two calls is filled,
/// across the call boundaries and in the short last part, and two draws
/// differ, and no call repeats the previous call's bytes. For a uniform
/// source each failure below has probability about 2^-64 per felt.
#[test]
fn the_os_csprng_fills_every_felt_across_its_calls() {
    use p01_compact_v2::prover::Csprng;
    use p01_compact_v2::Felt;
    for len in [1usize, 4_095, 4_096, 4_097, 8_197] {
        let mut a = vec![Felt::ZERO; len];
        let mut b = vec![Felt::ZERO; len];
        OsCsprng.fill_felts(&mut a);
        OsCsprng.fill_felts(&mut b);
        assert!(a.iter().all(|v| !v.is_zero()), "len {len}: an unfilled felt");
        assert!(a.iter().zip(b.iter()).all(|(x, y)| x != y), "len {len}: two draws agree");
        for k in 4_096..len {
            assert_ne!(a[k], a[k - 4_096], "len {len}: felt {k} repeats the previous call");
        }
    }
}

#[test]
fn a_witness_outside_the_relation_is_refused_before_proving() {
    let mut sc = payment();
    sc.w.outputs[1].v += 1; // the balance is off by one lamport
    let e = prove_vjs_with(&encode_witness(&sc.w), &encode_public(&sc.p), &DEPLOYMENT, &SUBMITTER, 61, &mut rng("bad")).unwrap_err();
    assert!(e.starts_with("witness outside the relation"), "{e}");
    // Positive control: the same witness with the honest value proves.
    let sc = payment();
    assert!(prove_vjs_with(&encode_witness(&sc.w), &encode_public(&sc.p), &DEPLOYMENT, &SUBMITTER, 61, &mut rng("good")).is_ok());
}

#[test]
fn decoders_refuse_non_canonical_felts_and_wrong_lengths() {
    let sc = payment();
    let mut wb = encode_witness(&sc.w);
    // sk limb 0 set to p (non-canonical).
    wb[0..8].copy_from_slice(&0xFFFF_FFFF_0000_0001u64.to_le_bytes());
    assert_eq!(decode_witness(&wb).unwrap_err(), CodecError::NonCanonical { offset: 0 });
    assert!(matches!(decode_witness(&wb[..WITNESS_BYTES - 8]), Err(CodecError::Length { .. })));
    let mut pb = encode_public(&sc.p);
    pb[8..16].copy_from_slice(&u64::MAX.to_le_bytes());
    assert_eq!(decode_public(&pb).unwrap_err(), CodecError::NonCanonical { offset: 8 });
    assert!(prove_vjs_with(&encode_witness(&sc.w), &encode_public(&sc.p), &DEPLOYMENT, &SUBMITTER, 47, &mut rng("p")).is_err());
}

/// The F_p^3 profile codes are retired: 48 (V48) and 36 (V36) are refused by
/// the prover, the verifier and the digest; 61 (V61) proves (control).
#[test]
fn the_retired_profile_codes_are_refused() {
    let sc = payment();
    let (wb, pb) = (encode_witness(&sc.w), encode_public(&sc.p));
    let proof = prove_vjs_with(&wb, &pb, &DEPLOYMENT, &SUBMITTER, 61, &mut rng("codes")).expect("control");
    for old in [48u8, 36] {
        let e = prove_vjs_with(&wb, &pb, &DEPLOYMENT, &SUBMITTER, old, &mut rng("old")).unwrap_err();
        assert!(e.starts_with("unknown profile"), "{old}: {e}");
        assert!(verify_vjs_bytes(&proof, &pb, &DEPLOYMENT, &SUBMITTER, old).unwrap_err().starts_with("unknown profile"));
        assert!(digest_vjs_bytes(&proof, &pb, &DEPLOYMENT, &SUBMITTER, old).unwrap_err().starts_with("unknown profile"));
    }
    assert_eq!(p01_v2_wasm::Profile::from_code(61).unwrap().proof_bytes(), 230_144);
}
