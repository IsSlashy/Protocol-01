//! The native reference of the relation (`native::check`, the clauses the
//! AIR is held to) refuses each spend branch with the clause it breaks, and
//! the time clause exactly at its edges.
//!
//! The negative families (negative_claims.rs and others) hold the AIR to these
//! clauses through the proof; this file holds the reference itself, so that a
//! weakened clause in `check` cannot pass unseen (T1 pass 2, 2026-11-04: the
//! guards of the four branches and both terms of the claim-side time quantity
//! survived every proof-level test).
#![cfg(feature = "prover")]
mod common;

use common::*;
use p01_ext3::Felt;
use p01_vjs::native::{self, Violation};

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

#[test]
fn every_honest_scenario_is_in_the_relation() {
    for (name, sc) in scenarios() {
        assert_eq!(sc.check(), Ok(()), "{name}");
    }
}

#[test]
fn a_claim_to_another_address_breaks_the_claim_clause() {
    for k in 0..5 {
        let mut sc = claim();
        sc.p.pk[k] += Felt::ONE;
        assert_eq!(sc.check(), Err(Violation::Claim(0)), "pk limb {k}");
    }
}

#[test]
fn a_refund_by_another_owner_breaks_the_refund_clause() {
    let mut sc = refund();
    let (_, other) = key("mallory");
    let inp = sc.w.inputs[0];
    sc.w.inputs[0].o_ref = native::owner(&other, inp.d, &inp.beta);
    let sc = sc.finish();
    assert_eq!(sc.check(), Err(Violation::Refund(0)));
}

#[test]
fn a_take_back_by_another_subscriber_breaks_the_take_back_clause() {
    for k in 0..4 {
        let mut sc = envelope_take_back();
        sc.w.inputs[0].pk[k] += Felt::ONE;
        let sc = sc.finish();
        assert_eq!(sc.check(), Err(Violation::TakeBack(0)), "pk limb {k}");
    }
}

#[test]
fn a_draw_by_another_service_breaks_the_draw_clause() {
    let mut sc = envelope_draw();
    let (_, other) = key("mallory-service");
    let inp = sc.w.inputs[0];
    sc.w.inputs[0].o_ref = native::owner(&other, inp.d, &inp.beta);
    let sc = sc.finish();
    assert_eq!(sc.check(), Err(Violation::Draw(0)));
}

/// Claim and take-back (rb 0) hold strictly before t_exp: t_hi < t_exp, i.e.
/// t_exp - t_hi - 1 in [0, 2^40). Refund and draw (rb 1) hold from t_exp on:
/// t_lo - t_exp in [0, 2^40).
#[test]
fn the_time_clause_holds_exactly_at_its_edges() {
    let mut sc = claim();
    sc.w.inputs[0].t_exp = f(T_HI + 1);
    assert_eq!(sc.finish().check(), Ok(()), "claim, t_exp = t_hi + 1");
    sc.w.inputs[0].t_exp = f(T_HI);
    assert_eq!(sc.finish().check(), Err(Violation::Time(0)), "claim, t_exp = t_hi");
    sc.w.inputs[0].t_exp = f(T_HI - 1);
    assert_eq!(sc.finish().check(), Err(Violation::Time(0)), "claim, t_exp = t_hi - 1");
    sc.w.inputs[0].t_exp = f(T_HI + (1 << 40));
    assert_eq!(sc.finish().check(), Ok(()), "claim, t_exp = t_hi + 2^40");
    sc.w.inputs[0].t_exp = f(T_HI + (1 << 40) + 1);
    assert_eq!(sc.finish().check(), Err(Violation::Time(0)), "claim, t_exp = t_hi + 2^40 + 1");

    let mut sc = refund();
    sc.w.inputs[0].t_exp = f(T_LO);
    assert_eq!(sc.finish().check(), Ok(()), "refund, t_exp = t_lo");
    sc.w.inputs[0].t_exp = f(T_LO + 1);
    assert_eq!(sc.finish().check(), Err(Violation::Time(0)), "refund, t_exp = t_lo + 1");

    let mut sc = envelope_take_back();
    sc.w.inputs[0].t_exp = f(T_HI);
    let sc = sc.finish();
    assert_eq!(sc.check(), Err(Violation::Time(0)), "take-back, t_exp = t_hi");

    let mut sc = envelope_draw();
    sc.w.inputs[0].t_exp = f(T_LO + 1);
    let sc = sc.finish();
    assert_eq!(sc.check(), Err(Violation::Time(0)), "draw, t_exp = t_lo + 1");
}
