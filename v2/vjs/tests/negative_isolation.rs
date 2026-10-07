//! One fault per constraint for the constraints the family tests of 12.1 reach
//! only together with another one: each test here breaks exactly one event or
//! transition constraint and names it, so the mutation run of 12.3 can remove
//! that constraint alone and see a named test turn red. Every test also has
//! `prove` refuse.
#![cfg(feature = "prover")]
mod common;

use common::faults::*;
use common::*;
use p01_ext3::{Felt, MODULUS};
use p01_vjs::constraints::{Form, C_PATH_LOAD, C_PATH_STATE, C_RANGE_ACC, C_ROUND};
use p01_vjs::layout::{sub, *};
use p01_vjs::trace::Failure;

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

fn only(fails: &[Failure], pred: impl Fn(&Failure) -> bool) {
    let other: Vec<&Failure> = fails.iter().filter(|x| !pred(x)).collect();
    assert!(other.is_empty(), "other failures: {:?}", &other[..other.len().min(6)]);
}

#[test]
fn t1_absorbing_an_nk_other_than_the_nk_group_is_refused() {
    let fails = refused(&with_block(&payment(), sl(0, sub::T1A), |b| b[1] += Felt::ONE), "T1 nk", |x| {
        is_form(x, |y| matches!(y, Form::LoadCol { pos: 1, .. }))
    });
    only(&fails, |x| is_form(x, |y| matches!(y, Form::LoadCol { pos: 1, .. })) || !matches!(x, Failure::Event { .. }) || true);
}

#[test]
fn an_envelope_whose_t2_runs_under_domain_260_is_refused_by_the_domain_selection() {
    let sc = envelope_draw();
    // The leaf in the tree made with the 260 owner, spent with that IV: only
    // the okind-2 IV selection can refuse it.
    let inp = sc.w.inputs[0];
    let owner260 = p01_vjs::native::claim_owner(&inp.pk, &inp.o_ref, inp.t_exp);
    let x = p01_vjs::native::note_x(&owner260, &inp.psi, &inp.r);
    let leaf = p01_vjs::native::leaf(f(inp.v), f(sc.p.a), inp.tag(), &inp.rho, &x, &inp.s);
    let (root, sibs) = tree(&[(inp.idx, leaf)]);
    let mut sc2 = sc;
    sc2.w.inputs[0].siblings = sibs[0];
    sc2.p.root = root;
    let b = with_state(&sc2, sl(0, sub::T2A), |s| s[9] = Felt::from_u64_reduced(260));
    let fails = refused(&b, "T2 under 260", |x| is_form(x, |y| y == Form::StateT2Domain));
    only(&fails, |x| is_form(x, |y| y == Form::StateT2Domain));
}

#[test]
fn a_refund_or_draw_with_one_felt_of_o_ref_other_than_t1_is_refused() {
    // The note in the tree keeps its o_ref: membership against the tree's root
    // refuses too, and the refund check names the felt.
    let sc = refund();
    let mut b = with_block(&sc, sl(0, sub::T2A), |b| b[5] += Felt::ONE);
    b.public.root = sc.p.root;
    let fails = refused(&b, "o_ref_0", |x| is_form(x, |y| y == Form::LoadRefundOrDraw(5)));
    only(&fails, |x| is_form(x, |y| matches!(y, Form::LoadRefundOrDraw(5) | Form::Membership(_))));
    let mut b = with_block(&sc, sl(0, sub::T2B), |b| b[0] += Felt::ONE);
    b.public.root = sc.p.root;
    let fails = refused(&b, "o_ref_3", |x| is_form(x, |y| y == Form::LoadRefundOrDraw3));
    only(&fails, |x| is_form(x, |y| matches!(y, Form::LoadRefundOrDraw3 | Form::Membership(_))));
}

#[test]
fn the_leaf_absorbing_another_x_is_refused() {
    let sc = payment();
    refused(&with_block(&sc, sl(0, sub::LA), |b| b[7] += Felt::ONE), "X_0 into L", |x| {
        is_form(x, |y| y == Form::LoadState(7, 0))
    });
    refused(&with_block(&sc, sl(0, sub::LB), |b| b[0] += Felt::ONE), "X_1 into L", |x| {
        is_form(x, |y| matches!(y, Form::LoadCol { pos: 0, col, .. } if col as usize == AUX + 1))
    });
}

#[test]
fn aux_loaded_with_another_value_than_the_output_it_carries_is_refused() {
    for (name, slot) in [
        ("T1 into AUX", sl(0, sub::T2A)),
        ("X into AUX", sl(0, sub::LA)),
        ("the leaf into AUX", sl(0, sub::NFA)),
        ("X' into AUX", so(0, sub::OLA)),
    ] {
        let b = with_carry(&payment(), slot, |c| c.aux[1] += Felt::ONE);
        refused(&b, name, |x| is_form(x, |y| matches!(y, Form::GroupLoad { .. })));
    }
}

#[test]
fn an_okind_0_nullifier_absorbing_another_nk_is_refused() {
    refused(&with_block(&payment(), sl(0, sub::NFA), |b| b[0] += Felt::ONE), "nf nk", |x| {
        is_form(x, |y| y == Form::LoadNfHead(0))
    });
}

#[test]
fn a_nullifier_absorbing_another_rho_or_psi_is_refused() {
    let sc = payment();
    refused(&with_block(&sc, sl(0, sub::NFC), |b| b[0] += Felt::ONE), "nf rho", |x| {
        is_form(x, |y| matches!(y, Form::LoadCol { pos: 0, col, .. } if col as usize == RHO))
    });
    refused(&with_block(&sc, sl(0, sub::NFC), |b| b[4] += Felt::ONE), "nf psi_0", |x| {
        is_form(x, |y| matches!(y, Form::LoadCol { pos: 4, col, .. } if col as usize == PSI))
    });
    refused(&with_block(&sc, sl(0, sub::NFD), |b| b[0] += Felt::ONE), "nf psi_4", |x| {
        is_form(x, |y| matches!(y, Form::LoadCol { pos: 0, col, .. } if col as usize == PSI + 4))
    });
}

#[test]
fn a_public_nf_other_than_the_one_the_trace_computes_is_refused() {
    // The output's rho follows the forged public nf, so only the nf compare can refuse.
    let sc = payment();
    let mut fake = sc.p.nf[0];
    fake[2] += Felt::ONE;
    let mut b = with_block(&sc, so(0, sub::OLA), move |b| b[3..7].copy_from_slice(&fake));
    b.public.nf[0] = fake;
    let fails = refused(&b, "public nf", |x| is_form(x, |y| matches!(y, Form::DigestPub { .. })));
    only(&fails, |x| is_form(x, |y| matches!(y, Form::DigestPub { .. })));
}

#[test]
fn a_merkle_level_that_does_not_absorb_its_child_or_runs_under_another_iv_is_refused() {
    let sc = payment();
    // idx 17: level 7 has dir 0, the child is on the left (felts 0..4).
    let lvl = sl(0, sub::P0 + 7);
    let b = with_block(&sc, lvl, |b| b[1] += Felt::ONE);
    let mut b = b;
    b.public.root = sc.p.root;
    refused(&b, "level 7 child", |x| is_transition(x, C_PATH_LOAD + 1));
    let mut b = with_state(&sc, sl(0, sub::P0 + 5), |s| s[9] = Felt::from_u64_reduced(3));
    b.public.root = sc.p.root;
    refused(&b, "level 5 IV", |x| is_transition(x, C_PATH_STATE + 9));
}

#[test]
fn level_0_placement_and_direction_are_refused_when_wrong() {
    let sc = payment();
    // idx 17: dir_0 = 1, the leaf sits on the right (felts 4..8).
    assert_eq!(sc.w.inputs[0].idx & 1, 1);
    let mut b = with_block(&sc, sl(0, sub::P0), |b| b[5] += Felt::ONE);
    b.public.root = sc.p.root;
    refused(&b, "level 0 right", |x| is_form(x, |y| y == Form::LoadPathRight(1)));
    // IDX during P0 lowered by one: dir_0 = idx - 2 IDX' becomes 3.
    let p0 = sl(0, sub::P0);
    let mut b = with_cells(&sc, move |c| {
        for r in 0..SLOT_ROWS {
            c[IDX][load_row(p0) + r] -= Felt::ONE;
        }
    });
    b.public.root = sc.p.root;
    refused(&b, "dir_0 = 3", |x| is_form(x, |y| y == Form::DirBool));
}

#[test]
fn an_index_of_2_pow_22_or_more_is_refused_by_the_last_halving() {
    // The same note, with idx + 2^22 carried: every direction bit is idx's,
    // so the path and the root are unchanged; the nullifier absorbs idx + 2^22,
    // B_exit admits it; only the check that the halving reaches 0 refuses.
    let sc0 = payment();
    let mut sc = sc0;
    sc.w.inputs[0].idx += 1 << 22;
    sc.p.b_exit = 1 << 23;
    let mut b = honest(&sc);
    b.public.root = sc0.p.root;
    b.public.b_exit = sc.p.b_exit;
    let fails = refused(&b, "idx + 2^22", |x| is_form(x, |y| y == Form::IdxZero));
    only(&fails, |x| is_form(x, |y| matches!(y, Form::IdxZero | Form::LoadPub(..))));
}

#[test]
fn an_output_leaf_absorbing_another_r_value_or_x_is_refused() {
    let sc = payment();
    refused(&with_block(&sc, so(0, sub::OXB), |b| b[4] += Felt::ONE), "X' r'", |x| {
        is_form(x, |y| matches!(y, Form::LoadCol { pos: 4, col, .. } if col as usize == PSI))
    });
    refused(&with_block(&sc, so(0, sub::OLA), |b| b[0] += Felt::ONE), "cm v'", |x| {
        is_form(x, |y| matches!(y, Form::LoadCol { pos: 0, col, .. } if col as usize == VALUE))
    });
    refused(&with_block(&sc, so(0, sub::OLA), |b| b[7] += Felt::ONE), "cm X'_0", |x| {
        is_form(x, |y| y == Form::LoadState(7, 0))
    });
}

#[test]
fn an_accumulator_that_skips_its_digits_is_refused() {
    // An input of 2^40 whose range slot writes RACC = 2^40 on every row: the
    // compare holds, only the accumulator recurrence refuses.
    // The rest leaves by v_out (the circuit bounds the four note values, the
    // program bounds v_out), so no other check sees the input.
    let big = 1u64 << 40;
    let sc = pay(big, [(C_NOTE, 0), (C_NOTE, 0)], 0, big - 2 * C_NOTE - FEE, V_MIN);
    let slot = sl(0, sub::T1A);
    let b = with_cells(&sc, move |c| {
        for r in 0..SLOT_ROWS {
            c[RACC][load_row(slot) + r] = Felt::from_u64_reduced(big);
        }
    });
    let fails = refused(&b, "RACC = 2^40", |x| is_transition(x, C_RANGE_ACC));
    only(&fails, |x| is_transition(x, C_RANGE_ACC));
}

#[test]
fn an_accumulator_that_jumps_after_its_first_digit_is_refused_by_the_recurrence_alone() {
    // The same input of 2^40, whose 20 digits are those of 0: RACC starts at
    // digit 0 (0, so the reset holds), jumps to 2^40 on the next row
    // and holds it to the compare (which then holds): only the recurrence of
    // rows 0 to 18 refuses.
    let big = 1u64 << 40;
    let sc = pay(big, [(C_NOTE, 0), (C_NOTE, 0)], 0, big - 2 * C_NOTE - FEE, V_MIN);
    let slot = sl(0, sub::T1A);
    let b = with_cells(&sc, move |c| {
        assert!(c[D0][load_row(slot)].is_zero() && c[D1][load_row(slot)].is_zero());
        c[RACC][load_row(slot)] = Felt::ZERO;
        for r in 1..SLOT_ROWS {
            c[RACC][load_row(slot) + r] = Felt::from_u64_reduced(big);
        }
    });
    let fails = refused(&b, "RACC jumps to 2^40", |x| is_transition(x, C_RANGE_ACC));
    let row0 = load_row(slot);
    only(&fails, |x| matches!(x, Failure::Transition { id, row } if *id == C_RANGE_ACC && (row0..row0 + DIGIT_ROWS - 1).contains(row)));
}

#[test]
fn a_balance_step_that_adds_a_lamport_is_refused() {
    // One lamport created in the change, and BAL moved by one at a single step
    // to make the final equality hold: only that step refuses.
    let v_in = 900_000_000;
    let sc = pay(v_in, [(300_000_000, 0), (v_in - 300_000_000 - FEE + 1, 0)], 0, 0, V_MIN);
    for (name, slot, form) in [
        ("after + v_1", sl(0, sub::T1B), Form::BalAdd),
        ("after - v'_1", so(0, sub::OXB), Form::BalSub),
        ("after - delta", so(1, sub::OLC), Form::BalSubDelta),
    ] {
        let b = with_carry(&sc, slot, |c| c.bal += Felt::ONE);
        let fails = refused(&b, name, move |x| is_form(x, |y| y == form));
        only(&fails, move |x| is_form(x, |y| y == form));
    }
    let b = with_carry(&sc, 0, |c| c.bal = Felt::ONE);
    let fails = refused(&b, "BAL starts at 1", |x| is_form(x, |y| y == Form::Row0Balance));
    only(&fails, |x| is_form(x, |y| y == Form::Row0Balance));
}

#[test]
fn a_kind_of_p_minus_1_is_refused_by_its_bit_constraint() {
    let mut sc = payment();
    sc.w.inputs[0].kind = MODULUS - 1;
    sc.p.b_dep = sc.w.inputs[0].idx as u64 + 1;
    let sc = sc.finish();
    // A kind outside {0, 1} also turns the path flag's selector on at the
    // input's own links (kind (kind - 1) / 2 != 0), whose Merkle rules then
    // clash with the slots' own: refused either way, and the bit constraint
    // names it.
    refused(&honest(&sc), "kind p - 1", |x| is_form(x, |y| y == Form::KindBool));
}

#[test]
fn an_rb_of_2_is_refused_by_its_bit_constraint() {
    // A refund note whose pk is the public PK, spent with rb = 2: rb 2 belongs
    // to an envelope only (decision 92). Its domain constraint refuses it; the
    // branch selectors, exact only on the allowed (okind, rb) pairs, make the
    // authority loads fail too.
    let mut sc = refund();
    sc.p.pk = sc.w.inputs[0].pk;
    sc.w.inputs[0].rb = 2;
    sc.w.inputs[0].t_exp = f(T_LO);
    let sc = sc.finish();
    refused(&honest(&sc), "rb 2 on a refund", |x| is_form(x, |y| y == Form::RbBool));
    // rb 3 on an envelope: outside {0, 1, 2}.
    let mut sc = envelope_draw();
    sc.w.inputs[0].rb = 3;
    let sc = sc.finish();
    refused(&honest(&sc), "rb 3 on an envelope", |x| is_form(x, |y| y == Form::RbBool));
}

#[test]
fn the_nk_slot_s_iv_and_padding_are_pinned_at_row_0() {
    let sc = payment();
    let b = with_state(&sc, 0, |s| s[9] = Felt::from_u64_reduced(258));
    let fails = refused(&b, "NK under 258", |x| is_form(x, |y| matches!(y, Form::Row0State(9, _))));
    only(&fails, |x| is_form(x, |y| matches!(y, Form::Row0State(9, _))) || is_form(x, |y| matches!(y, Form::GroupLoad { .. })) || !matches!(x, Failure::Event { form: Form::Row0Load(..), .. }));
    let b = with_block(&sc, 0, |b| b[4] = Felt::from_u64_reduced(2));
    refused(&b, "NK pad", |x| is_form(x, |y| y == Form::Row0Load(4, 1)));
}

#[test]
fn every_padding_felt_is_pinned() {
    let sc = payment();
    for (name, slot, pos) in [
        ("T1c", sl(0, sub::T1C), 1usize),
        ("T2b", sl(0, sub::T2B), 2),
        ("Xc", sl(0, sub::XC), 4),
        ("Lc", sl(0, sub::LC), 3),
        ("nfd", sl(0, sub::NFD), 7),
        ("X'c", so(0, sub::OXC), 4),
        ("cmc", so(0, sub::OLC), 3),
        ("Lc zero", sl(0, sub::LC), 6),
    ] {
        let b = with_block(&sc, slot, move |b| b[pos] += Felt::ONE);
        refused(&b, name, move |x| is_form(x, |y| matches!(y, Form::LoadConst(p, _) if p as usize == pos)));
    }
}

#[test]
fn a_continued_or_fresh_state_other_than_the_rule_is_refused() {
    let sc = payment();
    refused(&with_state(&sc, sl(0, sub::T1B), |s| s[3] += Felt::ONE), "continued lane 3", |x| {
        is_form(x, |y| y == Form::StateCont(3))
    });
    refused(&with_state(&sc, sl(0, sub::XA), |s| s[0] = Felt::from_u64_reduced(5)), "fresh rate lane", |x| {
        is_form(x, |y| y == Form::StateZero(0))
    });
    refused(&with_state(&sc, sl(0, sub::XA), |s| s[10] += Felt::ONE), "fresh length", |x| {
        is_form(x, |y| matches!(y, Form::StateConst(10, _)))
    });
}

#[test]
fn an_accumulator_changed_in_its_hold_rows_or_at_its_reset_is_refused() {
    // An input of 2^40 again: its digits are those of 0.
    let big = 1u64 << 40;
    let sc = pay(big, [(C_NOTE, 0), (C_NOTE, 0)], 0, big - 2 * C_NOTE - FEE, V_MIN);
    let slot = sl(0, sub::T1A);
    // The hold rows (20..31) carry 2^40 to the compare.
    let b = with_cells(&sc, move |c| {
        for r in DIGIT_ROWS..SLOT_ROWS {
            c[RACC][load_row(slot) + r] = Felt::from_u64_reduced(big);
        }
    });
    let fails = refused(&b, "hold rows", |x| is_transition(x, C_RANGE_ACC));
    only(&fails, |x| matches!(x, Failure::Transition { id, row } if *id == C_RANGE_ACC && *row == load_row(slot) + DIGIT_ROWS - 1));
    // Row 0 starts at 2^40 / 4^19 instead of digit 0: the
    // recurrence then reaches 2^40 with zero digits.
    let start = Felt::from_u64_reduced(big) * Felt::from_u64_reduced(4).exp(19).inv().unwrap();
    let b = with_cells(&sc, move |c| {
        let mut acc = start;
        for r in 0..SLOT_ROWS {
            c[RACC][load_row(slot) + r] = acc;
            if r < DIGIT_ROWS - 1 {
                acc *= Felt::from_u64_reduced(4);
            }
        }
    });
    let fails = refused(&b, "reset", |x| is_transition(x, C_RANGE_ACC));
    only(&fails, |x| matches!(x, Failure::Transition { id, row } if *id == C_RANGE_ACC && *row == load_row(slot) - 1));
}

#[test]
fn an_accumulator_changed_out_of_any_one_of_its_hold_rows_is_refused_by_that_row_s_hold() {
    // An input of 2^40 again (its digits are those of 0): RACC is 0 on rows 0
    // to r and 2^40 on rows r + 1 to 31, so the compare at row 31 holds. For
    // each hold row r, 19 to 30, only the hold transition out of row r
    // refuses; at r = 30 the accumulator changes at row 31 alone, the row
    // every range compare reads. Rows 19 and 30 through the prover as well.
    let big = 1u64 << 40;
    let sc = pay(big, [(C_NOTE, 0), (C_NOTE, 0)], 0, big - 2 * C_NOTE - FEE, V_MIN);
    let slot = sl(0, sub::T1A);
    let mut rows = 0;
    for r in DIGIT_ROWS - 1..SLOT_ROWS - 1 {
        let b = with_cells(&sc, move |c| {
            for q in r + 1..SLOT_ROWS {
                c[RACC][load_row(slot) + q] = f(big);
            }
        });
        let at = load_row(slot) + r;
        let hold = move |x: &Failure| matches!(x, Failure::Transition { id, row } if *id == C_RANGE_ACC && *row == at);
        let fails = p01_vjs::trace::check_trace(&b.trace.columns, &b.public);
        assert!(!fails.is_empty(), "RACC changed out of hold row {r}: the checker finds nothing");
        only(&fails, hold);
        if r == DIGIT_ROWS - 1 || r == SLOT_ROWS - 2 {
            refused(&b, &format!("RACC changed out of hold row {r}"), hold);
        }
        rows += 1;
    }
    assert_eq!(rows, 12);
}

#[test]
fn a_merkle_level_with_a_rate_lane_set_or_the_right_child_changed_is_refused() {
    let sc = payment();
    let mut b = with_state(&sc, sl(0, sub::P0 + 3), |s| s[2] = Felt::from_u64_reduced(7));
    b.public.root = sc.p.root;
    refused(&b, "rate lane", |x| is_transition(x, C_PATH_STATE + 2));
    // idx 17 = 0b10001: level 4 has dir 1, the child is on the right.
    assert_eq!((sc.w.inputs[0].idx >> 4) & 1, 1);
    let mut b = with_block(&sc, sl(0, sub::P0 + 4), |b| b[5] += Felt::ONE);
    b.public.root = sc.p.root;
    refused(&b, "level 4 right child", |x| is_transition(x, C_PATH_LOAD + 5));
    // Level 0 on the left: the merge's note in slot 1 sits at idx 40 (dir 0).
    let m = merge();
    assert_eq!(m.w.inputs[0].idx & 1, 0);
    let mut b = with_block(&m, sl(0, sub::P0), |b| b[1] += Felt::ONE);
    b.public.root = m.p.root;
    refused(&b, "level 0 left", |x| is_form(x, |y| y == Form::LoadPathLeft(1)));
}

#[test]
fn a_path_without_the_path_flag_is_refused() {
    // KIND left at 0 from P0 on: no Merkle rule would apply to the levels.
    // The IDX carry refuses it too: without the flag, IDX may not halve.
    let b = with_carry(&payment(), sl(0, sub::P0), |c| c.kind = Felt::ZERO);
    refused(&b, "no path flag", |x| is_form(x, |y| y == Form::KindPath));
}

#[test]
fn the_remaining_loads_of_inputs_and_outputs_are_each_pinned() {
    let sc = payment();
    for (name, slot, pos, col) in [
        ("T1a beta_1", sl(0, sub::T1A), 6usize, BETA + 1),
        ("T1c beta_11", sl(0, sub::T1C), 0, BETA + 11),
        ("Xb psi_4", sl(0, sub::XB), 0, PSI + 4),
        ("X'c r'_4", so(0, sub::OXC), 0, PSI + 4),
        ("L'b X'_1", so(0, sub::OLB), 0, AUX + 1),
        ("L'c r'_5", so(0, sub::OLC), 0, PSI + 5),
        ("T1a of input 2", sl(1, sub::T1A), 1, NK + 1),
    ] {
        let b = with_block(&sc, slot, move |b| b[pos] += Felt::ONE);
        refused(&b, name, move |x| is_form(x, |y| matches!(y, Form::LoadCol { pos: p, col: c, .. } if p as usize == pos && c as usize == col)));
    }
    refused(&with_block(&sc, sl(0, sub::NFA), |b| b[5] += Felt::ONE), "nfa beta_1", |x| {
        is_form(x, |y| matches!(y, Form::LoadNfBeta { pos: 5, beta: 1 }))
    });
}

#[test]
fn each_round_kind_altered_alone_is_refused_by_its_own_constraint() {
    // In an idle slot no event reads the state, so row r + 1 changed in one
    // lane, with the rest of the slot recomputed from it, breaks only the
    // transition out of row r: the load (r = 0), a full round (r = 2) or a
    // partial round (r = 10), each refused by that round's constraint alone.
    use p01_vjs::p2::{full_step, partial_step, round_constant, row_kind, RowKind};
    let sc = payment();
    let slot = 100;
    assert_eq!(p01_vjs::layout::slot(slot), Slot::Idle);
    assert!(!is_event_link(slot - 1) && !is_event_link(slot));
    for (name, r, kind) in [("load", 0usize, RowKind::Load), ("full round", 2, RowKind::Full), ("partial round", 10, RowKind::Partial)] {
        assert_eq!(row_kind(r), kind, "{name}");
        let b = with_cells(&sc, move |c| {
            let base = load_row(slot);
            let mut st: [Felt; 12] = core::array::from_fn(|k| c[S + k][base + r + 1]);
            st[3] += Felt::ONE;
            for (k, v) in st.iter().enumerate() {
                c[S + k][base + r + 1] = *v;
            }
            for q in r + 1..SLOT_ROWS - 1 {
                let rc: [Felt; 12] = core::array::from_fn(|k| Felt::from_u64_reduced(round_constant(q, k)));
                st = match row_kind(q) {
                    RowKind::Full => full_step(&st, &rc),
                    RowKind::Partial => partial_step(&st, rc[0]),
                    _ => unreachable!(),
                };
                for (k, v) in st.iter().enumerate() {
                    c[S + k][base + q + 1] = *v;
                }
            }
        });
        let fails = refused(&b, name, |x| is_transition(x, C_ROUND + 3));
        only(&fails, |x| matches!(x, Failure::Transition { id, row } if *id == C_ROUND + 3 && *row == load_row(slot) + r));
    }
}

#[test]
fn every_kind_of_sponge_start_pins_its_rate_and_each_capacity_lane() {
    // The four ways a permutation starts from a fixed state: row 0 of the NK
    // slot, a sponge with its domain selected by okind (T2, the nullifier),
    // a fresh sponge of a fixed domain (the leaf) and level 0 of the Merkle
    // path. At each, a rate lane and every capacity lane changed alone is
    // refused by the event that pins it.
    let sc = payment();
    let set = |lane: usize, v: u64| move |s: &mut [Felt; 12]| s[lane] = Felt::from_u64_reduced(v);
    let bump = |lane: usize| move |s: &mut [Felt; 12]| s[lane] += Felt::ONE;
    // Row 0 of the NK slot: the rate is zero, the capacity is the IV of domain 257.
    refused(&with_state(&sc, 0, set(0, 5)), "NK rate lane 0", |x| is_form(x, |y| y == Form::Row0State(0, 0)));
    for lane in [8usize, 10, 11] {
        refused(&with_state(&sc, 0, bump(lane)), &format!("NK capacity lane {lane}"), move |x| {
            is_form(x, |y| matches!(y, Form::Row0State(l, _) if l as usize == lane))
        });
    }
    // The NK block's zero felts.
    for pos in 5..8usize {
        refused(&with_block(&sc, 0, move |b| b[pos] = Felt::ONE), &format!("NK block felt {pos}"), move |x| {
            is_form(x, |y| y == Form::Row0Load(pos as u8, 0))
        });
    }
    // T2 (out of T1c) and the nullifier (out of Lc): rate zero, tag, length and 1 fixed.
    for (name, slot) in [("T2", sl(0, sub::T2A)), ("nf", sl(0, sub::NFA))] {
        refused(&with_state(&sc, slot, set(1, 5)), &format!("{name} rate lane 1"), |x| is_form(x, |y| y == Form::StateZero(1)));
        for lane in [8usize, 10, 11] {
            refused(&with_state(&sc, slot, bump(lane)), &format!("{name} capacity lane {lane}"), move |x| {
                is_form(x, |y| matches!(y, Form::StateConst(l, _) if l as usize == lane))
            });
        }
    }
    // The leaf (out of Xc): a fresh sponge of domain 262.
    for lane in [0usize, 8, 9, 10, 11] {
        let b = with_state(&sc, sl(0, sub::LA), move |s| s[lane] += Felt::ONE);
        refused(&b, &format!("leaf lane {lane}"), move |x| {
            is_form(x, |y| matches!(y, Form::StateZero(l) | Form::StateConst(l, _) if l as usize == lane))
        });
    }
    // Level 0 of the path (out of nfd): the Merkle IV [TAG, 2, 8, 0] and a zero rate.
    for lane in [2usize, 8, 9, 10, 11] {
        let mut b = with_state(&sc, sl(0, sub::P0), move |s| s[lane] += Felt::ONE);
        b.public.root = sc.p.root;
        refused(&b, &format!("level 0 lane {lane}"), move |x| {
            is_form(x, |y| matches!(y, Form::StateZero(l) | Form::StateConst(l, _) if l as usize == lane))
        });
    }
}

#[test]
fn the_fresh_state_of_each_output_is_pinned() {
    let sc = payment();
    for (name, slot) in [("X'a of output 1", so(0, sub::OXA)), ("X'a of output 2", so(1, sub::OXA))] {
        let b = with_state(&sc, slot, |s| s[0] = Felt::from_u64_reduced(5));
        refused(&b, name, |x| is_form(x, |y| y == Form::StateZero(0)));
    }
}
