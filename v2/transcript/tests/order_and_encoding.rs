//! `StarkTranscript` refuses to draw a challenge before everything it depends
//! on is absorbed, refuses wrong lengths and non-canonical field encodings
//! (audit F28), and refuses a bad proof-of-work nonce. Also: step and round are
//! domain-separated at the low level.

mod common;
use common::*;
use core::num::NonZeroU64;
use p01_ext4::{Ext4, MODULUS};
use p01_transcript_v2::{Error, Params, Sha2Backend, Step, Transcript};

fn fresh() -> T {
    T::new(&[1u8; 32], params()).unwrap()
}

#[test]
fn challenges_cannot_be_drawn_early() {
    let p = params();
    let inp = fixed_inputs([1u8; 32]);
    let mut c = vec![Ext4::ZERO; p.num_composition_coeffs];

    // composition coefficients before the trace commitment
    let mut t = fresh();
    assert_eq!(t.draw_composition_coeffs(&mut c), Err(Error::OutOfOrder { expected: Some(Step::TraceCommit), got: Step::CompositionCoeffs }));

    // z before the quotient commitment (the F52 ordering)
    let mut t = fresh();
    t.commit_trace(&inp.trace).unwrap();
    assert!(matches!(t.draw_ood_point(), Err(Error::OutOfOrder { got: Step::OodPoint, .. })));
    t.draw_composition_coeffs(&mut c).unwrap();
    assert!(matches!(t.draw_ood_point(), Err(Error::OutOfOrder { got: Step::OodPoint, .. })));
    t.commit_quotient(&inp.quotient).unwrap();
    t.draw_ood_point().unwrap();

    // deep coefficients before the OOD evaluations
    let mut d = vec![Ext4::ZERO; p.num_deep_coeffs];
    assert!(matches!(t.draw_deep_coeffs(&mut d), Err(Error::OutOfOrder { got: Step::DeepCoeffs, .. })));
    t.absorb_ood_evals(&enc(&inp.ood)).unwrap();
    t.draw_deep_coeffs(&mut d).unwrap();

    // a FRI fold before its layer commitment
    assert!(matches!(t.draw_fri_fold(), Err(Error::OutOfOrder { got: Step::FriFold, .. })));
    t.commit_fri_layer(&inp.fri[0]).unwrap();
    // two commitments in a row
    assert!(matches!(t.commit_fri_layer(&inp.fri[1]), Err(Error::OutOfOrder { got: Step::FriLayerCommit, .. })));
    t.draw_fri_fold().unwrap();
    t.commit_fri_layer(&inp.fri[1]).unwrap();
    t.draw_fri_fold().unwrap();
    // the final polynomial before the last layer
    assert!(matches!(t.absorb_fri_final_poly(&enc(&inp.final_poly)), Err(Error::OutOfOrder { got: Step::FriFinalPoly, .. })));
    t.commit_fri_layer(&inp.fri[2]).unwrap();
    t.draw_fri_fold().unwrap();
    // one layer too many
    assert!(matches!(t.commit_fri_layer(&inp.fri[2]), Err(Error::OutOfOrder { got: Step::FriLayerCommit, .. })));

    // query positions before grinding
    t.absorb_fri_final_poly(&enc(&inp.final_poly)).unwrap();
    let mut q = vec![0u64; p.num_queries];
    assert!(matches!(t.draw_query_positions(&mut q), Err(Error::OutOfOrder { got: Step::QueryPositions, .. })));
    t.grind().unwrap();
    t.draw_query_positions(&mut q).unwrap();
    // nothing after the end
    assert_eq!(t.draw_query_positions(&mut q), Err(Error::OutOfOrder { expected: None, got: Step::QueryPositions }));
}

#[test]
fn a_failed_step_does_not_advance_or_mutate_the_transcript() {
    let inp = fixed_inputs([1u8; 32]);
    let mut t = fresh();
    let s0 = t.state();
    assert!(t.commit_trace(&inp.trace[..63]).is_err());
    assert_eq!(t.state(), s0);
    t.commit_trace(&inp.trace).unwrap();
    assert_ne!(t.state(), s0);
}

#[test]
fn wrong_lengths_are_refused() {
    let p = params();
    let inp = fixed_inputs([1u8; 32]);
    let mut t = fresh();
    assert_eq!(t.commit_trace(&inp.trace[..32]), Err(Error::WrongLength { step: Step::TraceCommit, expected: 64, got: 32 }));
    t.commit_trace(&inp.trace).unwrap();
    let mut c = vec![Ext4::ZERO; p.num_composition_coeffs + 1];
    assert!(matches!(t.draw_composition_coeffs(&mut c), Err(Error::WrongLength { step: Step::CompositionCoeffs, .. })));
    t.draw_composition_coeffs(&mut c[..p.num_composition_coeffs]).unwrap();
    t.commit_quotient(&inp.quotient).unwrap();
    t.draw_ood_point().unwrap();
    let mut ood = enc(&inp.ood);
    ood.pop();
    assert!(matches!(t.absorb_ood_evals(&ood), Err(Error::WrongLength { step: Step::OodEvals, .. })));
}

#[test]
fn non_canonical_field_encodings_are_refused() {
    let p = params();
    let inp = fixed_inputs([1u8; 32]);
    for (elem, limb) in [(0usize, 0usize), (1, 2), (3, 1), (2, 3)] {
        for bad in [MODULUS, u64::MAX] {
            let mut t = fresh();
            t.commit_trace(&inp.trace).unwrap();
            let mut c = vec![Ext4::ZERO; p.num_composition_coeffs];
            t.draw_composition_coeffs(&mut c).unwrap();
            t.commit_quotient(&inp.quotient).unwrap();
            t.draw_ood_point().unwrap();
            let mut ood = enc(&inp.ood);
            let off = 32 * elem + 8 * limb;
            ood[off..off + 8].copy_from_slice(&bad.to_le_bytes());
            assert_eq!(t.absorb_ood_evals(&ood), Err(Error::NonCanonical { step: Step::OodEvals, index: elem }));
        }
    }
}

#[test]
fn bad_pow_nonce_is_refused() {
    let inp = fixed_inputs([1u8; 32]);
    let good = run(&inp, None).unwrap();
    assert_eq!(run(&inp, Some(good.nonce ^ 1)).err(), Some(Error::PowRejected));
    assert!(run(&inp, Some(good.nonce)).is_ok());
}

#[test]
fn params_are_validated() {
    let bad = [
        Params { lde_domain_size: 0, ..params() },
        Params { grinding_bits: 65, ..params() },
        Params { num_queries: 0, ..params() },
        Params { commitment_bytes: 0, ..params() },
        // gate WP2+WP3 item 3: the four clauses the break verifier found untested
        Params { num_ood_evals: 0, ..params() },          // V35
        Params { fri_final_poly_len: 0, ..params() },     // V36
        Params { num_composition_coeffs: 0, ..params() }, // B25a
        Params { num_deep_coeffs: 0, ..params() },        // B25b
    ];
    for b in bad {
        assert!(matches!(T::new(&[0; 32], b), Err(Error::InvalidParams)), "{b:?}");
    }
}

#[test]
fn step_and_round_are_domain_separated() {
    let mut states = Vec::new();
    for (step, round) in [(Step::TraceCommit, 0u32), (Step::QuotientCommit, 0), (Step::FriLayerCommit, 0), (Step::FriLayerCommit, 1)] {
        let mut t = Transcript::<Sha2Backend>::new(&[0; 32]);
        t.absorb(step, round, b"same data");
        states.push(t.state());
    }
    for i in 0..states.len() {
        for j in 0..i {
            assert_ne!(states[i], states[j]);
        }
    }
    // absorb boundaries are bound: "ab" != "a" then "b"
    let mut t1 = Transcript::<Sha2Backend>::new(&[0; 32]);
    t1.absorb(Step::TraceCommit, 0, b"ab");
    let mut t2 = Transcript::<Sha2Backend>::new(&[0; 32]);
    t2.absorb(Step::TraceCommit, 0, b"a");
    t2.absorb(Step::TraceCommit, 0, b"b");
    assert_ne!(t1.state(), t2.state());
    // two challenges at the same (step, round) in a row differ: the state ratchets
    let mut t = Transcript::<Sha2Backend>::new(&[0; 32]);
    let a = t.challenge_ext(Step::FriFold, 0);
    let b = t.challenge_ext(Step::FriFold, 0);
    assert_ne!(a, b);
    let mut out = [0u64; 4];
    t.challenge_indices(Step::QueryPositions, 0, NonZeroU64::new(1 << 20).unwrap(), &mut out);
}

// ------------------------------------------------------------------ round 2
// Verifier round 1 (wp3) found that removing these checks survived every test:
// V8/V32 (final polynomial canonicity), V30 (query count), V31 (DEEP count),
// V33 (absorb before the check). Each test below kills its mutation
// (logs/wp3/r2-mutations-after-tests.log).

/// A transcript that has absorbed everything up to the FRI final polynomial.
fn at_final_poly() -> T {
    let p = params();
    let inp = fixed_inputs([1u8; 32]);
    let mut t = fresh();
    t.commit_trace(&inp.trace).unwrap();
    let mut c = vec![Ext4::ZERO; p.num_composition_coeffs];
    t.draw_composition_coeffs(&mut c).unwrap();
    t.commit_quotient(&inp.quotient).unwrap();
    t.draw_ood_point().unwrap();
    t.absorb_ood_evals(&enc(&inp.ood)).unwrap();
    let mut d = vec![Ext4::ZERO; p.num_deep_coeffs];
    t.draw_deep_coeffs(&mut d).unwrap();
    for layer in &inp.fri {
        t.commit_fri_layer(layer).unwrap();
        t.draw_fri_fold().unwrap();
    }
    t
}

/// A transcript that has just drawn z.
fn at_ood_evals() -> T {
    let p = params();
    let inp = fixed_inputs([1u8; 32]);
    let mut t = fresh();
    t.commit_trace(&inp.trace).unwrap();
    let mut c = vec![Ext4::ZERO; p.num_composition_coeffs];
    t.draw_composition_coeffs(&mut c).unwrap();
    t.commit_quotient(&inp.quotient).unwrap();
    t.draw_ood_point().unwrap();
    t
}

#[test]
fn non_canonical_final_poly_is_refused_and_state_unchanged() {
    // Audit F28 for the FRI remainder. params(): fri_final_poly_len = 2, so
    // element 1 is a non-first element; every limb position is covered.
    let inp = fixed_inputs([1u8; 32]);
    assert_eq!(params().fri_final_poly_len, 2);
    for (elem, limb) in [(0usize, 0usize), (1, 0), (1, 1), (1, 2), (1, 3)] {
        for bad in [MODULUS, MODULUS + 1, u64::MAX] {
            let mut t = at_final_poly();
            let s0 = t.state();
            let mut fp = enc(&inp.final_poly);
            let off = 32 * elem + 8 * limb;
            fp[off..off + 8].copy_from_slice(&bad.to_le_bytes());
            assert_eq!(
                t.absorb_fri_final_poly(&fp),
                Err(Error::NonCanonical { step: Step::FriFinalPoly, index: elem }),
                "elem {elem} limb {limb} value {bad:#x}"
            );
            assert_eq!(t.state(), s0, "a refused final polynomial changed the state");
            // wrong lengths are refused too, without touching the state
            let good = enc(&inp.final_poly);
            assert!(matches!(t.absorb_fri_final_poly(&good[..good.len() - 1]), Err(Error::WrongLength { step: Step::FriFinalPoly, .. })));
            let mut long = good.clone();
            long.extend_from_slice(&[0u8; 32]);
            assert!(matches!(t.absorb_fri_final_poly(&long), Err(Error::WrongLength { step: Step::FriFinalPoly, .. })));
            assert_eq!(t.state(), s0);
            // still at the same step: the canonical polynomial is accepted, and the
            // result is the same as if the refused calls had never happened
            t.absorb_fri_final_poly(&good).unwrap();
            let mut clean = at_final_poly();
            clean.absorb_fri_final_poly(&good).unwrap();
            assert_eq!(t.state(), clean.state());
        }
    }
}

#[test]
fn refused_ood_evals_leave_state_unchanged() {
    let inp = fixed_inputs([1u8; 32]);
    let good = enc(&inp.ood);
    // params(): num_ood_evals = 4; first, middle and last element
    for (elem, limb) in [(0usize, 0usize), (2, 1), (3, 2), (3, 3)] {
        for bad in [MODULUS, u64::MAX] {
            let mut t = at_ood_evals();
            let s0 = t.state();
            let mut ev = good.clone();
            let off = 32 * elem + 8 * limb;
            ev[off..off + 8].copy_from_slice(&bad.to_le_bytes());
            assert_eq!(t.absorb_ood_evals(&ev), Err(Error::NonCanonical { step: Step::OodEvals, index: elem }));
            assert_eq!(t.state(), s0, "a refused OOD evaluation changed the state");
            assert!(matches!(t.absorb_ood_evals(&good[..good.len() - 32]), Err(Error::WrongLength { step: Step::OodEvals, .. })));
            assert_eq!(t.state(), s0);
            t.absorb_ood_evals(&good).unwrap();
            let mut clean = at_ood_evals();
            clean.absorb_ood_evals(&good).unwrap();
            assert_eq!(t.state(), clean.state());
        }
    }
}

#[test]
fn query_position_count_mismatch_is_refused() {
    // A verifier that silently drew fewer than num_queries positions would lose
    // soundness without noticing.
    let p = params();
    let inp = fixed_inputs([1u8; 32]);
    let expected = run(&inp, None).unwrap();
    for n in [0usize, 1, p.num_queries - 1, p.num_queries + 1, 2 * p.num_queries] {
        let mut t = at_final_poly();
        t.absorb_fri_final_poly(&enc(&inp.final_poly)).unwrap();
        t.grind().unwrap();
        let s0 = t.state();
        let mut q = vec![0u64; n];
        assert_eq!(
            t.draw_query_positions(&mut q),
            Err(Error::WrongLength { step: Step::QueryPositions, expected: p.num_queries, got: n })
        );
        assert_eq!(t.state(), s0);
        let mut q = vec![0u64; p.num_queries];
        t.draw_query_positions(&mut q).unwrap();
        assert_eq!(q, expected.queries);
    }
}

#[test]
fn deep_coeff_count_mismatch_is_refused() {
    let p = params();
    let inp = fixed_inputs([1u8; 32]);
    let expected = run(&inp, None).unwrap();
    for n in [0usize, 1, p.num_deep_coeffs - 1, p.num_deep_coeffs + 1] {
        let mut t = at_ood_evals();
        t.absorb_ood_evals(&enc(&inp.ood)).unwrap();
        let s0 = t.state();
        let mut d = vec![Ext4::ZERO; n];
        assert_eq!(
            t.draw_deep_coeffs(&mut d),
            Err(Error::WrongLength { step: Step::DeepCoeffs, expected: p.num_deep_coeffs, got: n })
        );
        assert_eq!(t.state(), s0);
        let mut d = vec![Ext4::ZERO; p.num_deep_coeffs];
        t.draw_deep_coeffs(&mut d).unwrap();
        assert_eq!(d, expected.deep);
    }
}
