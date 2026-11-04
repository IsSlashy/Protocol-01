//! The native reference of the relation (`native::check`, the clauses the
//! AIR is held to): every clause refuses with its own violation, each bound
//! exactly at its edge (the accepted value next to the refused one).
//!
//! The negative families (negative_claims.rs and others) hold the AIR to these
//! clauses through the proof; this file holds the reference itself, so that a
//! weakened clause in `check` cannot pass unseen (T1 pass 2 of the L1 lane,
//! 2026-11-04: `check -> Ok(())`, the guards of the four branches, the flag
//! rules, the time, maturity, cap and range quantities all survived every
//! proof-level test).
#![cfg(feature = "prover")]
mod common;

use common::*;
use p01_compact_v2::Felt; // T7 merge: V61 (was p01_ext3::Felt; the base field is unchanged)
use p01_poseidon2::tree::ZEROS_V2;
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

/// The valid (kind, okind, rb) are (0,0,0), (1,0,0), (0,1,0), (0,1,1), (0,2,0), (0,2,1): every honest scenario
/// holds one of them (payment, merge, claim, refund, take-back, draw). Each rule refuses on its own.
#[test]
fn each_flag_rule_refuses_on_its_own() {
    // (kind, okind, rb)
    for (kind, okind, rb) in [(2, 0, 0), (0, 0, 2), (0, 3, 0), (0, 0, 1), (1, 1, 0), (1, 2, 0), (1, 0, 1)] {
        let mut sc = payment();
        sc.w.inputs[0].kind = kind;
        sc.w.inputs[0].okind = okind;
        sc.w.inputs[0].rb = rb;
        assert_eq!(sc.check(), Err(Violation::Flags(0)), "kind {kind}, okind {okind}, rb {rb}");
    }
}

/// The envelope a creation pays into (env_owner) is the note its take-back and its draw spend (T2 under IV 265).
#[test]
fn the_envelope_a_subscriber_creates_is_the_one_its_branches_spend() {
    let env = envelope("consistency", T_HI + 100_000);
    for rb in 0..2 {
        let inp = env.input("env", 50_000_000, 3, rb);
        assert_eq!(inp.t2(), env.owner(), "rb {rb}");
        assert_eq!(native::env_owner(&env.o_s, &env.o_m, env.t_due), inp.t2(), "rb {rb}");
    }
}

#[test]
fn a_wrong_nullifier_root_or_dummy_index_breaks_its_clause() {
    let mut sc = payment();
    sc.p.nf[0][0] += Felt::ONE;
    assert_eq!(sc.check(), Err(Violation::Nullifier(0)));
    let mut sc = payment();
    sc.p.nf[1][3] += Felt::ONE;
    assert_eq!(sc.check(), Err(Violation::Nullifier(1)));
    let mut sc = payment();
    sc.p.root[2] += Felt::ONE;
    assert_eq!(sc.check(), Err(Violation::Membership(0)));
    let mut sc = payment();
    sc.w.inputs[1].idx = 1;
    assert_eq!(sc.finish().check(), Err(Violation::DummyIndex(1)));
}

/// Maturity: idx < b_exit (idx <= b_exit - 1) and idx < 2^DEPTH; deposit notes (kind 1) also idx < b_dep.
#[test]
fn maturity_holds_exactly_below_its_bounds() {
    let mut sc = payment(); // the real input at idx 17
    sc.p.b_exit = 18;
    assert_eq!(sc.check(), Ok(()), "idx 17, b_exit 18");
    sc.p.b_exit = 17;
    assert_eq!(sc.check(), Err(Violation::Maturity(0)), "idx 17, b_exit 17");

    // the tree bound, with b_exit far above: one leaf in an empty tree, every sibling the empty subtree of its level
    // (tree() of common keys its root at position 0, so it cannot place a leaf at 2^DEPTH)
    let top = 1u32 << native::DEPTH;
    for (idx, want) in [(top - 1, Ok(())), (top, Err(Violation::Maturity(0)))] {
        let mut sc = payment();
        sc.p.b_exit = top as u64 + 10;
        sc.w.inputs[0].idx = idx;
        sc.w.inputs[0].siblings = core::array::from_fn(|l| native::digest_felts(&ZEROS_V2[l]));
        sc.p = native::derive_public(&sc.w, &sc.p);
        assert_eq!(sc.check(), want, "idx {idx}");
    }

    let mut sc = merge(); // input 1 is a deposit note (kind 1) at idx 41
    sc.p.b_dep = 42;
    assert_eq!(sc.check(), Ok(()), "deposit idx 41, b_dep 42");
    sc.p.b_dep = 41;
    assert_eq!(sc.check(), Err(Violation::DepositMaturity(1)), "deposit idx 41, b_dep 41");
    // a Styx-key note (kind 0) is not held to b_dep
    let mut sc = payment();
    sc.p.b_dep = 0;
    assert_eq!(sc.check(), Ok(()), "kind 0, b_dep 0");
}

#[test]
fn an_input_value_holds_exactly_below_two_to_the_forty() {
    let big = 1u64 << 40;
    let sc = pay(big - 1, [(V_MIN, 0), (0, 0)], 0, big - 1 - V_MIN - FEE, V_MIN);
    assert_eq!(sc.check(), Ok(()), "v = 2^40 - 1");
    let sc = pay(big, [(V_MIN, 0), (0, 0)], 0, big - V_MIN - FEE, V_MIN);
    assert_eq!(sc.check(), Err(Violation::InputRange(0)), "v = 2^40");
}

#[test]
fn each_output_rule_refuses_at_its_edge() {
    let mut sc = payment();
    sc.w.outputs[1].okind = 3;
    assert_eq!(sc.finish().check(), Err(Violation::OutputFlags(1)));

    let mut sc = payment();
    sc.w.outputs[0].v = 1 << 40;
    assert_eq!(sc.finish().check(), Err(Violation::OutputRange(0)));

    // outputs 300,000,000 (payee) and 699,350,000 (change)
    let mut sc = payment();
    let top = sc.w.outputs[0].v.max(sc.w.outputs[1].v);
    let j = if sc.w.outputs[0].v == top { 0 } else { 1 };
    sc.p.c_note = top;
    assert_eq!(sc.check(), Ok(()), "c_note = largest output");
    sc.p.c_note = top - 1;
    assert_eq!(sc.check(), Err(Violation::Cap(j)), "c_note = largest output - 1");

    let mut sc = payment();
    let low = sc.w.outputs[0].v.min(sc.w.outputs[1].v);
    let j = if sc.w.outputs[0].v == low { 0 } else { 1 };
    sc.p.v_min = low;
    assert_eq!(sc.check(), Ok(()), "v_min = smallest output");
    sc.p.v_min = low + 1;
    assert_eq!(sc.check(), Err(Violation::OutputMinimum(j)), "v_min = smallest output + 1");

    let mut sc = payment();
    sc.p.cm[1][0] += Felt::ONE;
    assert_eq!(sc.check(), Err(Violation::Commitment(1)));
}

/// delta < 2^40, delta < v_min (delta <= v_min - 1), then sum in = sum out + v_out + fee + delta.
#[test]
fn the_abandon_and_the_balance_hold_exactly() {
    let mut sc = exit_with_abandon(); // delta 1,234,567 under V_MIN 2,250,000
    let d = sc.w.delta;
    sc.p.v_min = d + 1;
    assert_eq!(sc.check(), Ok(()), "v_min = delta + 1");
    sc.p.v_min = d;
    assert_eq!(sc.check(), Err(Violation::Abandon), "v_min = delta");

    let mut sc = payment();
    sc.w.delta = 1 << 40;
    assert_eq!(sc.check(), Err(Violation::DeltaRange));

    let mut sc = payment();
    sc.p.fee += 1;
    assert_eq!(sc.check(), Err(Violation::Balance), "fee + 1");
    let mut sc = payment();
    sc.p.v_out += 1;
    assert_eq!(sc.check(), Err(Violation::Balance), "v_out + 1");
    let mut sc = payment();
    sc.w.delta = 1;
    assert_eq!(sc.check(), Err(Violation::Balance), "delta 1");
}
