//! The founder's decision of 2026-09-28 on the speed of money: a fresh
//! deposit, and a note just received, spendable within 5 minutes, with no
//! leaf-count condition, the epoch length E and the checkpoint cadence set so
//! that this holds (for example E = 5 minutes, 750 slots at the nominal
//! 400 ms). In the VJS the epoch window and the maturity bounds are statement
//! values that the program pins (public inputs 24 to 27: B_dep, B_exit, t_lo
//! and t_hi, SPEC-DELTA-V2-VALUE 5.1 and 7.3 step 3); no epoch length,
//! window W, Delta or K is a constant of the circuit. These tests prove and
//! verify, with the 5-minute values (E = 750 slots, W = 2 E, K = 0), the
//! youngest note a VJS may spend (the last leaf of its checkpoint, B = idx + 1)
//! for a deposit note and for a note just received, and an envelope's draw
//! and take-back at their bounds; the boundaries are refused; and the same
//! kinds of VJS pass under the frozen hourly values (E = 9,000 slots, K = 64),
//! from the same code.
#![cfg(feature = "prover")]
mod common;

use common::faults::*;
use common::*;
use p01_vjs::constraints::Form;
use p01_vjs::native::Witness;
use p01_vjs::template::Quantity;

/// Five-minute epochs: E = 750 slots, W = 2 E, t_lo on the 750-slot grid.
const E5: u64 = 750;
const T5_LO: u64 = 533_334 * E5;
const T5_HI: u64 = T5_LO + 2 * E5;

const PRICE: u64 = 50_000_000;

fn five_minutes(p: &mut p01_vjs::native::Public, count: u64) {
    p.t_lo = T5_LO;
    p.t_hi = T5_HI;
    // K = 0 and every Delta within the epoch: both bounds are the count of
    // the checkpoint the VJS names.
    p.b_dep = count;
    p.b_exit = count;
}

/// One input note (kind 0 or 1) at `idx`, paid out to a payee with change.
fn spend(tag: &str, kind: u64, idx: u32) -> Scenario {
    let (sk, _) = key(tag);
    let v_in = 400_000_000;
    let w = Witness {
        sk,
        inputs: [styx_input(&format!("{tag}-note"), v_in, kind, idx), dummy_input(&format!("{tag}-dummy"))],
        outputs: [output(&format!("{tag}-payee"), 100_000_000, 0), output(&format!("{tag}-change"), v_in - 100_000_000 - FEE, 0)],
        delta: 0,
    };
    Scenario { w, p: base_public() }
}

fn maturity_refusal(q: Quantity) -> impl Fn(&p01_vjs::trace::Failure) -> bool {
    move |x| is_form(x, |y| y == Form::Range(q))
}

#[test]
fn a_deposit_note_that_is_the_last_leaf_of_its_five_minute_checkpoint_is_spent() {
    // The deposit sits at position 41 and the checkpoint counts 42 leaves:
    // no leaf after it, no hour, B_dep = B_exit = 42.
    let mut sc = spend("fresh-deposit", 1, 41);
    five_minutes(&mut sc.p, 42);
    let sc = sc.finish();
    assert_eq!(sc.check(), Ok(()), "the witness is in the relation");
    accepted(&honest(&sc), "a deposit of the last leaf, E = 750, K = 0");
    // A deposit not yet in the checkpoint (position 42 of a count of 42).
    let mut late = spend("late-deposit", 1, 42);
    five_minutes(&mut late.p, 42);
    let late = late.finish();
    refused(&honest(&late), "a deposit past the checkpoint", maturity_refusal(Quantity::DepositMaturity));
}

#[test]
fn a_note_just_received_is_spent_from_the_next_five_minute_checkpoint() {
    // A payee's note at position 57, the last leaf of its checkpoint (count
    // 58): an internal payment (B_exit = count) and an exit (v_out > 0, the
    // program's B_exit with Delta_exit within the epoch and K = 0).
    let mut sc = spend("fresh-note", 0, 57);
    five_minutes(&mut sc.p, 58);
    let sc = sc.finish();
    accepted(&honest(&sc), "a note just received, internal");
    let mut exit = spend("fresh-exit", 0, 57);
    five_minutes(&mut exit.p, 58);
    exit.p.v_out = 100_000_000;
    exit.w.outputs[0] = output("fresh-exit-zero", 0, 0);
    let exit = exit.finish();
    assert_eq!(exit.check(), Ok(()), "the exit balances");
    accepted(&honest(&exit), "a note just received, exit");
    // Not yet in the checkpoint: refused by the bound every input meets.
    let mut late = spend("late-note", 0, 58);
    five_minutes(&mut late.p, 58);
    let late = late.finish();
    refused(&honest(&late), "a note past the checkpoint", maturity_refusal(Quantity::Maturity));
}

#[test]
fn an_envelope_is_drawn_and_taken_back_at_its_bounds_with_five_minute_epochs() {
    let tr = |env: &Envelope, rb: u64, tag: &str| {
        let sk = if rb == 1 { env.sk_d } else { env.sk_s };
        let w = Witness {
            sk,
            inputs: [env.input(&format!("{tag}-env"), PRICE, 12, rb), dummy_input(&format!("{tag}-dummy"))],
            outputs: [output(&format!("{tag}-out"), PRICE - FEE, 0), output(&format!("{tag}-zero"), 0, 0)],
            delta: 0,
        };
        let mut sc = Scenario { w, p: if rb == 1 { env.draw_public() } else { base_public() } };
        five_minutes(&mut sc.p, 1_000);
        sc.finish()
    };
    let time = |x: &p01_vjs::trace::Failure| is_form(x, |y| y == Form::Range(Quantity::Time));
    // The draw: from the epoch that starts at t_due.
    accepted(&honest(&tr(&envelope("draw5", T5_LO), 1, "draw5")), "draw, t_lo = t_due");
    refused(&honest(&tr(&envelope("early5", T5_LO + 1), 1, "early5")), "draw, t_lo = t_due - 1", time);
    // The take-back: in an epoch whose window closes before t_due.
    accepted(&honest(&tr(&envelope("tb5", T5_HI + 1), 0, "tb5")), "take-back, t_hi = t_due - 1");
    refused(&honest(&tr(&envelope("tblate5", T5_HI), 0, "tblate5")), "take-back, t_hi = t_due", time);
}

#[test]
fn the_frozen_hourly_values_pass_through_the_same_code() {
    // E = 9,000 slots, W = 2 E, and K = 64: a deposit note at position 41 of a
    // checkpoint of 200 leaves has B_dep = 200 - 64 = 136 and B_exit = 200.
    let mut sc = spend("hourly-deposit", 1, 41);
    sc.p.t_lo = T_LO;
    sc.p.t_hi = T_LO + 2 * EPOCH;
    sc.p.b_dep = 200 - 64;
    sc.p.b_exit = 200;
    let sc = sc.finish();
    accepted(&honest(&sc), "a deposit under the hourly values");
    let env = envelope("hourly-draw", T_LO);
    let w = Witness {
        sk: env.sk_d,
        inputs: [env.input("hourly-env", PRICE, 12, 1), dummy_input("hourly-dummy")],
        outputs: [output("hourly-out", PRICE - FEE, 0), output("hourly-zero", 0, 0)],
        delta: 0,
    };
    accepted(&honest(&Scenario { w, p: env.draw_public() }.finish()), "a draw under the hourly values");
}
