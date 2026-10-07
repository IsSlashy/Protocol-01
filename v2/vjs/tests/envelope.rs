//! SPEC-DELTA-SUBSCRIPTIONS 2.13, family "Monthly envelope" (okind 2, 4.7), and
//! the WP5 cases of the running task: an early draw, an overdraw, a double
//! draw, a draw after a pause or a stop (a take-back), the take-back rules.
//! The draw and the take-back are two branches of one envelope: T1 = o_M with
//! rb 1 from t_lo >= t_due, T1 = o_S with rb 0 while t_hi < t_due; both spend
//! the same nullifier (domain 264), so the nullifier tree lets one of them land.
#![cfg(feature = "prover")]
mod common;

use common::faults::*;
use common::*;
use p01_ext3::Felt;
use p01_vjs::constraints::Form;
use p01_vjs::layout::sub;
use p01_vjs::native::{self, Witness};
use p01_vjs::template::Quantity;

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

const PRICE: u64 = 50_000_000;
/// G of decision 92 (30 days of 400 ms slots), as the AIR holds it.
const GRACE: u64 = 6_480_000;

/// A draw of `env` (service key, rb 1) at the fixtures' epoch; the envelope
/// note's secrets come from `note`, the outputs' from `tag`.
fn draw_note(env: &Envelope, note: &str, tag: &str, out: u64) -> Scenario {
    let w = Witness {
        sk: env.sk_d,
        inputs: [env.input(note, PRICE, 12, 1), dummy_input(&format!("{tag}-dummy"))],
        outputs: [output(&format!("{tag}-svc"), out, 0), output(&format!("{tag}-zero"), 0, 0)],
        delta: 0,
    };
    Scenario { w, p: env.draw_public() }.finish()
}

fn draw_of(env: &Envelope, tag: &str, out: u64) -> Scenario {
    draw_note(env, tag, tag, out)
}

/// A take-back of `env` (subscriber key, rb 0).
fn take_back_note(env: &Envelope, note: &str, tag: &str) -> Scenario {
    let w = Witness {
        sk: env.sk_s,
        inputs: [env.input(note, PRICE, 12, 0), dummy_input(&format!("{tag}-dummy"))],
        outputs: [output(&format!("{tag}-back"), PRICE - FEE, 0), output(&format!("{tag}-zero"), 0, 0)],
        delta: 0,
    };
    Scenario { w, p: base_public() }.finish()
}

fn take_back_of(env: &Envelope, tag: &str) -> Scenario {
    take_back_note(env, tag, tag)
}

/// A take-back after the grace (subscriber key, rb 2): t_lo >= t_due + G.
fn grace_take_back(env: &Envelope, tag: &str) -> Scenario {
    let mut sc = take_back_note(env, tag, tag);
    sc.w.inputs[0].rb = 2;
    sc.finish()
}

fn time_refusal(x: &p01_vjs::trace::Failure) -> bool {
    is_form(x, |y| y == Form::Range(Quantity::Time))
}

#[test]
fn a_creation_a_draw_and_a_take_back_are_accepted() {
    accepted(&honest(&envelope_creation()), "creation (an okind' 2 output)");
    accepted(&honest(&envelope_draw()), "draw");
    accepted(&honest(&envelope_take_back()), "take-back");
}

#[test]
fn a_draw_for_t_lo_equal_t_due_minus_1_is_refused_and_t_due_accepted() {
    // The early draw: an epoch that starts before the period.
    let early = envelope("early", T_LO + 1);
    refused(&honest(&draw_of(&early, "early", PRICE - FEE)), "t_lo = t_due - 1", time_refusal);
    let on_time = envelope("ontime", T_LO);
    accepted(&honest(&draw_of(&on_time, "ontime", PRICE - FEE)), "t_lo = t_due");
}

#[test]
fn a_take_back_with_t_hi_equal_t_due_is_refused_and_t_due_minus_1_accepted() {
    let late = envelope("late", T_HI);
    refused(&honest(&take_back_of(&late, "late")), "t_hi = t_due", time_refusal);
    let in_time = envelope("intime", T_HI + 1);
    accepted(&honest(&take_back_of(&in_time, "intime")), "t_hi = t_due - 1");
}

#[test]
fn a_take_back_with_the_service_key_is_refused() {
    // T1 = o_M with rb 0: the service tries the subscriber's branch.
    let env = envelope("svc-tb", T_HI + 100);
    let mut sc = take_back_of(&env, "svc-tb");
    sc.w.sk = env.sk_d;
    sc.w.inputs[0].d = env.d_m;
    sc.w.inputs[0].beta = env.beta_m;
    let sc = sc.finish();
    refused(&honest(&sc), "take-back by the service", |x| is_form(x, |y| matches!(y, Form::LoadClaimOrTakeBack(_))));
}

#[test]
fn a_draw_needs_no_styx_key_only_the_merchant_key_as_pk() {
    // Decision 92: whoever holds the opening builds the draw (our relayer, with any key of its own); the statement
    // names the merchant's key as PK and the program checks its signature over the statement.
    let env = envelope("pk-draw", T_LO - 100);
    let mut sc = draw_of(&env, "pk-draw", PRICE - FEE);
    let (relayer_sk, _) = key("relayer-of-pk-draw");
    sc.w.sk = relayer_sk;
    let sc = sc.finish();
    accepted(&honest(&sc), "a draw proved by a third key, PK = the merchant's key");
}

#[test]
fn a_draw_whose_pk_is_not_the_envelopes_merchant_key_is_refused() {
    let env = envelope("other-pk", T_LO - 100);
    for k in [0usize, 3, 4] {
        let mut sc = draw_of(&env, "other-pk", PRICE - FEE);
        sc.p.pk[k] = sc.p.pk[k] + one();
        let sc = sc.finish();
        refused(&honest(&sc), "PK differs from the merchant key fixed in the envelope", |x| {
            is_form(x, |y| matches!(y, Form::LoadRefundOrDraw(_) | Form::LoadRefundOrDraw3 | Form::LoadClaim4))
        });
    }
    // the subscriber's own key cannot stand for the merchant's
    let mut sc = draw_of(&env, "other-pk", PRICE - FEE);
    sc.p.pk = [env.o_s[0], env.o_s[1], env.o_s[2], env.o_s[3], f(0)];
    let sc = sc.finish();
    refused(&honest(&sc), "PK = the subscriber's digest", |x| is_form(x, |y| matches!(y, Form::LoadRefundOrDraw(_) | Form::LoadRefundOrDraw3 | Form::LoadClaim4)));
}

#[test]
fn a_grace_take_back_lands_from_t_due_plus_g_and_not_one_slot_earlier() {
    let g = GRACE;
    let due = envelope("grace", T_LO - g);
    accepted(&honest(&grace_take_back(&due, "grace")), "t_lo = t_due + G");
    let early = envelope("grace-early", T_LO - g + 1);
    refused(&honest(&grace_take_back(&early, "grace-early")), "t_lo = t_due + G - 1", time_refusal);
}

#[test]
fn a_grace_take_back_by_another_key_is_refused() {
    let env = envelope("grace-key", T_LO - GRACE);
    let mut sc = grace_take_back(&env, "grace-key");
    sc.w.sk = env.sk_d;
    sc.w.inputs[0].d = env.d_m;
    sc.w.inputs[0].beta = env.beta_m;
    let sc = sc.finish();
    refused(&honest(&sc), "grace take-back by the drawer's key", |x| is_form(x, |y| matches!(y, Form::LoadClaimOrTakeBack(_))));
}

#[test]
fn rb_2_is_refused_outside_an_envelope() {
    let mut sc = payment();
    sc.w.inputs[0].rb = 2;
    let sc = sc.finish();
    refused(&honest(&sc), "rb 2, okind 0", |x| is_form(x, |y| matches!(y, Form::RbBool | Form::RbWithOkind)));
    let mut sc = claim();
    sc.w.inputs[0].rb = 2;
    let sc = sc.finish();
    refused(&honest(&sc), "rb 2, okind 1", |x| is_form(x, |y| y == Form::RbBool));
    let mut sc = envelope_draw();
    sc.w.inputs[0].rb = 3;
    let sc = sc.finish();
    refused(&honest(&sc), "rb 3, okind 2", |x| is_form(x, |y| y == Form::RbBool));
}

#[test]
fn an_envelope_under_domain_260_and_an_okind_1_note_through_the_envelope_branch_and_the_reverse_are_refused() {
    let env = envelope("iv260", T_LO - 100);
    // (a) The leaf in the tree holds an owner computed under the IV of 260;
    // spent as an envelope, T2 runs under 265: X, L and membership differ.
    let sc = draw_of(&env, "iv260", PRICE - FEE);
    let mut w = sc.w;
    let inp = w.inputs[0];
    let owner260 = native::claim_owner(&inp.pk, &inp.o_ref, inp.t_exp);
    let x260 = native::note_x(&owner260, &inp.psi, &inp.r);
    let leaf260 = native::leaf(f(inp.v), f(sc.p.a), inp.tag(), &inp.rho, &x260, &inp.s);
    let (root260, sibs) = tree(&[(inp.idx, leaf260)]);
    w.inputs[0].siblings = sibs[0];
    let mut p = sc.p;
    p.root = root260;
    let mut b = honest(&Scenario { w, p });
    b.public.root = root260;
    refused(&b, "an envelope under 260", |x| is_form(x, |y| matches!(y, Form::Membership(_))));
    // (b) An okind 1 note (tag 2) spent as okind 2: another tag, another T2 IV.
    let c = claim();
    let mut w = c.w;
    w.inputs[0].okind = 2;
    let mut sc = Scenario { w, p: c.p };
    sc.p.pk = c.p.pk;
    b = honest(&sc);
    b.public.root = c.p.root;
    refused(&b, "okind 1 through the envelope branch", |x| is_form(x, |y| matches!(y, Form::Membership(_))));
    // (c) The reverse: an envelope spent as okind 1.
    let d = envelope_draw();
    let mut w = d.w;
    w.inputs[0].okind = 1;
    let sc = Scenario { w, p: d.p };
    let mut b = honest(&sc);
    b.public.root = d.p.root;
    refused(&b, "an envelope through the claim branch", |x| is_form(x, |y| matches!(y, Form::Membership(_))));
}

#[test]
fn okind_3_is_refused() {
    let mut sc = envelope_draw();
    sc.w.inputs[0].okind = 3;
    let sc = sc.finish();
    refused(&honest(&sc), "okind 3", |x| is_form(x, |y| y == Form::OkindDomain));
    let mut sc = envelope_creation();
    sc.w.outputs[0].okind = 3;
    let sc = sc.finish();
    refused(&honest(&sc), "okind' 3", |x| is_form(x, |y| y == Form::OkindDomain));
}

#[test]
fn an_envelope_as_a_dummy_input_without_membership_is_refused() {
    let d = envelope_draw();
    let mut sc = d;
    sc.w.inputs[0].v = 0;
    sc.w.outputs[0].v = 0;
    sc.w.outputs[1].v = 0;
    sc.p.fee = 0;
    let mut b = honest(&sc);
    b.public.root = d.p.root;
    refused(&b, "a zero-value envelope without membership", |x| is_form(x, |y| matches!(y, Form::Membership(_))));
}

#[test]
fn an_envelope_nullifier_under_263_or_without_idx_g_or_the_era_is_refused() {
    let sc = envelope_draw();
    refused(&with_state(&sc, sl(0, sub::NFA), |s| s[9] = f(263)), "envelope nf under 263", |x| {
        is_form(x, |y| y == Form::StateNfDomain)
    });
    for (what, pos) in [("idx", 4usize), ("g", 5), ("era", 6)] {
        let b = with_block(&sc, sl(0, sub::NFD), move |b| b[pos] = Felt::ZERO);
        refused(&b, &format!("envelope nf without {what}"), |x| matches!(x, p01_vjs::trace::Failure::Event { .. }));
    }
}

#[test]
fn kind_1_with_okind_2_and_rb_1_with_okind_0_are_refused() {
    let mut sc = envelope_draw();
    sc.w.inputs[0].kind = 1;
    let sc = sc.finish();
    refused(&honest(&sc), "kind 1, okind 2", |x| is_form(x, |y| y == Form::KindWithOkind));
    let mut sc = payment();
    sc.w.inputs[0].rb = 1;
    let sc = sc.finish();
    refused(&honest(&sc), "rb 1, okind 0", |x| is_form(x, |y| y == Form::RbWithOkind));
}

#[test]
fn two_envelopes_of_one_key_by_one_branch_in_one_vjs_are_accepted() {
    // Both inputs by the take-back branch (the subscriber's key, one nk).
    let e1 = envelope("pair", T_HI + 1_000);
    let mut e2 = envelope("pair", T_HI + 2_000);
    e2.t_due = f(T_HI + 2_000);
    let w = Witness {
        sk: e1.sk_s,
        inputs: [e1.input("pair-1", PRICE, 30, 0), e2.input("pair-2", PRICE, 31, 0)],
        outputs: [output("pair-back", 2 * PRICE - FEE, 0), output("pair-zero", 0, 0)],
        delta: 0,
    };
    accepted(&honest(&Scenario { w, p: base_public() }.finish()), "two take-backs");
    // Both by the draw branch (one merchant key as PK).
    let d1 = envelope("dpair", T_LO - 10);
    let mut d2 = envelope("dpair", T_LO - 20);
    d2.t_due = f(T_LO - 20);
    let w = Witness {
        sk: d1.sk_d,
        inputs: [d1.input("dpair-1", PRICE, 32, 1), d2.input("dpair-2", PRICE, 33, 1)],
        outputs: [output("dpair-svc", 2 * PRICE - FEE, 0), output("dpair-zero", 0, 0)],
        delta: 0,
    };
    accepted(&honest(&Scenario { w, p: d1.draw_public() }.finish()), "a paired draw");
    // Two merchants' envelopes cannot share one draw: one PK.
    let other = envelope("dpair-other", T_LO - 20);
    let w = Witness {
        sk: d1.sk_d,
        inputs: [d1.input("dpair-1", PRICE, 32, 1), other.input("dpair-3", PRICE, 34, 1)],
        outputs: [output("dpair-svc", 2 * PRICE - FEE, 0), output("dpair-zero", 0, 0)],
        delta: 0,
    };
    refused(&honest(&Scenario { w, p: d1.draw_public() }.finish()), "two merchants in one draw", |x| {
        is_form(x, |y| matches!(y, Form::LoadRefundOrDraw(_) | Form::LoadRefundOrDraw3 | Form::LoadClaim4))
    });
}

#[test]
fn an_overdraw_is_refused_by_the_balance() {
    let env = envelope("over", T_LO - 50);
    refused(&honest(&draw_of(&env, "over", PRICE - FEE + 1)), "P - F + 1", |x| is_form(x, |y| y == Form::BalFinal));
    accepted(&honest(&draw_of(&env, "exact", PRICE - FEE)), "P - F");
}

#[test]
fn a_double_draw_and_a_draw_after_a_take_back_publish_one_nullifier() {
    // One envelope due at the epoch's start: drawn twice (two epochs, two
    // outputs), or taken back before its due slot. Each spend is a valid proof
    // on its own; all publish the same nullifier, which the nullifier tree
    // holds once (SPEC 6.7), so only one of them lands.
    let env = envelope("double", T_LO);
    let a = draw_note(&env, "double-note", "double-a", PRICE - FEE);
    let mut later = draw_note(&env, "double-note", "double-b", PRICE - FEE - 10_000_000);
    later.w.outputs[1].v = 10_000_000;
    later.p.t_lo = T_LO + 5 * EPOCH;
    later.p.t_hi = later.p.t_lo + 2 * EPOCH;
    let later = later.finish();
    accepted(&honest(&a), "draw 1");
    accepted(&honest(&later), "draw 2, five epochs later");
    assert_eq!(a.p.nf[0], later.p.nf[0], "the same nullifier");
    assert_ne!(a.p.cm, later.p.cm);
    // The take-back of the same envelope (its due slot one epoch later than
    // this statement's window) spends the same nullifier.
    let mut tb = take_back_note(&env, "double-note", "double-tb");
    tb.p.t_lo = T_LO - 3 * EPOCH;
    tb.p.t_hi = T_LO - EPOCH;
    let tb = tb.finish();
    accepted(&honest(&tb), "take-back before the due slot");
    assert_eq!(tb.p.nf[0], a.p.nf[0], "a draw after the take-back reuses its nullifier");
    // Decision 92: the grace take-back of the same envelope also spends that nullifier, so a period the merchant
    // drew can never be taken back, and a period taken back after the grace can no longer be drawn.
    let mut gr = take_back_note(&env, "double-note", "double-grace");
    gr.w.inputs[0].rb = 2;
    gr.p.t_lo = T_LO + GRACE;
    gr.p.t_hi = gr.p.t_lo + 2 * EPOCH;
    let gr = gr.finish();
    accepted(&honest(&gr), "grace take-back");
    assert_eq!(gr.p.nf[0], a.p.nf[0], "the grace take-back and the draw publish one nullifier");
}
