//! One lane at a time: every felt of every 4-felt compare (the public nf and
//! cm, the root, an output's rho, the owner digest, the claim and take-back
//! authority), every felt the nullifier absorbs for okind 0, 1 and 2, the most
//! significant range digit, the composition's channel rule (at most one
//! event per channel per event row, so two faults can never cancel under one
//! coefficient), and one coefficient per constraint (two transition faults
//! whose values sum to zero are refused only through distinct coefficients).
//!
//! Each fault keeps every other constraint true: where a note digest must
//! follow the fault, the note in the tree is made with the forged value, so
//! the root and the C12 pins still hold. The row-wise checker names the one
//! constraint that refuses the fault and `prove` refuses the trace; under a
//! mutant that leaves that lane or channel unbound, the forged trace proves.
#![cfg(feature = "prover")]
mod common;

use common::faults::*;
use common::*;
use p01_ext3::{Ext3, Felt};
use p01_vjs::constraints::{
    composition, eval_form, events, transition_values, Ctx, Form, Periodic, CHANNELS, C_BIT0, C_EVENT, C_ROUND, NUM_CONSTRAINTS,
    NUM_TRANSITION,
};
use p01_vjs::layout::{sub, *};
use p01_vjs::native::{self, pi};
use p01_vjs::template::Quantity;
use p01_vjs::trace::Failure;

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

fn only(fails: &[Failure], pred: impl Fn(&Failure) -> bool) {
    let other: Vec<&Failure> = fails.iter().filter(|x| !pred(x)).collect();
    assert!(other.is_empty(), "other failures: {:?}", &other[..other.len().min(6)]);
}

// ---- the channel rule of the composition ------------------------------------------------

#[test]
fn every_event_row_uses_each_channel_at_most_once() {
    // The composition adds the events of one row and one channel under one
    // coefficient (constraints.rs): two events there would be refused only
    // through their sum, and a prover could make them cancel.
    assert_eq!(EVENT_ROWS.len(), NUM_EVENT_ROWS);
    for (e, row) in EVENT_ROWS.iter().enumerate() {
        let mut seen = [0usize; CHANNELS];
        events(e, |ch, _| {
            assert!(ch < CHANNELS, "event row {e}: channel {ch} out of range");
            seen[ch] += 1;
        });
        for (ch, n) in seen.iter().enumerate() {
            assert!(*n <= 1, "event row {e} (row {row}): channel {ch} holds {n} events");
        }
    }
}

#[test]
fn an_immature_spend_with_the_dummy_index_cell_chosen_to_cancel_is_refused() {
    // idx = B_exit: the maturity compare at the T1b link is off by some r.
    // The free cell L_0 of that row (the dummy-index inverse) is chosen so
    // that the dummy-index event equals -r: the two cancel on one channel.
    let mut sc = payment();
    let idx = sc.w.inputs[0].idx as u64;
    sc.p.b_exit = idx;
    let row = link_row(sl(0, sub::T1B));
    let b = with_cells(&sc, move |c| {
        let q = f(idx) - Felt::ONE - f(idx);
        let r = c[RACC][row] - q;
        assert!(!r.is_zero());
        let t = c[VALUE][row] + c[OKIND][row];
        let id = c[IDX][row];
        c[L][row] = (Felt::ONE + r * id.inv().unwrap()) * t.inv().unwrap();
    });
    let fails = refused(&b, "idx = B_exit, L_0 chosen", |x| is_form(x, |y| y == Form::Range(Quantity::Maturity)));
    assert!(fails.iter().any(|x| is_form(x, |y| y == Form::DummyIndex)), "the dummy-index event is off by -r");
    only(&fails, |x| is_form(x, |y| matches!(y, Form::Range(Quantity::Maturity) | Form::DummyIndex)));
}

#[test]
fn a_kind_1_claim_note_with_the_balance_step_chosen_to_cancel_is_refused() {
    // A claim note made as a deposit note (kind 1, okind 1, so kind okind = 1)
    // in the tree; BAL after + v_1 is one lamport short and the output one
    // lamport smaller, so the final balance holds. The two T1a events,
    // kind okind (1) and BAL' - BAL - v (-1), cancel on one channel.
    let mut sc = claim();
    sc.w.inputs[0].kind = 1;
    sc.w.inputs[0].s = [Felt::ZERO; 8];
    sc.w.outputs[0].v -= 1;
    let sc = sc.finish();
    let b = with_carry(&sc, sl(0, sub::T1B), |c| c.bal -= Felt::ONE);
    let fails = refused(&b, "kind 1 okind 1, BAL chosen", |x| is_form(x, |y| y == Form::KindWithOkind));
    assert!(fails.iter().any(|x| is_form(x, |y| y == Form::BalAdd)), "the balance step is off by -1");
    only(&fails, |x| is_form(x, |y| matches!(y, Form::KindWithOkind | Form::BalAdd)));
}

// ---- one coefficient per constraint -------------------------------------------------------

#[test]
fn every_constraint_is_weighted_by_its_own_composition_coefficient() {
    // The composition at a random frame, where no constraint vanishes, with
    // one coefficient 1 and all the others 0: it must be the one constraint
    // that coefficient belongs to (transition t over Z_T; the events of one
    // channel of one event row over that row). A coefficient shared by two
    // constraints would let two faults whose values sum to zero cancel.
    let mut r = Felts::new("own-coefficients");
    let cur: [Felt; W_C] = r.arr();
    let nxt: [Felt; W_C] = r.arr();
    let p: [Felt; pi::COUNT] = r.arr();
    let per = Periodic {
        rc: r.arr(),
        load: r.next(),
        full: r.next(),
        part: r.next(),
        link: r.next(),
        acc: r.next(),
        hold: r.next(),
        dig: r.next(),
    };
    let reset: [Felt; CARRY_GROUPS.len()] = r.arr();
    let unit = |k: usize| -> Vec<Ext3> { (0..NUM_CONSTRAINTS).map(|i| if i == k { Ext3::ONE } else { Ext3::ZERO }).collect() };
    assert_eq!(NUM_CONSTRAINTS, NUM_TRANSITION + CHANNELS);
    // Transitions: 1/Z_T random, every event denominator 0.
    let zt_inv = r.next();
    let ctx = Ctx { per, zt_inv, ev_inv: [Felt::ZERO; NUM_EVENT_ROWS], reset };
    let tv = transition_values(&per, &reset, &cur, &nxt);
    for (t, v) in tv.iter().enumerate() {
        assert!(!v.is_zero(), "transition {t} vanishes on the random frame");
        let q = composition(&ctx, &cur, &nxt, &p, &unit(t));
        assert_eq!(q, Ext3::from_base(*v * zt_inv), "transition {t} is not weighted by coefficient {t} alone");
    }
    // Events: one event row at a time, one channel at a time.
    let mut held_pairs = 0;
    for e in 0..NUM_EVENT_ROWS {
        let mut ev_inv = [Felt::ZERO; NUM_EVENT_ROWS];
        ev_inv[e] = r.next();
        let ctx = Ctx { per, zt_inv: Felt::ZERO, ev_inv, reset };
        let mut on = [Felt::ZERO; CHANNELS];
        let mut held = [false; CHANNELS];
        events(e, |ch, form| {
            on[ch] += eval_form(form, &cur, &nxt, &p);
            held[ch] = true;
        });
        for ch in 0..CHANNELS {
            if held[ch] {
                assert!(!on[ch].is_zero(), "event row {e}, channel {ch}: the event vanishes on the random frame");
                held_pairs += 1;
            }
            let q = composition(&ctx, &cur, &nxt, &p, &unit(C_EVENT + ch));
            assert_eq!(q, Ext3::from_base(on[ch] * ev_inv[e]), "event row {e}, channel {ch}: not weighted by coefficient {} alone", C_EVENT + ch);
        }
    }
    println!("{NUM_TRANSITION} transition constraints and {held_pairs} (event row, channel) pairs, each weighted by its own coefficient");
}

#[test]
fn two_carry_violations_that_sum_to_zero_are_refused() {
    // rho_0 + 1 and rho_1 - 1 from nfa on, in the payment's real input: the
    // leaf absorbed the note's rho (the root is the tree's), the nullifier
    // absorbs the changed one (a second nullifier for one note). The two carry
    // constraints of the RHO group are +1 and -1 times one gate at the link
    // into nfa: their sum is zero, so only distinct coefficients refuse it.
    let sc = payment();
    let b = with_carry(&sc, sl(0, sub::NFA), |c| {
        c.rho[0] += Felt::ONE;
        c.rho[1] -= Felt::ONE;
    });
    assert_eq!(b.public.root, sc.p.root, "the leaf is the tree's");
    assert_ne!(b.public.nf[0], sc.p.nf[0], "another nullifier for the same note");
    let (a, c) = (carry_id(RHO), carry_id(RHO + 1));
    let at = link_row(sl(0, sub::NFA) - 1);
    let carries = move |x: &Failure| matches!(x, Failure::Transition { id, row } if (*id == a || *id == c) && *row == at);
    let fails = refused(&b, "rho_0 + 1 and rho_1 - 1 into nfa", carries);
    only(&fails, carries);
    assert_eq!(fails.len(), 2, "{fails:?}");
    println!("rho_0 + 1 and rho_1 - 1 at the link into nfa: another nullifier for one note, refused by the two carries");
}

#[test]
fn two_round_violations_that_sum_to_zero_are_refused() {
    // In an idle slot (no event reads its state), row r + 1 changed by +1 in
    // lane 3 and by -1 in lane 4, the rest of the slot recomputed from it: the
    // round constraints of lanes 3 and 4 out of row r are +1 and -1 and sum to
    // zero, so only distinct coefficients refuse it. A full round (r = 2) and
    // a partial round (r = 10).
    use p01_vjs::p2::{full_step, partial_step, round_constant, row_kind, RowKind};
    let sc = payment();
    let slot = 100;
    assert_eq!(p01_vjs::layout::slot(slot), Slot::Idle);
    assert!(!is_event_link(slot - 1) && !is_event_link(slot));
    for (name, r) in [("full round", 2usize), ("partial round", 10)] {
        let b = with_cells(&sc, move |c| {
            let base = load_row(slot);
            let mut st: [Felt; 12] = core::array::from_fn(|k| c[S + k][base + r + 1]);
            st[3] += Felt::ONE;
            st[4] -= Felt::ONE;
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
        let at = load_row(slot) + r;
        let lanes =
            move |x: &Failure| matches!(x, Failure::Transition { id, row } if (*id == C_ROUND + 3 || *id == C_ROUND + 4) && *row == at);
        let fails = refused(&b, name, lanes);
        only(&fails, lanes);
        assert_eq!(fails.len(), 2, "{name}: {fails:?}");
    }
}

// ---- every lane of every 4-felt compare -------------------------------------------------

#[test]
fn a_public_nf_other_than_the_trace_s_in_any_lane_is_refused() {
    // The output of the same index takes the forged nf as its rho, so only
    // the compare of the trace's nf with the public input can refuse.
    let sc = payment();
    for i in 0..2usize {
        for k in 0..4usize {
            let mut fake = sc.p.nf[i];
            fake[k] += Felt::ONE;
            let mut b = with_block(&sc, so(i, sub::OLA), move |b| b[3..7].copy_from_slice(&fake));
            b.public.nf[i] = fake;
            let form = Form::DigestPub { lane: k as u8, idx: pi::nf(i) as u8 };
            let fails = refused(&b, &format!("nf_{} lane {k}", i + 1), move |x| is_form(x, |y| y == form));
            only(&fails, move |x| is_form(x, |y| y == form));
        }
    }
}

#[test]
fn a_public_cm_other_than_the_trace_s_in_any_lane_is_refused() {
    let sc = payment();
    for j in 0..2usize {
        for k in 0..4usize {
            let mut b = honest(&sc);
            b.public.cm[j][k] += Felt::ONE;
            let form = Form::DigestPub { lane: k as u8, idx: pi::cm(j) as u8 };
            let fails = refused(&b, &format!("cm_{} lane {k}", j + 1), move |x| is_form(x, |y| y == form));
            only(&fails, move |x| is_form(x, |y| y == form));
        }
    }
}

#[test]
fn a_wrong_root_in_any_lane_is_refused() {
    // The statement's root (and the pinned one) off in lane k: the note is in
    // the tree of the true root, so only membership of lane k refuses.
    for k in 0..4usize {
        let mut sc = payment();
        sc.p.root[k] += Felt::ONE;
        let mut b = honest(&sc);
        b.public.root = sc.p.root;
        let form = Form::Membership(k as u8);
        let fails = refused(&b, &format!("root lane {k}"), move |x| is_form(x, |y| y == form));
        only(&fails, move |x| is_form(x, |y| y == form));
    }
}

#[test]
fn an_output_rho_other_than_nf_j_in_any_lane_is_refused() {
    // The output's leaf absorbs another rho in lane k; its cm follows (the
    // statement's cm is the trace's), so only rho = nf_j of lane k refuses.
    let sc = payment();
    for j in 0..2usize {
        for k in 0..4usize {
            let b = with_block(&sc, so(j, sub::OLA), move |b| b[3 + k] += Felt::ONE);
            let form = Form::LoadPub(3 + k as u8, (pi::nf(j) + k) as u8);
            let fails = refused(&b, &format!("rho' of output {} lane {k}", j + 1), move |x| is_form(x, |y| y == form));
            only(&fails, move |x| is_form(x, |y| y == form));
        }
    }
}

#[test]
fn a_note_whose_owner_digest_differs_from_the_spender_s_in_one_lane_is_refused() {
    // The note in the tree is made with o' = the digest the spender computes
    // (T1 for okind 0, T2 otherwise) except in lane k. The spender's X absorbs
    // o', so X, the leaf, the nullifier, membership and the pins hold: only
    // o = T1 (or T2) of lane k refuses.
    for (name, sc0) in [("okind 0", payment()), ("okind 1", claim()), ("okind 2", envelope_draw())] {
        for k in 0..4usize {
            let mut sc = sc0;
            let inp = sc.w.inputs[0];
            let nk = native::nk(&sc.w.sk);
            let mut o = inp.owner_digest(&nk);
            o[k] += Felt::ONE;
            let x = native::note_x(&o, &inp.psi, &inp.r);
            let leaf = native::leaf(f(inp.v), f(sc.p.a), inp.tag(), &inp.rho, &x, &inp.s);
            let (root, sibs) = tree(&[(inp.idx, leaf)]);
            sc.w.inputs[0].siblings = sibs[0];
            sc.p.root = root;
            let ok = o[k];
            let b = with_block(&sc, sl(0, sub::XA), move |b| b[k] = ok);
            assert_eq!(b.public.root, root, "{name} lane {k}: the forged leaf is the tree's");
            let form = Form::LoadOwner(k as u8);
            let fails = refused(&b, &format!("{name}: owner digest lane {k}"), move |x| is_form(x, |y| y == form));
            only(&fails, move |x| is_form(x, |y| y == form));
        }
    }
}

#[test]
fn a_claim_or_a_take_back_of_a_note_made_with_a_pk_one_lane_away_is_refused() {
    // The note in the tree is made with the other pk (T2, X, the leaf and the
    // root follow it; PK and the pins are the statement's): only the
    // authority check of that lane refuses. Claim: pk = PK, lanes 0 to 4.
    for k in 0..5usize {
        let mut sc = claim();
        sc.w.inputs[0].pk[k] += Felt::ONE;
        let sc = sc.finish();
        let form = if k < 4 { Form::LoadClaimOrTakeBack(k as u8) } else { Form::LoadClaim4 };
        let fails = refused(&honest(&sc), &format!("claim pk lane {k}"), move |x| is_form(x, |y| y == form));
        only(&fails, move |x| is_form(x, |y| y == form));
    }
    // Take-back: o_S = T1 (the subscriber's own owner digest), lanes 0 to 3.
    for k in 0..4usize {
        let mut sc = envelope_take_back();
        sc.w.inputs[0].pk[k] += Felt::ONE;
        let sc = sc.finish();
        let form = Form::LoadClaimOrTakeBack(k as u8);
        let fails = refused(&honest(&sc), &format!("take-back o_S lane {k}"), move |x| is_form(x, |y| y == form));
        only(&fails, move |x| is_form(x, |y| y == form));
    }
}

// ---- every felt the nullifier absorbs, for each okind --------------------------------------

/// The event that pins felt `pos` of the block of nullifier sub-slot `blk`
/// (nfa, nfb, nfc or nfd; each block is loaded at the link into its slot).
fn nf_pin(blk: u8, pos: usize) -> Form {
    let p = pos as u8;
    match blk {
        sub::NFA if pos < 4 => Form::LoadNfHead(p),
        sub::NFA => Form::LoadNfBeta { pos: p, beta: p - 4 },
        sub::NFB => Form::LoadNfBeta { pos: p, beta: 4 + p },
        sub::NFC if pos < 4 => Form::LoadCol { pos: p, col: (RHO + pos) as u8, next: false },
        sub::NFC => Form::LoadCol { pos: p, col: (PSI + pos - 4) as u8, next: false },
        sub::NFD if pos < 4 => Form::LoadCol { pos: p, col: (PSI + 4 + pos) as u8, next: false },
        sub::NFD => match pos {
            4 => Form::LoadCol { pos: 4, col: IDX as u8, next: false },
            5 => Form::LoadPub(5, pi::G as u8),
            6 => Form::LoadPub(6, pi::ERA as u8),
            _ => Form::LoadConst(7, 1),
        },
        _ => unreachable!("not a nullifier block"),
    }
}

/// Each of the 32 felts of the four nullifier blocks of input 1 changed alone:
/// the nullifier the trace computes follows it (so do the statement's nf and
/// the output's rho), and only the load event of that felt refuses.
fn every_nullifier_felt(name: &str, sc: &Scenario) {
    for blk in [sub::NFA, sub::NFB, sub::NFC, sub::NFD] {
        for pos in 0..8usize {
            let b = with_block(sc, sl(0, blk), move |b| b[pos] += Felt::ONE);
            let form = nf_pin(blk, pos);
            let fails = refused(&b, &format!("{name}: block of sub-slot {blk}, felt {pos}"), move |x| is_form(x, |y| y == form));
            only(&fails, move |x| is_form(x, |y| y == form));
        }
    }
}

#[test]
fn every_felt_of_an_okind_0_nullifier_is_pinned() {
    every_nullifier_felt("okind 0", &payment());
}

#[test]
fn every_felt_of_an_okind_1_nullifier_is_pinned() {
    every_nullifier_felt("okind 1", &claim());
}

#[test]
fn every_felt_of_an_okind_2_nullifier_is_pinned() {
    every_nullifier_felt("okind 2", &envelope_draw());
}

// ---- the most significant range digit ---------------------------------------------------

#[test]
fn digit_0_with_a_bit_of_4_is_refused() {
    // An input of 2^40, whose 20 digits are those of 0, with digit 0 written
    // as (b0, b1) = (4, 0): the accumulator reaches 4 x 4^19 = 2^40 and the
    // compare holds; only the bit constraint of row 0 refuses.
    let big = 1u64 << 40;
    let sc = pay(big, [(C_NOTE, 0), (C_NOTE, 0)], 0, big - 2 * C_NOTE - FEE, V_MIN);
    let slot = sl(0, sub::T1A);
    let b = with_digits(&sc, slot, |d| d[0] = (f(4), Felt::ZERO));
    let row0 = load_row(slot);
    let fails = refused(&b, "digit 0 = (4, 0)", |x| is_transition(x, C_BIT0));
    only(&fails, move |x| matches!(x, Failure::Transition { id, row } if *id == C_BIT0 && *row == row0));
}
