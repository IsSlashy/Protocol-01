//! SPEC-DELTA-V2-VALUE 12.1, family "Public inputs": each of the 40 felts
//! changed after proving (V_min at 37, g at 38 and the era at 39 included) is
//! refused by the whole verifier, and by phase 2 alone under the honest
//! challenges (every felt enters the AIR's identity at z, not only the
//! statement digest); and a statement that differs from the trace in a felt
//! that no other constraint reads on a witness row is refused by that felt's
//! pin (C12), which is what lets `prove` refuse it.
#![cfg(feature = "prover")]
mod common;

use common::*;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::statement::digest;
use p01_compact_v2::verify::{replay_transcript, verify_phase2};
use p01_compact_v2::Error;
use p01_compact_v2::Felt;
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::constraints::Form;
use p01_vjs::native::{pi, Public};
use p01_vjs::trace::Failure;
use p01_vjs::VjsAirV61;

#[test]
fn each_of_the_40_felts_changed_after_proving_is_refused() {
    // A claim fills every public input with a live value (PK included).
    every_felt_changed_after_proving_is_refused(&claim());
}

#[test]
fn with_two_dummy_inputs_each_of_the_40_felts_changed_after_proving_is_refused_too() {
    // No real input, no claim, no envelope, no deposit note, two zero
    // outputs. Phase 2 refuses the change of a felt that any constraint
    // polynomial reads at z, even one that vanishes on the trace (a dummy's
    // membership), so this does not isolate the pins: the row-level test
    // below does.
    let sc = two_dummies();
    assert_eq!(sc.check(), Ok(()), "the witness is in the relation");
    every_felt_changed_after_proving_is_refused(&sc);
}

/// Public input `idx`, one of the 16 felts of the two pin links, plus one.
fn bump_pinned(p: &mut Public, idx: usize) {
    match idx {
        _ if (pi::ROOT..pi::ROOT + 4).contains(&idx) => p.root[idx - pi::ROOT] += Felt::ONE,
        _ if idx == pi::B_DEP => p.b_dep += 1,
        _ if idx == pi::T_LO => p.t_lo += 1,
        _ if idx == pi::T_HI => p.t_hi += 1,
        _ if (pi::PK..pi::PK + 5).contains(&idx) => p.pk[idx - pi::PK] += Felt::ONE,
        _ if (pi::EXT..pi::EXT + 4).contains(&idx) => p.ext[idx - pi::EXT] += Felt::ONE,
        _ => panic!("felt {idx} is not pinned"),
    }
}

#[test]
fn with_two_dummy_inputs_a_statement_off_the_trace_in_a_pinned_felt_is_refused_by_its_pin() {
    // With no real input, no claim, no envelope and no deposit note, no
    // constraint reads the root, B_dep, t_lo, t_hi, PK or ext on a witness
    // row except the pins of the two idle links (C12): a statement that
    // differs from the trace in one of these 16 felts is refused by that
    // felt's pin alone, and `prove` refuses it.
    let sc = two_dummies();
    let pinned: Vec<usize> = (pi::ROOT..pi::ROOT + 4)
        .chain([pi::B_DEP, pi::T_LO, pi::T_HI])
        .chain(pi::PK..pi::PK + 5)
        .chain(pi::EXT..pi::EXT + 4)
        .collect();
    assert_eq!(pinned.len(), 16);
    for idx in pinned {
        let mut b = honest(&sc);
        bump_pinned(&mut b.public, idx);
        let fails = p01_vjs::trace::check_trace(&b.trace.columns, &b.public);
        let own_pin = |x: &Failure| matches!(x, Failure::Event { form: Form::LoadPub(_, i), .. } if *i as usize == idx);
        assert!(!fails.is_empty() && fails.iter().all(own_pin), "felt {idx}: {:?}", &fails[..fails.len().min(6)]);
        assert_eq!(prove_built::<ProfileV61>(&b, "pin").err(), Some(Error::Air), "felt {idx}: prove did not refuse");
    }
}

fn every_felt_changed_after_proving_is_refused(sc: &Scenario) {
    let sc = *sc;
    let b = honest(&sc);
    let proof = prove_built::<ProfileV61>(&b, "pi").expect("honest");
    verify::<ProfileV61>(&proof, &sc.p).expect("positive control");
    let st = statement::<ProfileV61>(&sc.p);
    let view = ProofView::<ProfileV61>::new(&proof).unwrap();
    let dg = digest::<ProfileV61, H>(&st, &DEPLOYMENT, &SUBMITTER, view.salt()).unwrap();
    let ch = replay_transcript::<ProfileV61, H>(&dg, &view).unwrap();
    let frame = view.ood_frame().unwrap();
    let felts = st.to_felts().unwrap();
    assert_eq!(verify_phase2::<VjsAirV61>(&ch, &frame, &felts), Ok(()), "phase 2 control");
    let mut refused_whole = 0;
    let mut refused_phase2 = 0;
    for k in 0..pi::COUNT {
        let mut limbs = st.limbs;
        limbs.as_mut()[k] = (Felt::from_canonical(limbs.as_ref()[k]).unwrap() + Felt::ONE).as_u64();
        let st2 = p01_compact_v2::statement::PublicStatement::<ProfileV61>::new(st.circuit_id, limbs);
        let whole = p01_compact_v2::verify::verify_proof::<VjsAirV61, H>(&proof, &st2, &DEPLOYMENT, &SUBMITTER);
        assert!(whole.is_err(), "felt {k}: the whole verifier accepted");
        refused_whole += 1;
        let mut f2 = felts;
        f2.as_mut()[k] += Felt::ONE;
        assert_eq!(verify_phase2::<VjsAirV61>(&ch, &frame, &f2), Err(Error::Phase2Mismatch), "felt {k}: phase 2 alone accepted");
        refused_phase2 += 1;
    }
    assert_eq!((refused_whole, refused_phase2), (40, 40));
}

#[test]
fn v_min_g_and_the_era_are_pinned_where_they_are_read() {
    // V_min: the output minimum and the abandon term; g and the era: the
    // nullifier's last block (felts 30 and 31 of both domains).
    assert_eq!((pi::V_MIN, pi::G, pi::ERA), (37, 38, 39));
    let sc = payment();
    for (name, edit) in [
        ("V_min", Box::new(|p: &mut p01_vjs::native::Public| p.v_min += 1) as Box<dyn Fn(&mut p01_vjs::native::Public)>),
        ("g", Box::new(|p: &mut p01_vjs::native::Public| p.g += 1)),
        ("era", Box::new(|p: &mut p01_vjs::native::Public| p.era += 1)),
    ] {
        let mut b = honest(&sc);
        edit(&mut b.public);
        let fails = p01_vjs::trace::check_trace(&b.trace.columns, &b.public);
        assert!(!fails.is_empty(), "{name}");
        assert_eq!(prove_built::<ProfileV61>(&b, name).err(), Some(Error::Air), "{name}");
    }
}
