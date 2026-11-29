//! SPEC-DELTA-V2-VALUE 12.1, the families of the hashing part of R_VJS, one
//! fault at a time: Poseidon2 rounds, carries, key and owner, owner blind
//! (D-V21), note format, nullifier (with idx, g and the era), membership,
//! maturity. Each test builds a trace that breaks one constraint, shows that
//! the row-wise checker names it and that `prove` refuses; the honest
//! scenario of the same test proves and verifies (positive control).
#![cfg(feature = "prover")]
mod common;

use common::faults::*;
use common::*;
use p01_compact_v2::Felt;
use p01_vjs::constraints::{Form, C_PATH_DIR, C_ROUND};
use p01_vjs::layout::{sub, *};
use p01_vjs::native::pi;
use p01_vjs::trace::Failure;

fn round_failure(f: &Failure) -> bool {
    matches!(f, Failure::Transition { id, .. } if (C_ROUND..C_ROUND + 12).contains(id))
}

// ---- Poseidon2 rounds -------------------------------------------------------------------

fn bump(sc: &Scenario, slot: usize, r: usize, lane: usize) -> p01_vjs::trace::Built {
    with_cells(sc, move |c| c[S + lane][load_row(slot) + r] += Felt::ONE)
}

#[test]
fn a_full_round_output_altered_is_refused() {
    let sc = payment();
    accepted(&honest(&sc), "rounds-control");
    refused(&bump(&sc, sl(0, sub::T1B), 3, 4), "full round, T1b", round_failure);
    refused(&bump(&sc, sl(1, sub::P0 + 7), 29, 0), "full round, a Merkle level", round_failure);
}

#[test]
fn a_partial_round_output_altered_is_refused() {
    let sc = payment();
    refused(&bump(&sc, sl(0, sub::NFB), 12, 7), "partial round, nfb", round_failure);
    refused(&bump(&sc, so(1, sub::OLA), 26, 11), "partial round, cm", round_failure);
}

#[test]
fn a_load_row_altered_is_refused() {
    let sc = payment();
    // Row 1 is M_E(state + block).
    refused(&bump(&sc, sl(0, sub::XB), 1, 2), "load transition, Xb", round_failure);
    refused(&bump(&sc, 0, 1, 9), "load transition, NK", round_failure);
}

#[test]
fn an_output_row_altered_is_refused() {
    let sc = payment();
    refused(&bump(&sc, sl(0, sub::T1C), 31, 1), "output row, T1", round_failure);
    refused(&bump(&sc, so(0, sub::OXC), 31, 0), "output row, X'", round_failure);
}

// ---- carries -----------------------------------------------------------------------------

fn carry_fault(sc: &Scenario, slot: usize, col: usize, edit: impl Fn(&mut p01_vjs::trace::Carry) + 'static, tag: &str) {
    let id = carry_id(col);
    refused(&with_carry(sc, slot, edit), tag, move |f| is_transition(f, id));
}

#[test]
fn nk_beta_rho_psi_value_and_flags_changed_between_the_slots_of_one_input_are_refused() {
    let sc = payment();
    carry_fault(&sc, sl(1, sub::T1A), NK + 2, |c| c.nk[2] += Felt::ONE, "NK");
    carry_fault(&sc, sl(0, sub::NFA), BETA + 5, |c| c.beta[5] += Felt::ONE, "BETA");
    carry_fault(&sc, sl(0, sub::NFC), RHO + 1, |c| c.rho[1] += Felt::ONE, "RHO");
    carry_fault(&sc, sl(0, sub::NFD), PSI + 6, |c| c.psi[6] += Felt::ONE, "PSI");
    carry_fault(&sc, sl(0, sub::LA), VALUE, |c| c.value += Felt::ONE, "VALUE");
    carry_fault(&sc, sl(0, sub::NFA), OKIND, |c| c.okind = Felt::ONE, "OKIND");
    carry_fault(&sc, sl(0, sub::LA), KIND, |c| c.kind = Felt::ONE, "KIND");
    carry_fault(&sc, sl(0, sub::T2B), RB, |c| c.rb = Felt::ONE, "RB");
    carry_fault(&sc, sl(0, sub::NFD), IDX, |c| c.idx += Felt::ONE, "IDX");
    carry_fault(&sc, sl(0, sub::XA), AUX + 3, |c| c.aux[3] += Felt::ONE, "AUX");
    carry_fault(&sc, sl(1, sub::XB), BAL, |c| c.bal += Felt::ONE, "BAL");
}

/// The carried column `col` of a carry.
fn carry_cell(c: &mut p01_vjs::trace::Carry, col: usize) -> &mut Felt {
    match col {
        _ if (NK..NK + 4).contains(&col) => &mut c.nk[col - NK],
        _ if (BETA..BETA + 12).contains(&col) => &mut c.beta[col - BETA],
        _ if (RHO..RHO + 4).contains(&col) => &mut c.rho[col - RHO],
        _ if (PSI..PSI + 8).contains(&col) => &mut c.psi[col - PSI],
        _ if (AUX..AUX + 4).contains(&col) => &mut c.aux[col - AUX],
        VALUE => &mut c.value,
        IDX => &mut c.idx,
        KIND => &mut c.kind,
        OKIND => &mut c.okind,
        RB => &mut c.rb,
        BAL => &mut c.bal,
        _ => panic!("column {col} is not carried"),
    }
}

/// The links where the slot schedule of 5.4 lets a carried group take a new
/// value (loaded by an event, or free), written out from the schedule rather
/// than read from `CARRY_GROUPS`: (group name, its lowest column, width, links).
fn schedule_free_links() -> Vec<(&'static str, usize, usize, Vec<usize>)> {
    let into_t1a = [sl(0, sub::T1A) - 1, sl(1, sub::T1A) - 1];
    let into_oxa = [so(0, sub::OXA) - 1, so(1, sub::OXA) - 1];
    let nfd = [sl(0, sub::NFD), sl(1, sub::NFD)];
    let both = [into_t1a[0], into_t1a[1], into_oxa[0], into_oxa[1]].to_vec();
    vec![
        // nk: loaded at the NK slot's link, then held to the end.
        ("NK", NK, 4, vec![0]),
        ("BETA", BETA, 12, into_t1a.to_vec()),
        ("RHO", RHO, 4, into_t1a.to_vec()),
        ("PSI", PSI, 8, both.clone()),
        // AUX: T1 out of T1c, X out of Xc, the leaf out of Lc; X' out of X'c.
        (
            "AUX",
            AUX,
            4,
            vec![
                sl(0, sub::T1C),
                sl(0, sub::XC),
                sl(0, sub::LC),
                sl(1, sub::T1C),
                sl(1, sub::XC),
                sl(1, sub::LC),
                so(0, sub::OXC),
                so(1, sub::OXC),
            ],
        ),
        ("VALUE", VALUE, 1, both.clone()),
        // idx_i set into each input's T1a and halved out of nfd (then along the
        // path); delta set into output 1's X'a and held to the end.
        ("IDX", IDX, 1, vec![into_t1a[0], nfd[0], into_t1a[1], nfd[1], into_oxa[0]]),
        // kind_i into each input's T1a, 2 out of nfd (the path flag), z'_j into each output's X'a.
        ("KIND", KIND, 1, vec![into_t1a[0], nfd[0], into_t1a[1], nfd[1], into_oxa[0], into_oxa[1]]),
        ("OKIND", OKIND, 1, both),
        ("RB", RB, 1, into_t1a.to_vec()),
        // The balance steps: + v_i out of T1a, - v'_j out of X'a, - delta out of the second output's L'b.
        ("BAL", BAL, 1, vec![sl(0, sub::T1A), sl(1, sub::T1A), so(0, sub::OXA), so(1, sub::OXA), so(1, sub::OLB)]),
    ]
}

/// The links between two Merkle levels, where idx halves under the path flag.
fn is_path_link(s: usize) -> bool {
    matches!(slot(s), Slot::In(_, k) if (sub::P0..sub::P21).contains(&k))
}

#[test]
fn every_carried_column_changed_at_any_link_the_schedule_does_not_free_is_refused_by_its_carry() {
    // One fault per (column, link): the column changed from the slot after
    // the link on. Every link of the witness rows (slots 0 to 119, their links
    // into slots 1 to 120), outside the schedule's free links, and outside
    // the path's links for idx; the group's lowest column at each such link,
    // and every column of the group at the earliest one.
    let sc = payment();
    let mut faults = 0;
    for (name, col0, width, free) in schedule_free_links() {
        let mut every_column_done = false;
        for s in 1..SLOTS {
            let link = s - 1;
            if free.contains(&link) || (col0 == IDX && is_path_link(link)) {
                continue;
            }
            let cols: Vec<usize> = if every_column_done { vec![col0] } else { (col0..col0 + width).collect() };
            every_column_done = true;
            for col in cols {
                let b = with_carry(&sc, s, move |c| *carry_cell(c, col) += Felt::ONE);
                let fails = p01_vjs::trace::check_trace(&b.trace.columns, &b.public);
                let id = carry_id(col);
                assert!(
                    fails.iter().any(|x| matches!(x, Failure::Transition { id: i, row } if *i == id && *row == link_row(link))),
                    "{name}: column {col} changed at the link of slot {link} is not refused by its carry: {:?}",
                    &fails[..fails.len().min(6)]
                );
                faults += 1;
            }
        }
    }
    // 120 links (121 at V48: the last slot of V61's 3,844 witness rows is slot
    // 120, so the 11 groups lose one idle link each, 1,273 - 11); the free
    // links and idx's 42 path links left out; plus the other columns of each
    // group at its earliest link.
    assert_eq!(faults, 1_262);
    // One of them through the prover as well.
    carry_fault(&sc, sl(0, sub::NFA), RHO + 2, |c| c.rho[2] += Felt::ONE, "RHO into nfa");
}

// ---- key and owner ------------------------------------------------------------------------

#[test]
fn nk_other_than_s257_of_sk_is_refused() {
    let sc = payment();
    // T1 and the nullifier absorb another nk: the NK group was not loaded from the NK slot.
    refused(&with_carry(&sc, sl(0, sub::T1A), |c| c.nk[0] += Felt::ONE), "nk", |f| {
        is_form(f, |x| matches!(x, Form::GroupLoad { .. }))
    });
}

#[test]
fn o_other_than_s258_of_nk_d_beta_for_okind_0_is_refused() {
    let sc = payment();
    refused(&with_block(&sc, sl(0, sub::XA), |b| b[1] += Felt::ONE), "o", |f| {
        is_form(f, |x| matches!(x, Form::LoadOwner(1)))
    });
}

#[test]
fn t2_inconsistent_with_pk_o_ref_t_exp_is_refused() {
    let sc = claim();
    accepted(&honest(&sc), "claim-control");
    // X absorbs an owner digest that is not T2's output.
    refused(&with_block(&sc, sl(0, sub::XA), |b| b[0] += Felt::ONE), "T2 into X", |f| {
        is_form(f, |x| matches!(x, Form::LoadOwner(0)))
    });
    // T2 absorbs a t_exp its note was not made with: X, then L, then
    // membership against the root of the tree that holds the real note.
    let mut b = with_block(&sc, sl(0, sub::T2B), |b| b[1] += Felt::ONE);
    b.public.root = sc.p.root;
    refused(&b, "t_exp", |f| is_form(f, |x| matches!(x, Form::Membership(_))));
}

// ---- owner blind (D-V21) ------------------------------------------------------------------

#[test]
fn t1_absorbs_a_beta_other_than_the_nullifier_s_at_each_of_the_12_positions() {
    let sc = payment();
    for k in 0..12usize {
        // The nullifier's load reads BETA: change it from nfa on, T1 keeps the real one.
        let b = with_carry(&sc, sl(0, sub::NFA), move |c| c.beta[k] += Felt::ONE);
        let id = carry_id(BETA + k);
        refused(&b, &format!("beta {k}"), move |f| is_transition(f, id));
    }
}

#[test]
fn a_nullifier_without_beta_is_refused() {
    // Revision 1's nullifier: the beta slots of NF absorb zeros.
    let sc = payment();
    let b = with_block(&sc, sl(0, sub::NFB), |b| b.iter_mut().for_each(|x| *x = Felt::ZERO));
    refused(&b, "nf without beta", |f| is_form(f, |x| matches!(x, Form::LoadNfBeta { .. })));
}

#[test]
fn beta_truncated_to_8_felts_in_either_sponge_is_refused() {
    let sc = payment();
    // Revision 2's 8-felt blind in T1: beta_8..11 absorbed as zeros.
    let t1 = with_block(&sc, sl(0, sub::T1B), |b| b[5..8].iter_mut().for_each(|x| *x = Felt::ZERO));
    refused(&t1, "T1 truncated", |f| is_form(f, |x| matches!(x, Form::LoadCol { .. })));
    // ... and in the nullifier.
    let nf = with_block(&sc, sl(0, sub::NFB), |b| b[4..8].iter_mut().for_each(|x| *x = Felt::ZERO));
    refused(&nf, "nf truncated", |f| is_form(f, |x| matches!(x, Form::LoadNfBeta { .. })));
}

#[test]
fn an_okind_1_nullifier_with_a_non_zero_beta_slot_is_refused() {
    let sc = claim();
    let b = with_block(&sc, sl(0, sub::NFB), |b| b[3] = Felt::ONE);
    refused(&b, "okind 1 beta slot", |f| is_form(f, |x| matches!(x, Form::LoadNfBeta { pos: 3, .. })));
    let b = with_block(&sc, sl(0, sub::NFA), |b| b[6] = Felt::ONE);
    refused(&b, "okind 1 beta slot, block 0", |f| is_form(f, |x| matches!(x, Form::LoadNfBeta { pos: 6, .. })));
}

#[test]
fn a_refund_with_a_beta_ref_that_does_not_open_o_ref_is_refused() {
    let mut sc = refund();
    accepted(&honest(&sc), "refund-control");
    sc.w.inputs[0].beta[4] += Felt::ONE;
    let sc = sc; // o_ref, the note and the tree are unchanged
    refused(&honest(&sc), "beta_ref", |f| is_form(f, |x| matches!(x, Form::LoadRefundOrDraw(_))));
}

// ---- note format ---------------------------------------------------------------------------

#[test]
fn x_or_l_with_a_wrong_field_tag_or_asset_and_s_not_r_on_an_output_are_refused() {
    let sc = payment();
    refused(&with_block(&sc, sl(0, sub::XA), |b| b[5] += Felt::ONE), "X psi", |f| {
        is_form(f, |x| matches!(x, Form::LoadCol { pos: 5, .. }))
    });
    refused(&with_block(&sc, sl(0, sub::LA), |b| b[0] += Felt::ONE), "L value", |f| {
        is_form(f, |x| matches!(x, Form::LoadCol { pos: 0, .. }))
    });
    refused(&with_block(&sc, sl(0, sub::LA), |b| b[4] += Felt::ONE), "L rho", |f| {
        is_form(f, |x| matches!(x, Form::LoadCol { pos: 4, .. }))
    });
    refused(&with_block(&sc, sl(0, sub::LA), |b| b[2] += Felt::ONE), "L tag", |f| is_form(f, |x| x == Form::LoadTag));
    // The asset's own load (public input a), not the pin of a root felt that
    // also sits at position 1 and fails here through the changed root.
    refused(&with_block(&sc, sl(0, sub::LA), |b| b[1] += Felt::ONE), "L asset", |f| {
        is_form(f, |x| matches!(x, Form::LoadPub(1, i) if i as usize == pi::A))
    });
    refused(&with_block(&sc, so(0, sub::OLA), |b| b[1] += Felt::ONE), "cm asset", |f| {
        is_form(f, |x| matches!(x, Form::LoadPub(1, i) if i as usize == pi::A))
    });
    refused(&with_block(&sc, so(0, sub::OLA), |b| b[2] += Felt::ONE), "cm tag", |f| {
        is_form(f, |x| x == Form::LoadTagOut)
    });
    // s is r on an output: the cm sponge absorbs another s than X' absorbed as r.
    refused(&with_block(&sc, so(1, sub::OLB), |b| b[4] += Felt::ONE), "s not r", |f| {
        is_form(f, |x| matches!(x, Form::LoadCol { pos: 4, .. }))
    });
}

// ---- nullifier ------------------------------------------------------------------------------

#[test]
fn a_nullifier_from_the_wrong_domain_for_the_okind_is_refused() {
    let p2iv = |d: u64| move |s: &mut [Felt; 12]| s[9] = Felt::from_u64_reduced(d);
    refused(&with_state(&payment(), sl(0, sub::NFA), p2iv(264)), "okind 0 under 264", |f| {
        is_form(f, |x| x == Form::StateNfDomain)
    });
    refused(&with_state(&claim(), sl(0, sub::NFA), p2iv(263)), "okind 1 under 263", |f| {
        is_form(f, |x| x == Form::StateNfDomain)
    });
}

#[test]
fn an_address_bound_nullifier_computed_with_nk_is_refused() {
    let sc = claim();
    let nk = p01_vjs::native::nk(&sc.w.sk);
    let beta = sc.w.inputs[0].beta;
    let b = with_block(&sc, sl(0, sub::NFA), move |b| {
        b[..4].copy_from_slice(&nk);
        b[4..].copy_from_slice(&beta[..4]);
    });
    refused(&b, "okind 1 nf with nk", |f| is_form(f, |x| matches!(x, Form::LoadNfHead(_))));
}

#[test]
fn the_rho_of_an_output_other_than_the_public_nf_of_its_input_is_refused() {
    let sc = payment();
    let b = with_block(&sc, so(1, sub::OLA), |b| b[4] += Felt::ONE);
    refused(&b, "output rho", |f| is_form(f, |x| matches!(x, Form::LoadPub(4, _))));
}

fn idx_g_era_faults(sc: &Scenario, i: usize, name: &str) {
    let nfd = sl(i, sub::NFD);
    let cases: [(&str, usize, i64); 6] =
        [("without idx", 4, 0), ("idx + 1", 4, 1), ("without g", 5, 0), ("g + 1", 5, 1), ("without the era", 6, 0), ("era + 1", 6, 1)];
    for (what, pos, delta) in cases {
        let b = with_block(sc, nfd, move |b| {
            if delta == 0 {
                b[pos] = Felt::ZERO;
            } else {
                b[pos] += Felt::ONE;
            }
        });
        let tag = format!("{name}: nf {what}");
        refused(&b, &tag, move |f| {
            is_form(f, |x| match pos {
                4 => matches!(x, Form::LoadCol { pos: 4, .. }),
                _ => matches!(x, Form::LoadPub(p, _) if p as usize == pos),
            })
        });
    }
}

#[test]
fn a_nullifier_without_idx_g_or_the_era_or_with_other_values_is_refused_for_okind_0_and_1_and_dummies() {
    idx_g_era_faults(&payment(), 0, "okind 0");
    idx_g_era_faults(&claim(), 0, "okind 1");
    // The dummy of slot 2 (idx 0): "without idx" is its honest value, so test idx + 1 and g, era.
    let sc = payment();
    let nfd = sl(1, sub::NFD);
    for (what, pos) in [("idx + 1", 4usize), ("g + 1", 5), ("era + 1", 6)] {
        let b = with_block(&sc, nfd, move |b| b[pos] += Felt::ONE);
        refused(&b, &format!("dummy: nf {what}"), |f| matches!(f, Failure::Event { .. }));
    }
}

// ---- membership ----------------------------------------------------------------------------

#[test]
fn a_real_input_with_a_wrong_root_is_refused() {
    let mut sc = payment();
    sc.p.root[2] += Felt::ONE;
    let mut b = honest(&sc);
    b.public.root = sc.p.root;
    refused(&b, "wrong root", |f| is_form(f, |x| x == Form::Membership(2)));
}

#[test]
fn a_dummy_with_v_not_zero_and_no_path_is_refused() {
    let mut sc = payment();
    // Slot 2 claims 5 lamports without a note in the tree; the change takes them.
    sc.w.inputs[1].v = 5;
    sc.w.outputs[1].v += 5;
    let mut b = honest(&sc);
    b.public.root = payment().p.root;
    refused(&b, "valued dummy", |f| is_form(f, |x| matches!(x, Form::Membership(_))));
}

#[test]
fn an_address_bound_dummy_without_membership_is_refused() {
    let mut sc = payment();
    let mut d = sc.w.inputs[1];
    d.okind = 1;
    d.rb = 0;
    d.pk = sc.p.pk;
    d.t_exp = Felt::from_u64_reduced(T_HI + 10);
    sc.w.inputs[1] = d;
    let mut b = honest(&sc);
    b.public.root = payment().p.root;
    refused(&b, "okind 1 dummy", |f| is_form(f, |x| matches!(x, Form::Membership(_))));
}

// ---- maturity -------------------------------------------------------------------------------

#[test]
fn idx_equal_to_b_exit_is_refused_and_b_exit_minus_1_accepted() {
    let idx = payment().w.inputs[0].idx as u64;
    let mut sc = payment();
    sc.p.b_exit = idx + 1;
    accepted(&honest(&sc), "idx = B_exit - 1");
    sc.p.b_exit = idx;
    refused(&honest(&sc), "idx = B_exit", |f| is_form(f, |x| x == Form::Range(p01_vjs::template::Quantity::Maturity)));
}

#[test]
fn a_deposit_kind_input_with_idx_equal_to_b_dep_is_refused() {
    let sc0 = merge();
    let idx = sc0.w.inputs[1].idx as u64;
    assert_eq!(sc0.w.inputs[1].kind, 1);
    let mut sc = sc0;
    sc.p.b_dep = idx + 1;
    accepted(&honest(&sc), "idx = B_dep - 1");
    sc.p.b_dep = idx;
    refused(&honest(&sc), "idx = B_dep", |f| {
        is_form(f, |x| x == Form::Range(p01_vjs::template::Quantity::DepositMaturity))
    });
}

#[test]
fn a_direction_bit_that_is_not_boolean_is_refused() {
    let sc = payment();
    // IDX during level 4's slot made so that dir_4 = IDX_3 - 2 IDX_4 = 2.
    let lvl = sl(0, sub::P0 + 4);
    let b = with_cells(&sc, move |c| {
        let base = load_row(lvl);
        for r in 0..SLOT_ROWS {
            c[IDX][base + r] -= Felt::ONE;
        }
    });
    refused(&b, "dir 2", |f| is_transition(f, C_PATH_DIR));
}

#[test]
fn a_dummy_with_an_index_other_than_0_is_refused() {
    let mut sc = payment();
    sc.w.inputs[1].idx = 6;
    let sc = sc;
    let mut b = honest(&sc);
    b.public.root = payment().p.root;
    refused(&b, "dummy idx 6", |f| is_form(f, |x| x == Form::DummyIndex));
}
