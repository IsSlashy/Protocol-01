//! SPEC-DELTA-V2-VALUE 12.1, family "Claim and refund" (the address-bound
//! branch, okind 1, which ships in WP5 behind the program switch of D-V13).
#![cfg(feature = "prover")]
mod common;

use common::faults::*;
use common::*;
use p01_compact_v2::Felt;
use p01_vjs::constraints::Form;
use p01_vjs::template::Quantity;

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

#[test]
fn a_claim_and_a_refund_are_accepted() {
    accepted(&honest(&claim()), "claim");
    accepted(&honest(&refund()), "refund");
}

#[test]
fn a_claim_with_pk_not_equal_to_pk_is_refused() {
    let mut sc = claim();
    sc.p.pk[1] += Felt::ONE;
    refused(&honest(&sc), "pk != PK", |x| is_form(x, |y| y == Form::LoadClaimOrTakeBack(1)));
    let mut sc = claim();
    sc.p.pk[4] += Felt::ONE;
    refused(&honest(&sc), "pk_4 != PK_4", |x| is_form(x, |y| y == Form::LoadClaim4));
}

#[test]
fn a_claim_with_t_hi_at_or_after_t_exp_is_refused() {
    let mut sc = claim();
    sc.w.inputs[0].t_exp = f(T_HI + 1);
    accepted(&honest(&sc.finish()), "t_exp = t_hi + 1");
    sc.w.inputs[0].t_exp = f(T_HI);
    refused(&honest(&sc.finish()), "t_exp = t_hi", |x| is_form(x, |y| y == Form::Range(Quantity::Time)));
}

#[test]
fn a_refund_with_t_lo_before_t_exp_is_refused() {
    let mut sc = refund();
    sc.w.inputs[0].t_exp = f(T_LO);
    accepted(&honest(&sc.finish()), "t_exp = t_lo");
    sc.w.inputs[0].t_exp = f(T_LO + 1);
    refused(&honest(&sc.finish()), "t_exp = t_lo + 1", |x| is_form(x, |y| y == Form::Range(Quantity::Time)));
}

#[test]
fn a_refund_with_o_ref_from_another_nk_is_refused() {
    let mut sc = refund();
    let (_, other) = key("mallory");
    let inp = sc.w.inputs[0];
    sc.w.inputs[0].o_ref = p01_vjs::native::owner(&other, inp.d, &inp.beta);
    let sc = sc.finish();
    refused(&honest(&sc), "o_ref of another nk", |x| {
        is_form(x, |y| matches!(y, Form::LoadRefundOrDraw(_) | Form::LoadRefundOrDraw3))
    });
}

#[test]
fn rb_1_with_okind_0_is_refused() {
    let mut sc = payment();
    sc.w.inputs[0].rb = 1;
    let sc = sc.finish();
    refused(&honest(&sc), "rb 1, okind 0", |x| is_form(x, |y| y == Form::RbWithOkind));
}

#[test]
fn kind_1_with_okind_1_is_refused() {
    let mut sc = claim();
    sc.w.inputs[0].kind = 1;
    sc.w.inputs[0].s = [Felt::ZERO; 8];
    let sc = sc.finish();
    refused(&honest(&sc), "kind 1, okind 1", |x| is_form(x, |y| y == Form::KindWithOkind));
}

#[test]
fn a_claim_bound_to_another_asset_is_refused_through_its_leaf() {
    // a enters every leaf (C12): a claim note of asset 1 spent as asset 2.
    let sc = claim();
    let mut sc2 = sc;
    sc2.p.a = 2;
    let mut b = honest(&sc2);
    b.public.root = sc.p.root;
    refused(&b, "another asset", |x| is_form(x, |y| matches!(y, Form::Membership(_))));
}
