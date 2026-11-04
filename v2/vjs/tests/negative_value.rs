//! SPEC-DELTA-V2-VALUE 12.1, the value families: range and cap, the output
//! minimum of founder decision D-V5 (with the nullifier-tree constants,
//! V_min = 2,250,000, and the bucket constants, V_min = 3,100,000), the
//! abandon term, and the balance. Each refusal is by `prove`, and the checker
//! names the constraint; each boundary's accepted side proves and verifies.
#![cfg(feature = "prover")]
mod common;

use common::faults::*;
use common::*;
use p01_compact_v2::{Felt, MODULUS};
use p01_vjs::constraints::{Form, C_BIT0, C_BIT1};
use p01_vjs::layout::sub;
use p01_vjs::template::Quantity;
use p01_vjs::trace::Failure;

const P_MINUS_1: u64 = MODULUS - 1;

fn range(q: Quantity) -> impl Fn(&Failure) -> bool {
    move |f| is_form(f, |x| x == Form::Range(q))
}

/// A payment of `v` (output 1, okind') with the change in output 2.
fn pay_one(v: u64, okind: u64, v_min: u64) -> Scenario {
    let v_in = 900_000_000;
    pay(v_in, [(v, okind), (v_in - v - FEE, 0)], 0, 0, v_min)
}

// ---- range and cap ----------------------------------------------------------------------------

#[test]
fn a_value_of_2_pow_40_is_refused() {
    let big = 1u64 << 40;
    // An output of 2^40 (with an input to pay for it): its range and its cap.
    let sc = pay(big + FEE, [(big, 0), (0, 0)], 0, 0, V_MIN);
    let fails = refused(&honest(&sc), "output 2^40", range(Quantity::OutputValue));
    assert!(fails.iter().any(range(Quantity::Cap)));
    // An input of 2^40 (a leaf of that value in the tree).
    let sc = pay(big, [(C_NOTE, 0), (big - C_NOTE - FEE, 0)], 0, 0, V_MIN);
    refused(&honest(&sc), "input 2^40", range(Quantity::InputValue));
}

#[test]
fn c_note_minus_v_negative_is_refused() {
    let sc = pay(C_NOTE + 1 + FEE, [(C_NOTE + 1, 0), (0, 0)], 0, 0, V_MIN);
    refused(&honest(&sc), "v' = C_note + 1", range(Quantity::Cap));
    let sc = pay(C_NOTE + FEE, [(C_NOTE, 0), (0, 0)], 0, 0, V_MIN);
    accepted(&honest(&sc), "v' = C_note");
}

#[test]
fn a_range_bit_of_2_is_refused() {
    let sc = payment();
    // Digit 19 of the input value's check written with a bit outside {0, 1}:
    // d = b0 + 2 b1 unchanged, so only the bit constraint can refuse it.
    let slot = sl(0, sub::T1A);
    let b = with_digits(&sc, slot, |d| {
        let (b0, b1) = d[19];
        let v = b0 + Felt::from_u64_reduced(2) * b1;
        d[19] = (v - Felt::from_u64_reduced(2), Felt::ONE); // b1 = 1, b0 = d - 2
    });
    refused(&b, "a range bit of 2", |f| is_transition(f, C_BIT0) || is_transition(f, C_BIT1));
    let b = with_digits(&sc, slot, |d| {
        let (b0, b1) = d[3];
        let v = b0 + Felt::from_u64_reduced(2) * b1;
        d[3] = (v + Felt::from_u64_reduced(4), -Felt::from_u64_reduced(2)); // b1 = -2
    });
    refused(&b, "a range bit of p - 2", |f| is_transition(f, C_BIT1));
}

// ---- output minimum (D-V5) ------------------------------------------------------------------------

#[test]
fn with_the_tree_constants_2249999_is_refused_and_2250000_accepted() {
    assert_eq!(V_MIN, 2_250_000);
    refused(&honest(&pay_one(2_249_999, 0, V_MIN)), "2,249,999", range(Quantity::OutputMinimum));
    accepted(&honest(&pay_one(2_250_000, 0, V_MIN)), "2,250,000");
}

#[test]
fn the_minimum_of_revision_4_as_reviewed_660000_is_refused() {
    refused(&honest(&pay_one(660_000, 0, V_MIN)), "660,000", range(Quantity::OutputMinimum));
}

#[test]
fn with_the_bucket_constants_3099999_is_refused_and_3100000_accepted() {
    assert_eq!(V_MIN_BUCKETS, 3_100_000);
    refused(&honest(&pay_one(3_099_999, 0, V_MIN_BUCKETS)), "3,099,999", range(Quantity::OutputMinimum));
    accepted(&honest(&pay_one(3_100_000, 0, V_MIN_BUCKETS)), "3,100,000");
}

#[test]
fn zero_with_z_1_is_accepted_and_the_other_flag_cases_refused() {
    // 0 with z' = 1: the zero-value output of a merge.
    let sc = merge();
    assert_eq!((sc.w.outputs[1].v, sc.w.outputs[1].zero_flag()), (0, 1));
    accepted(&honest(&sc), "0 with z' = 1");
    // A non-zero output with z' = 1.
    let sc = pay_one(5_000_000, 0, V_MIN);
    let b = with_carry(&sc, so(0, sub::OXA), |c| c.kind = Felt::ONE);
    refused(&b, "z' = 1 on 5,000,000", |f| is_form(f, |x| x == Form::ZeroFlagOnZero));
    // 0 with z' = 0.
    let b = with_carry(&merge(), so(1, sub::OXA), |c| c.kind = Felt::ZERO);
    refused(&b, "0 with z' = 0", range(Quantity::OutputMinimum));
    // z' = 2 (on a zero output, so z' v' = 0 and the minimum both hold).
    let b = with_carry(&merge(), so(1, sub::OXA), |c| c.kind = Felt::from_u64_reduced(2));
    refused(&b, "z' = 2", |f| is_form(f, |x| x == Form::KindBool));
}

#[test]
fn an_output_of_1_lamport_is_refused() {
    refused(&honest(&pay_one(1, 0, V_MIN)), "1 lamport", range(Quantity::OutputMinimum));
}

#[test]
fn an_okind_1_output_of_v_min_minus_1_is_refused_and_of_v_min_accepted() {
    refused(&honest(&pay_one(V_MIN - 1, 1, V_MIN)), "okind' 1, V_min - 1", range(Quantity::OutputMinimum));
    accepted(&honest(&pay_one(V_MIN, 1, V_MIN)), "okind' 1, V_min");
}

// ---- abandon term ------------------------------------------------------------------------------------

fn abandon(delta: u64) -> Scenario {
    let v_in = 900_000_000;
    pay(v_in, [(300_000_000, 0), (v_in - 300_000_000 - FEE - delta, 0)], delta, 0, V_MIN)
}

#[test]
fn delta_v_min_is_refused_and_v_min_minus_1_accepted() {
    refused(&honest(&abandon(V_MIN)), "delta = V_min", range(Quantity::Abandon));
    accepted(&honest(&abandon(V_MIN - 1)), "delta = V_min - 1");
    accepted(&honest(&exit_with_abandon()), "exit with an abandon");
}

#[test]
fn a_delta_chosen_to_wrap_is_refused_by_its_range() {
    // delta = p - 1 (minus one lamport) and one more lamport in the change:
    // the balance holds in F_p, and delta's own range refuses it.
    let v_in = 900_000_000;
    let sc = pay(v_in, [(300_000_000, 0), (v_in - 300_000_000 - FEE + 1, 0)], P_MINUS_1, 0, V_MIN);
    refused(&honest(&sc), "delta = p - 1", range(Quantity::Delta));
}

#[test]
fn delta_taken_out_of_a_note_while_the_outputs_stay_unchanged_is_refused_by_the_balance() {
    let v_in = 900_000_000;
    let sc = pay(v_in, [(300_000_000, 0), (v_in - 300_000_000 - FEE, 0)], 5, 0, V_MIN);
    refused(&honest(&sc), "delta 5, outputs unchanged", |f| is_form(f, |x| x == Form::BalFinal));
}

// ---- balance -------------------------------------------------------------------------------------------

#[test]
fn a_balance_off_by_one_lamport_in_each_direction_is_refused() {
    let v_in = 900_000_000;
    for (tag, change) in [("one more out", v_in - 300_000_000 - FEE + 1), ("one less out", v_in - 300_000_000 - FEE - 1)] {
        let sc = pay(v_in, [(300_000_000, 0), (change, 0)], 0, 0, V_MIN);
        refused(&honest(&sc), tag, |f| is_form(f, |x| x == Form::BalFinal));
    }
}

#[test]
fn a_balance_that_holds_only_modulo_p_is_refused_by_the_ranges() {
    // Output 1 is minus one lamport, output 2 one lamport more than the input pays.
    let v_in = 900_000_000;
    let sc = pay(v_in, [(P_MINUS_1, 0), (v_in - FEE + 1, 0)], 0, 0, V_MIN);
    let fails = refused(&honest(&sc), "wrap", range(Quantity::OutputValue));
    assert!(fails.iter().any(range(Quantity::OutputMinimum)));
    assert!(!fails.iter().any(|f| is_form(f, |x| x == Form::BalFinal)), "the balance itself holds in F_p");
}

#[test]
fn a_balance_that_holds_only_with_delta_at_or_above_v_min_is_refused() {
    let v_in = 900_000_000;
    let sc = pay(v_in, [(300_000_000, 0), (v_in - 300_000_000 - FEE - V_MIN, 0)], V_MIN, 0, V_MIN);
    let fails = refused(&honest(&sc), "delta = V_min in the balance", range(Quantity::Abandon));
    assert!(!fails.iter().any(|f| is_form(f, |x| x == Form::BalFinal)));
}

#[test]
fn an_exit_balances_with_v_out() {
    let sc = exit_with_abandon();
    assert!(sc.p.v_out > 0);
    accepted(&honest(&sc), "exit");
    let mut sc = sc;
    sc.p.v_out += 1;
    let mut b = honest(&sc);
    b.public.v_out = sc.p.v_out;
    refused(&b, "v_out one more", |f| is_form(f, |x| x == Form::BalFinal));
}
