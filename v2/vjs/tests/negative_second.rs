//! The second input and the second output. The event code is shared by both
//! inputs and by both outputs, so a constraint dropped for one of them only is
//! a weakening the input-1 and output-1 families of SPEC-DELTA-V2-VALUE 12.1
//! cannot see. Here:
//!
//! - one structural comparison: the two inputs, and the two outputs, emit the
//!   same events sub-slot by sub-slot, apart from what the schedule of 5.4
//!   names (the public nf and cm of each index, what starts after the last
//!   Merkle level, the abandon and final-balance checks of output 2);
//! - every family that is not a template constraint, aimed at input 2 (a real
//!   note: slot 2 of the merge, a deposit note) and at output 2 (the change of
//!   the payment): the nullifier, the note's value, rho, psi, beta, owner, nk,
//!   X, asset and tag, the carried T1, X and leaf, every sponge start and every
//!   continued sponge, level 0 of the path, its direction bit and its flag, the
//!   last halving of idx, the padding, and the output's X' and cm.
//!
//! Each fault keeps every other constraint true where a note digest must follow
//! it (the note in the tree is made with the forged value, so the root and the
//! pins hold): the checker names the one constraint that refuses and `prove`
//! refuses the trace. Under a mutant that leaves that constraint unbound for
//! input 2 or output 2 alone, the forged trace proves.
#![cfg(feature = "prover")]
mod common;

use common::faults::*;
use common::*;
use p01_compact_v2::Felt;
use p01_poseidon2::hash::DOMAIN_TAG;
use p01_vjs::constraints::{events, Form, CH_LOAD, CH_MISC, CH_RANGE, CH_STATE};
use p01_vjs::layout::{sub, *};
use p01_vjs::native::{self, pi, D4};
use p01_vjs::p2::{self, dom, len, IV_MERKLE};
use p01_vjs::template::Quantity;
use p01_vjs::trace::{check_trace, Built, Carry, Failure, Hooks};

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

fn only(fails: &[Failure], pred: impl Fn(&Failure) -> bool) {
    assert!(fails.iter().all(pred), "other failures too: {:?}", &fails[..fails.len().min(8)]);
}

/// An event failure of `form` at the link of slot `s`.
fn at_link(x: &Failure, s: usize, form: Form) -> bool {
    matches!(x, Failure::Event { form: g, row, .. } if *g == form && *row == link_row(s))
}

/// The checker's failures of a faulty trace: at least one, each of the kind named.
fn named_only(b: &Built, tag: &str, pred: impl Fn(&Failure) -> bool) {
    let fails = check_trace(&b.trace.columns, &b.public);
    assert!(!fails.is_empty(), "{tag}: the checker finds nothing");
    let other: Vec<&Failure> = fails.iter().filter(|x| !pred(x)).collect();
    assert!(other.is_empty(), "{tag}: other failures: {:?}", &other[..other.len().min(6)]);
}

/// The checker names a failure of the kind named (others may follow the fault).
fn named(b: &Built, tag: &str, pred: impl Fn(&Failure) -> bool) {
    let fails = check_trace(&b.trace.columns, &b.public);
    assert!(fails.iter().any(pred), "{tag}: no failure of the named kind in {:?}", &fails[..fails.len().min(8)]);
}

/// The scenario with input 2's note in the tree as `leaf_2` (input 1's note as it is).
fn with_input_2_leaf(sc: &Scenario, leaf_2: D4) -> Scenario {
    let mut sc = *sc;
    let nk = native::nk(&sc.w.sk);
    let leaf_1 = sc.w.inputs[0].leaf(&nk, sc.p.a);
    let (root, sibs) = tree(&[(sc.w.inputs[0].idx, leaf_1), (sc.w.inputs[1].idx, leaf_2)]);
    sc.w.inputs[0].siblings = sibs[0];
    sc.w.inputs[1].siblings = sibs[1];
    sc.p.root = root;
    sc
}

/// The leaf of input `inp` with another X, asset or tag.
fn leaf_with(inp: &native::Input, a: u64, tag: Felt, x: &D4) -> D4 {
    native::leaf(f(inp.v), f(a), tag, &inp.rho, x, &inp.s)
}

/// The merge with its second note (a deposit note) at position `idx`.
fn merge_input_2_at(idx: u32) -> Scenario {
    let mut sc = merge();
    sc.w.inputs[1].idx = idx;
    sc.finish()
}

// ---- the structure: both inputs and both outputs emit the same events --------------------

fn link_events_of(s: usize) -> Vec<(usize, Form)> {
    let mut out = Vec::new();
    events(event_index_of_link(s), |ch, form| out.push((ch, form)));
    out
}

/// A form that names the public nf or cm of index `i`, written for index 0.
fn relative(form: Form, i: usize) -> Form {
    let nf = pi::nf(i)..pi::nf(i) + 4;
    match form {
        Form::DigestPub { lane, idx } if idx as usize == pi::nf(i) => Form::DigestPub { lane, idx: pi::nf(0) as u8 },
        Form::DigestPub { lane, idx } if idx as usize == pi::cm(i) => Form::DigestPub { lane, idx: pi::cm(0) as u8 },
        Form::LoadPub(k, idx) if nf.contains(&(idx as usize)) => Form::LoadPub(k, (idx as usize - pi::nf(i) + pi::nf(0)) as u8),
        other => other,
    }
}

/// The events of a fresh sponge of a fixed domain: a zero rate, the capacity IV.
fn fresh_start(domain: u64, length: u64) -> Vec<(usize, Form)> {
    let iv = p2::sponge_iv(domain, length);
    let mut v: Vec<(usize, Form)> = (0..8u8).map(|k| (CH_STATE + k as usize, Form::StateZero(k))).collect();
    v.extend((0..4u8).map(|k| (CH_STATE + 8 + k as usize, Form::StateConst(8 + k, iv[k as usize]))));
    v
}

/// Remove each of `named` from `list` once; each must be there.
fn take(list: &mut Vec<(usize, Form)>, named: &[(usize, Form)], what: &str) {
    for e in named {
        let at = list.iter().position(|x| x == e).unwrap_or_else(|| panic!("{what}: {e:?} is missing"));
        list.remove(at);
    }
}

#[test]
fn the_two_inputs_and_the_two_outputs_emit_the_same_events_sub_slot_by_sub_slot() {
    // What starts after the last Merkle level: input 2's T1 after input 1 (a
    // fresh OWNER sponge whose block is [nk, d, beta_0..3]), output 1's X'
    // after input 2 (a fresh NOTEX sponge).
    let mut t1 = fresh_start(dom::OWNER, len::OWNER);
    t1.extend((0..4u8).map(|k| (CH_LOAD + k as usize, Form::LoadCol { pos: k, col: (NK + k as usize) as u8, next: true })));
    t1.extend((0..3u8).map(|k| (CH_LOAD + 5 + k as usize, Form::LoadCol { pos: 5 + k, col: (BETA + k as usize) as u8, next: true })));
    let x_out = fresh_start(dom::NOTEX, len::NOTEX);
    let mut compared = 0;
    let mut forms = 0;
    for k in 0..INPUT_SLOTS as u8 {
        let (s1, s2) = (sl(0, k), sl(1, k));
        assert_eq!(is_event_link(s1), is_event_link(s2), "input sub-slot {k}");
        if !is_event_link(s1) {
            continue;
        }
        let mut a: Vec<(usize, Form)> = link_events_of(s1).into_iter().map(|(c, x)| (c, relative(x, 0))).collect();
        let mut b: Vec<(usize, Form)> = link_events_of(s2).into_iter().map(|(c, x)| (c, relative(x, 1))).collect();
        if k == sub::P21 {
            take(&mut a, &t1, "input 1, the link out of its last level");
            take(&mut b, &x_out, "input 2, the link out of its last level");
        }
        assert!(!a.is_empty(), "input sub-slot {k}: no event");
        assert_eq!(a, b, "input sub-slot {k}: inputs 1 and 2 emit other events");
        compared += 1;
        forms += a.len();
    }
    for k in 0..OUTPUT_SLOTS as u8 {
        let (s1, s2) = (so(0, k), so(1, k));
        assert!(is_event_link(s1) && is_event_link(s2), "output sub-slot {k}");
        let mut a: Vec<(usize, Form)> = link_events_of(s1).into_iter().map(|(c, x)| (c, relative(x, 0))).collect();
        let mut b: Vec<(usize, Form)> = link_events_of(s2).into_iter().map(|(c, x)| (c, relative(x, 1))).collect();
        match k {
            sub::OLA => take(&mut b, &[(CH_RANGE, Form::Range(Quantity::Delta))], "output 2, L'a"),
            sub::OLB => take(&mut b, &[(CH_RANGE, Form::Range(Quantity::Abandon)), (CH_MISC, Form::BalSubDelta)], "output 2, L'b"),
            sub::OLC => {
                take(&mut a, &x_out, "output 1, L'c");
                take(&mut b, &[(CH_MISC, Form::BalFinal)], "output 2, L'c");
            }
            _ => {}
        }
        assert!(!a.is_empty(), "output sub-slot {k}: no event");
        assert_eq!(a, b, "output sub-slot {k}: outputs 1 and 2 emit other events");
        compared += 1;
        forms += a.len();
    }
    assert_eq!(compared, 16 + 6);
    println!("{compared} sub-slot links compared ({forms} events each side), identical apart from the named differences");
}

// ---- the nullifier of input 2 (every felt it absorbs, its sponge start) -------------------

/// The event that pins felt `pos` of the block of nullifier sub-slot `blk`
/// (the lane's `nf_pin` of tests/negative_lanes.rs).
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
        _ => unreachable!(),
    }
}

#[test]
fn input_2_every_felt_of_its_nullifier_is_pinned() {
    let sc = merge();
    accepted(&honest(&sc), "merge");
    for blk in [sub::NFA, sub::NFB, sub::NFC, sub::NFD] {
        for pos in 0..8usize {
            let b = with_block(&sc, sl(1, blk), move |b| b[pos] += Felt::ONE);
            let form = nf_pin(blk, pos);
            let fails = refused(&b, &format!("input 2: nf block {blk} felt {pos}"), move |x| is_form(x, |y| y == form));
            only(&fails, move |x| is_form(x, |y| y == form));
        }
    }
    // The nullifier sponge's start: a rate lane and the domain lane.
    for lane in [1usize, 9] {
        let b = with_state(&sc, sl(1, sub::NFA), move |s| s[lane] += Felt::ONE);
        refused(&b, &format!("input 2: nf start lane {lane}"), |x| {
            is_form(x, |y| matches!(y, Form::StateZero(_) | Form::StateNfDomain))
        });
    }
    println!("input 2 of the merge: 32 nullifier felts and 2 start lanes, each refused by its own event");
}

// ---- what the note of input 2 is made of, against what its nullifier absorbs --------------

/// A carried column of input 2 changed from its T1a on, while the block of
/// `blk` keeps the honest felt at `pos`: the trace's X, leaf and root are the
/// honest ones, the value, the owner digest or the nullifier follows the
/// changed column, and only the load at (`blk`, `pos`) refuses.
fn carry_vs_block(name: &str, sc: &Scenario, edit: fn(&mut Carry), blk: u8, pos: usize, form: Form) {
    let honest_block = honest(sc).slots[sl(1, blk)].1;
    let (s_t1a, s_blk) = (sl(1, sub::T1A), sl(1, blk));
    let mut h = Hooks {
        carry: Some(Box::new(move |s, c| {
            if s == s_t1a {
                edit(c)
            }
        })),
        block: Some(Box::new(move |s, b| {
            if s == s_blk {
                b[pos] = honest_block[pos];
            }
        })),
        ..Default::default()
    };
    let b = built(sc, &mut h);
    assert_eq!(b.public.root, sc.p.root, "{name}: the leaf is the tree's");
    let fails = refused(&b, name, move |x| is_form(x, |y| y == form));
    only(&fails, move |x| is_form(x, |y| y == form));
}

#[test]
fn input_2_a_value_other_than_its_leaf_s_is_refused() {
    // One lamport more in the balance than in the tree: the merged note takes it.
    let mut sc = merge();
    sc.w.outputs[0].v += 1;
    let sc = sc;
    carry_vs_block("input 2: v + 1 against its leaf", &sc, |c| c.value += Felt::ONE, sub::LA, 0, Form::LoadCol { pos: 0, col: VALUE as u8, next: false });
}

#[test]
fn input_2_a_rho_other_than_its_leaf_s_is_refused() {
    // The nullifier absorbs rho + 1: a second nullifier for one note.
    carry_vs_block("input 2: rho + 1 against its leaf", &merge(), |c| c.rho[0] += Felt::ONE, sub::LA, 3, Form::LoadCol { pos: 3, col: RHO as u8, next: false });
}

#[test]
fn input_2_a_psi_other_than_its_x_s_is_refused() {
    carry_vs_block("input 2: psi_0 + 1 against its X", &merge(), |c| c.psi[0] += Felt::ONE, sub::XA, 4, Form::LoadCol { pos: 4, col: PSI as u8, next: false });
}

#[test]
fn input_2_a_beta_other_than_its_t1_s_is_refused() {
    carry_vs_block("input 2: beta_3 + 1 against its T1", &merge(), |c| c.beta[3] += Felt::ONE, sub::T1B, 0, Form::LoadCol { pos: 0, col: (BETA + 3) as u8, next: false });
}

/// The trace of `carry_vs_block` for a felt chosen at run time (the caller
/// asserts what refuses it).
fn carry_vs_block_at(sc: &Scenario, edit: impl Fn(&mut Carry) + 'static, blk: u8, pos: usize) -> Built {
    let honest_block = honest(sc).slots[sl(1, blk)].1;
    let (s_t1a, s_blk) = (sl(1, sub::T1A), sl(1, blk));
    let mut h = Hooks {
        carry: Some(Box::new(move |s, c| {
            if s == s_t1a {
                edit(c)
            }
        })),
        block: Some(Box::new(move |s, b| {
            if s == s_blk {
                b[pos] = honest_block[pos];
            }
        })),
        ..Default::default()
    };
    built(sc, &mut h)
}

#[test]
fn input_2_its_leaf_x_and_t1_absorb_the_rho_psi_and_beta_of_its_nullifier_in_every_position() {
    // Each felt of rho (4), psi (8) and beta (12) of input 2 changed from its
    // T1a on, the one block that makes the note (the leaf, X or T1) keeping
    // the honest felt: the note is the tree's, the nullifier absorbs the
    // changed felt, and only that block's load refuses. The link that loads
    // the block of sub-slot k is the link of sub-slot k - 1.
    let sc = merge();
    // (what, the carried felt, the block that makes the note, its position)
    let mut cases: Vec<(String, usize, u8, usize)> = Vec::new();
    for q in 0..4 {
        cases.push((format!("rho_{q} against the leaf"), RHO + q, sub::LA, 3 + q));
    }
    for q in 0..8 {
        let (blk, pos) = if q < 4 { (sub::XA, 4 + q) } else { (sub::XB, q - 4) };
        cases.push((format!("psi_{q} against X"), PSI + q, blk, pos));
    }
    for q in 0..12 {
        let (blk, pos) = match q {
            0..=2 => (sub::T1A, 5 + q),
            3..=10 => (sub::T1B, q - 3),
            _ => (sub::T1C, 0),
        };
        cases.push((format!("beta_{q} against T1"), BETA + q, blk, pos));
    }
    for (what, col, blk, pos) in &cases {
        let (col, blk, pos) = (*col, *blk, *pos);
        let b = carry_vs_block_at(
            &sc,
            move |c| match col {
                _ if (RHO..RHO + 4).contains(&col) => c.rho[col - RHO] += Felt::ONE,
                _ if (PSI..PSI + 8).contains(&col) => c.psi[col - PSI] += Felt::ONE,
                _ => c.beta[col - BETA] += Felt::ONE,
            },
            blk,
            pos,
        );
        assert_eq!(b.public.root, sc.p.root, "{what}: the note is the tree's");
        assert_ne!(b.public.nf[1], sc.p.nf[1], "{what}: another nullifier for the note");
        // T1a's block of input 2 is loaded at the link out of input 1's last level.
        let link = sl(1, blk) - 1;
        let form = Form::LoadCol { pos: pos as u8, col: col as u8, next: blk == sub::T1A };
        named_only(&b, &format!("input 2: {what}"), move |x| at_link(x, link, form));
    }
    assert_eq!(cases.len(), 24);
    // Through the prover: beta_0, loaded into input 2's T1a at the link out of input 1's path.
    let b = carry_vs_block_at(&sc, |c| c.beta[0] += Felt::ONE, sub::T1A, 5);
    let form = Form::LoadCol { pos: 5, col: BETA as u8, next: true };
    refused(&b, "input 2: beta_0 against T1", move |x| at_link(x, sl(0, sub::P21), form));
}

// ---- the owner of input 2's note --------------------------------------------------------

#[test]
fn input_2_a_note_of_another_owner_is_refused() {
    // Input 2's note in the tree is owned by another key (the victim): its
    // payer knows v, rho, psi, r and s, not the victim's nk or beta. The
    // spender's X absorbs the victim's owner digest: only o = T1 refuses.
    let mut sc = merge();
    let (_, nk_v) = key("victim");
    let inp = sc.w.inputs[1];
    let o_v = native::owner(&nk_v, Felt::from_u64_reduced(5), &Felts::new("victim-beta").arr::<12>());
    let x = native::note_x(&o_v, &inp.psi, &inp.r);
    let leaf_v = native::leaf(Felt::from_u64_reduced(inp.v), Felt::from_u64_reduced(sc.p.a), inp.tag(), &inp.rho, &x, &inp.s);
    let nk = native::nk(&sc.w.sk);
    let leaf_0 = sc.w.inputs[0].leaf(&nk, sc.p.a);
    let (root, sibs) = tree(&[(sc.w.inputs[0].idx, leaf_0), (inp.idx, leaf_v)]);
    sc.w.inputs[0].siblings = sibs[0];
    sc.w.inputs[1].siblings = sibs[1];
    sc.p.root = root;
    let sc = sc;
    let b = with_block(&sc, sl(1, sub::XA), move |b| b[..4].copy_from_slice(&o_v));
    assert_eq!(b.public.root, root, "the victim's leaf is the tree's");
    let fails = refused(&b, "input 2: another owner's note", |x| is_form(x, |y| matches!(y, Form::LoadOwner(_))));
    only(&fails, |x| is_form(x, |y| matches!(y, Form::LoadOwner(_))));
    println!("input 2: a note owned by another nk, spent with the spender's nk: refused by o = T1 alone");
}

#[test]
fn input_2_a_note_whose_owner_digest_differs_from_the_spender_s_in_one_lane_is_refused() {
    // As tests/negative_lanes.rs does for input 1: input 2's note in the tree
    // is made with the spender's digest (T1 for okind 0, T2 for an envelope)
    // one lane away; X absorbs it, so X, the leaf, the nullifier, membership
    // and the pins hold, and only o = T1 (T2) of that lane refuses.
    for (name, sc0) in [("okind 0", merge()), ("okind 2", two_envelopes(1))] {
        for k in 0..4usize {
            let inp = sc0.w.inputs[1];
            let nk = native::nk(&sc0.w.sk);
            let mut o = inp.owner_digest(&nk);
            o[k] += Felt::ONE;
            let x = native::note_x(&o, &inp.psi, &inp.r);
            let sc = with_input_2_leaf(&sc0, leaf_with(&inp, sc0.p.a, inp.tag(), &x));
            let ok = o[k];
            let b = with_block(&sc, sl(1, sub::XA), move |b| b[k] = ok);
            assert_eq!(b.public.root, sc.p.root, "{name} lane {k}: the forged leaf is the tree's");
            let (link, form) = (sl(1, sub::T2B), Form::LoadOwner(k as u8));
            named_only(&b, &format!("input 2, {name}: owner digest lane {k}"), move |x| at_link(x, link, form));
            if k == 3 {
                refused(&b, &format!("input 2, {name}: owner digest lane 3"), move |x| at_link(x, link, form));
            }
        }
    }
}

#[test]
fn input_2_t1_absorbs_the_nk_of_the_spender_in_each_lane() {
    // Input 2's note in the tree is made with T1 = S_258(nk', d, beta), nk' one
    // lane away from the spender's nk: its T1 block absorbs nk' (the note's
    // owner), its nullifier absorbs the spender's nk. Only the load of that
    // lane into input 2's T1a (at the link out of input 1's last level) refuses.
    let m = merge();
    let nk = native::nk(&m.w.sk);
    let inp = m.w.inputs[1];
    let link = sl(0, sub::P21);
    for k in 0..4usize {
        let mut nk2 = nk;
        nk2[k] += Felt::ONE;
        let x = native::note_x(&native::owner(&nk2, inp.d, &inp.beta), &inp.psi, &inp.r);
        let sc = with_input_2_leaf(&m, leaf_with(&inp, m.p.a, inp.tag(), &x));
        let v = nk2[k];
        let b = with_block(&sc, sl(1, sub::T1A), move |b| b[k] = v);
        assert_eq!(b.public.root, sc.p.root, "nk lane {k}: the note is the tree's");
        assert_eq!(b.public.nf, m.p.nf, "nk lane {k}: the nullifiers are the spender's");
        let form = Form::LoadCol { pos: k as u8, col: (NK + k) as u8, next: true };
        named_only(&b, &format!("input 2: T1 of nk lane {k} + 1"), move |x| at_link(x, link, form));
        if k == 0 {
            refused(&b, "input 2: T1 of another nk", move |x| at_link(x, link, form));
        }
    }
}

// ---- the leaf of input 2: X, asset and tag -------------------------------------------------

#[test]
fn input_2_its_leaf_absorbs_the_x_it_computed_in_each_lane() {
    // The tree holds input 2's note made with X one lane away: the trace
    // computes X honestly and absorbs the other lane into the leaf. X_0 is felt
    // 7 of the block La (loaded at the Xc link, from the state), X_1..3 are
    // felts 0..3 of the block Lb (loaded at the La link, from AUX).
    let m = merge();
    let nk = native::nk(&m.w.sk);
    let inp = m.w.inputs[1];
    let x = inp.x(&nk);
    for k in 0..4usize {
        let mut x2 = x;
        x2[k] += Felt::ONE;
        let sc = with_input_2_leaf(&m, leaf_with(&inp, m.p.a, inp.tag(), &x2));
        let v = x2[k];
        let (blk, pos, link, form) = if k == 0 {
            (sub::LA, 7usize, sl(1, sub::XC), Form::LoadState(7, 0))
        } else {
            (sub::LB, k - 1, sl(1, sub::LA), Form::LoadCol { pos: (k - 1) as u8, col: (AUX + k) as u8, next: false })
        };
        let b = with_block(&sc, sl(1, blk), move |b| b[pos] = v);
        assert_eq!(b.public.root, sc.p.root, "X lane {k}: the note is the tree's");
        named_only(&b, &format!("input 2: X lane {k} into the leaf"), move |y| at_link(y, link, form));
        if k == 1 {
            refused(&b, "input 2: X_1 into the leaf", move |y| at_link(y, link, form));
        }
    }
}

#[test]
fn input_2_its_leaf_absorbs_the_asset_and_the_tag_of_its_note() {
    let m = merge();
    let nk = native::nk(&m.w.sk);
    let inp = m.w.inputs[1];
    let x = inp.x(&nk);
    let link = sl(1, sub::XC);
    // A note of asset a + 1 in the tree, spent as asset a.
    let sc = with_input_2_leaf(&m, leaf_with(&inp, m.p.a + 1, inp.tag(), &x));
    let b = with_block(&sc, sl(1, sub::LA), |b| b[1] += Felt::ONE);
    assert_eq!(b.public.root, sc.p.root, "the note of the other asset is the tree's");
    let form = Form::LoadPub(1, pi::A as u8);
    let fails = refused(&b, "input 2: a note of another asset", move |y| at_link(y, link, form));
    only(&fails, move |y| at_link(y, link, form));
    // A deposit note (tag 1) in the tree, spent as a note of kind 0 (no B_dep
    // bound): the trace's kind is 0, its leaf absorbs the tree's tag 1.
    assert_eq!((inp.kind, inp.okind), (1, 0));
    let mut m0 = m;
    m0.w.inputs[1].kind = 0;
    let sc = with_input_2_leaf(&m0, leaf_with(&inp, m.p.a, inp.tag(), &x));
    let b = with_block(&sc, sl(1, sub::LA), |b| b[2] = Felt::ONE);
    assert_eq!(b.public.root, sc.p.root, "the deposit note is the tree's");
    let fails = refused(&b, "input 2: a deposit note spent as kind 0", move |y| at_link(y, link, Form::LoadTag));
    only(&fails, move |y| at_link(y, link, Form::LoadTag));
}

// ---- the carried T1, X and leaf of input 2 ------------------------------------------------

#[test]
fn input_2_aux_carries_its_t1_x_and_leaf_as_their_sponges_output_them() {
    // AUX one lane away from the digest its sponge output, and the note in the
    // tree made with what AUX carries: T1 (X absorbs it as the owner digest),
    // X (the leaf absorbs it), the leaf (level 0 of the path starts from it).
    // Only the load of AUX refuses.
    let m = merge();
    let nk = native::nk(&m.w.sk);
    let inp = m.w.inputs[1];
    let form = Form::GroupLoad { col: (AUX + 1) as u8, lane: 1 };
    let mut o = inp.t1(&nk);
    o[1] += Felt::ONE;
    let sc = with_input_2_leaf(&m, leaf_with(&inp, m.p.a, inp.tag(), &native::note_x(&o, &inp.psi, &inp.r)));
    let b = with_carry(&sc, sl(1, sub::T2A), |c| c.aux[1] += Felt::ONE);
    assert_eq!(b.public.root, sc.p.root);
    named_only(&b, "input 2: T1 + e_1 in AUX", move |y| at_link(y, sl(1, sub::T1C), form));
    let mut x = inp.x(&nk);
    x[1] += Felt::ONE;
    let sc = with_input_2_leaf(&m, leaf_with(&inp, m.p.a, inp.tag(), &x));
    let b = with_carry(&sc, sl(1, sub::LA), |c| c.aux[1] += Felt::ONE);
    assert_eq!(b.public.root, sc.p.root);
    named_only(&b, "input 2: X + e_1 in AUX", move |y| at_link(y, sl(1, sub::XC), form));
    let mut leaf = inp.leaf(&nk, m.p.a);
    leaf[1] += Felt::ONE;
    let sc = with_input_2_leaf(&m, leaf);
    let b = with_carry(&sc, sl(1, sub::NFA), |c| c.aux[1] += Felt::ONE);
    assert_eq!(b.public.root, sc.p.root);
    let fails = refused(&b, "input 2: the path from another leaf than the note's", move |y| at_link(y, sl(1, sub::LC), form));
    only(&fails, move |y| at_link(y, sl(1, sub::LC), form));
}

// ---- every sponge start and every continued sponge ---------------------------------------

/// The start of every sponge and of level 0 of each path: (name, the slot
/// whose load-row state it fixes, the link that fixes it, the form of each lane).
fn sponge_starts() -> Vec<(String, usize, usize, [Form; 12])> {
    let fixed = |domain: u64, length: u64| -> [Form; 12] {
        let iv = p2::sponge_iv(domain, length);
        core::array::from_fn(|k| if k < 8 { Form::StateZero(k as u8) } else { Form::StateConst(k as u8, iv[k - 8]) })
    };
    let selected = |domain: Form, length: u64| -> [Form; 12] {
        core::array::from_fn(|k| match k {
            0..=7 => Form::StateZero(k as u8),
            8 => Form::StateConst(8, DOMAIN_TAG),
            9 => domain,
            10 => Form::StateConst(10, length),
            _ => Form::StateConst(11, 1),
        })
    };
    let merkle: [Form; 12] =
        core::array::from_fn(|k| if k < 8 { Form::StateZero(k as u8) } else { Form::StateConst(k as u8, IV_MERKLE[k - 8]) });
    let mut v = Vec::new();
    for i in 0..2 {
        let n = i + 1;
        // T1 of input 1 starts at the NK slot's link, T1 of input 2 at the link out of input 1's last level.
        v.push((format!("T1 of input {n}"), sl(i, sub::T1A), sl(i, sub::T1A) - 1, fixed(dom::OWNER, len::OWNER)));
        v.push((format!("T2 of input {n}"), sl(i, sub::T2A), sl(i, sub::T1C), selected(Form::StateT2Domain, len::T2)));
        v.push((format!("X of input {n}"), sl(i, sub::XA), sl(i, sub::T2B), fixed(dom::NOTEX, len::NOTEX)));
        v.push((format!("the leaf of input {n}"), sl(i, sub::LA), sl(i, sub::XC), fixed(dom::LEAF, len::LEAF)));
        v.push((format!("the nullifier of input {n}"), sl(i, sub::NFA), sl(i, sub::LC), selected(Form::StateNfDomain, len::NF)));
        v.push((format!("level 0 of input {n}"), sl(i, sub::P0), sl(i, sub::NFD), merkle));
    }
    for j in 0..2 {
        let n = j + 1;
        // X' of output 1 starts at the link out of input 2's last level, X' of output 2 at output 1's L'c.
        v.push((format!("X' of output {n}"), so(j, sub::OXA), so(j, sub::OXA) - 1, fixed(dom::NOTEX, len::NOTEX)));
        v.push((format!("the cm of output {n}"), so(j, sub::OLA), so(j, sub::OXC), fixed(dom::LEAF, len::LEAF)));
    }
    v
}

#[test]
fn every_sponge_start_of_both_inputs_and_both_outputs_pins_all_12_lanes() {
    // Each lane of each start changed alone is named by the event that pins
    // it (the digests after it follow, so membership may refuse as well); one
    // lane of each start of input 2 and of output 2 through the prover.
    let sc = merge();
    let starts = sponge_starts();
    assert_eq!(starts.len(), 16);
    let mut faults = 0;
    for (name, slot, link, forms) in &starts {
        let (slot, link) = (*slot, *link);
        for (lane, form) in forms.iter().enumerate() {
            let form = *form;
            let b = with_state(&sc, slot, move |s| s[lane] += Felt::ONE);
            named(&b, &format!("{name}, lane {lane}"), move |x| at_link(x, link, form));
            faults += 1;
        }
    }
    assert_eq!(faults, 16 * 12);
    for (name, slot, link, forms) in starts.iter().filter(|(n, ..)| n.ends_with("input 2") || n.ends_with("output 2")) {
        let (slot, link, form) = (*slot, *link, forms[9]);
        let b = with_state(&sc, slot, |s| s[9] += Felt::ONE);
        refused(&b, &format!("{name}, lane 9"), move |x| at_link(x, link, form));
    }
}

#[test]
fn every_continued_sponge_of_both_inputs_and_both_outputs_is_continued_in_all_12_lanes() {
    // The links where a sponge absorbs its next block with its state carried
    // on: T1a, T1b, T2a, Xa, Xb, La, Lb, nfa, nfb and nfc of each input; X'a,
    // X'b, L'a and L'b of each output. The next load-row state changed in one
    // lane is named by that lane's continuation.
    let sc = merge();
    let ins = [sub::T1A, sub::T1B, sub::T2A, sub::XA, sub::XB, sub::LA, sub::LB, sub::NFA, sub::NFB, sub::NFC];
    let outs = [sub::OXA, sub::OXB, sub::OLA, sub::OLB];
    let mut links: Vec<(String, usize)> = Vec::new();
    for i in 0..2 {
        links.extend(ins.iter().map(|&k| (format!("input {} sub-slot {k}", i + 1), sl(i, k))));
    }
    for j in 0..2 {
        links.extend(outs.iter().map(|&k| (format!("output {} sub-slot {k}", j + 1), so(j, k))));
    }
    let mut faults = 0;
    for (name, link) in &links {
        let link = *link;
        for lane in 0..12usize {
            let b = with_state(&sc, link + 1, move |s| s[lane] += Felt::ONE);
            let form = Form::StateCont(lane as u8);
            named(&b, &format!("{name}, lane {lane}"), move |x| at_link(x, link, form));
            faults += 1;
        }
    }
    assert_eq!(faults, 28 * 12);
    let (t1a, ola) = (sl(1, sub::T1A), so(1, sub::OLA));
    refused(&with_state(&sc, t1a + 1, |s| s[3] += Felt::ONE), "input 2: T1 not continued", move |x| at_link(x, t1a, Form::StateCont(3)));
    refused(&with_state(&sc, ola + 1, |s| s[3] += Felt::ONE), "output 2: the cm not continued", move |x| {
        at_link(x, ola, Form::StateCont(3))
    });
}

// ---- level 0 of input 2's path, its direction bit, its flag and its last halving -----------

#[test]
fn input_2_level_0_starts_from_its_leaf_on_the_side_of_its_first_direction_bit() {
    // Input 2 at an odd position (41: its leaf on the right of level 0) and at
    // an even one (42: on the left). The tree holds the note's leaf one lane
    // away and level 0 absorbs it: the root is the tree's, and only the
    // placement of that lane refuses (the leaf the trace computed is in AUX).
    let nfd = sl(1, sub::NFD);
    for (idx, right) in [(41u32, true), (42, false)] {
        let m = merge_input_2_at(idx);
        let nk = native::nk(&m.w.sk);
        let leaf = m.w.inputs[1].leaf(&nk, m.p.a);
        for k in 0..4usize {
            let mut l2 = leaf;
            l2[k] += Felt::ONE;
            let sc = with_input_2_leaf(&m, l2);
            let pos = if right { 4 + k } else { k };
            let v = l2[k];
            let b = with_block(&sc, sl(1, sub::P0), move |b| b[pos] = v);
            assert_eq!(b.public.root, sc.p.root, "idx {idx} lane {k}: the tree's root");
            let form = if right { Form::LoadPathRight(k as u8) } else { Form::LoadPathLeft(k as u8) };
            named_only(&b, &format!("input 2 at {idx}: level 0 lane {k}"), move |x| at_link(x, nfd, form));
            if k == 0 {
                refused(&b, &format!("input 2 at {idx}: level 0 from another leaf"), move |x| at_link(x, nfd, form));
            }
        }
    }
}

#[test]
fn input_2_a_first_direction_bit_that_is_not_boolean_is_refused() {
    // Input 2 at 41: IDX during level 0 lowered by one, so dir_0 = 41 - 2 x 19 = 3.
    let sc = merge();
    assert_eq!(sc.w.inputs[1].idx, 41);
    let p0 = sl(1, sub::P0);
    let b = with_cells(&sc, move |c| {
        for r in 0..SLOT_ROWS {
            c[IDX][load_row(p0) + r] -= Felt::ONE;
        }
    });
    let nfd = sl(1, sub::NFD);
    refused(&b, "input 2: dir_0 = 3", move |x| at_link(x, nfd, Form::DirBool));
}

#[test]
fn input_2_a_path_without_the_path_flag_is_refused_by_the_flag_alone() {
    // Input 2 at position 1: IDX is 0 from level 0 on, so it holds without the
    // flag's halving. KIND left at 0 from level 0: no Merkle rule applies to
    // input 2's levels (here the honest path), and only KIND' = 2 at the nfd
    // link refuses.
    let sc = merge_input_2_at(1);
    let b = with_carry(&sc, sl(1, sub::P0), |c| c.kind = Felt::ZERO);
    let nfd = sl(1, sub::NFD);
    let fails = refused(&b, "input 2: no path flag", move |x| at_link(x, nfd, Form::KindPath));
    only(&fails, move |x| at_link(x, nfd, Form::KindPath));
}

#[test]
fn input_2_an_index_of_2_pow_22_or_more_is_refused_by_its_last_halving() {
    // As for input 1: input 2's note with idx + 2^22 carried (its direction
    // bits, its path and the root unchanged; its nullifier absorbs idx + 2^22;
    // B_exit and B_dep admit it). Only the check that the halving reaches 0 refuses.
    let m = merge();
    let mut sc = m;
    sc.w.inputs[1].idx += 1 << 22;
    sc.p.b_exit = 1 << 23;
    sc.p.b_dep = 1 << 23;
    let mut b = honest(&sc);
    b.public.root = m.p.root;
    let p21 = sl(1, sub::P21);
    let fails = refused(&b, "input 2: idx + 2^22", move |x| at_link(x, p21, Form::IdxZero));
    only(&fails, |x| is_form(x, |y| matches!(y, Form::IdxZero | Form::LoadPub(..))));
}

// ---- padding -------------------------------------------------------------------------------

#[test]
fn every_padding_felt_of_both_inputs_and_both_outputs_is_pinned() {
    // Each sponge's last block ends with 1 then zeros: T1c, T2b, Xc, Lc and nfd
    // of each input, X'c and cmc of each output; each felt is loaded at the
    // link before its block. One felt of each pad of input 2 and output 2
    // through the prover.
    let sc = merge();
    let mut pads: Vec<(String, usize, core::ops::Range<usize>)> = Vec::new();
    for i in 0..2 {
        let n = i + 1;
        pads.push((format!("T1c of input {n}"), sl(i, sub::T1C), 1..8));
        pads.push((format!("T2b of input {n}"), sl(i, sub::T2B), 2..8));
        pads.push((format!("Xc of input {n}"), sl(i, sub::XC), 4..8));
        pads.push((format!("Lc of input {n}"), sl(i, sub::LC), 3..8));
        pads.push((format!("nfd of input {n}"), sl(i, sub::NFD), 7..8));
    }
    for j in 0..2 {
        let n = j + 1;
        pads.push((format!("X'c of output {n}"), so(j, sub::OXC), 4..8));
        pads.push((format!("cmc of output {n}"), so(j, sub::OLC), 3..8));
    }
    let mut faults = 0;
    for (name, slot, range) in &pads {
        let (slot, one_at) = (*slot, range.start);
        for pos in range.clone() {
            let b = with_block(&sc, slot, move |b| b[pos] += Felt::ONE);
            let form = Form::LoadConst(pos as u8, (pos == one_at) as u64);
            named(&b, &format!("{name}, felt {pos}"), move |x| at_link(x, slot - 1, form));
            faults += 1;
        }
    }
    assert_eq!(faults, 2 * (7 + 6 + 4 + 5 + 1) + 2 * (4 + 5));
    for (name, slot, range) in pads.iter().filter(|(n, ..)| n.ends_with("input 2") || n.ends_with("output 2")) {
        let (slot, pos) = (*slot, range.start);
        let b = with_block(&sc, slot, move |b| b[pos] += Felt::ONE);
        refused(&b, &format!("{name}, felt {pos}"), move |x| at_link(x, slot - 1, Form::LoadConst(pos as u8, 1)));
    }
}

// ---- output 2: its X' and its cm ----------------------------------------------------------

#[test]
fn output_2_its_cm_absorbs_the_value_the_balance_subtracts() {
    // The payment's change (output 2) with one lamport more in cm_2 than the
    // balance subtracted: cm_2 is the trace's (the statement follows it), so
    // only the load of v' refuses. Under a mutant that drops it, 1 lamport is made.
    let sc = payment();
    let b = with_block(&sc, so(1, sub::OLA), |b| b[0] += Felt::ONE);
    assert_ne!(b.public.cm[1], sc.p.cm[1]);
    let oxc = so(1, sub::OXC);
    let form = Form::LoadCol { pos: 0, col: VALUE as u8, next: false };
    let fails = refused(&b, "output 2: cm of v' + 1", move |x| at_link(x, oxc, form));
    only(&fails, move |x| at_link(x, oxc, form));
}

#[test]
fn output_2_its_x_prime_absorbs_its_r_prime_in_each_position() {
    // r'_0..3 are felts 4..8 of X'b's block (loaded at the X'a link), r'_4..7
    // felts 0..4 of X'c's (at the X'b link); each changed alone: X' and cm_2
    // follow, only that load refuses.
    let sc = payment();
    for q in 0..8usize {
        let (blk, pos, link) = if q < 4 { (sub::OXB, 4 + q, so(1, sub::OXA)) } else { (sub::OXC, q - 4, so(1, sub::OXB)) };
        let b = with_block(&sc, so(1, blk), move |b| b[pos] += Felt::ONE);
        let form = Form::LoadCol { pos: pos as u8, col: (PSI + q) as u8, next: false };
        named_only(&b, &format!("output 2: r'_{q} into X'"), move |x| at_link(x, link, form));
        if q == 0 || q == 4 {
            refused(&b, &format!("output 2: r'_{q} into X'"), move |x| at_link(x, link, form));
        }
    }
}

#[test]
fn output_2_its_cm_absorbs_its_asset_tag_x_prime_and_r_prime_as_s() {
    // Each felt of cm_2's blocks that the circuit pins, changed alone: a, the
    // tag, X'_0 (L'a's block, at the X'c link), X'_1..3 and s_0..4 = r'_0..4
    // (L'b's, at the L'a link), s_5..7 = r'_5..7 (L'c's, at the L'b link).
    // cm_2 follows; only that load refuses.
    let sc = payment();
    let (oxc, ola, olb) = (so(1, sub::OXC), so(1, sub::OLA), so(1, sub::OLB));
    let mut cases: Vec<(String, u8, usize, usize, Form)> = vec![
        ("a".to_string(), sub::OLA, 1, oxc, Form::LoadPub(1, pi::A as u8)),
        ("the tag".to_string(), sub::OLA, 2, oxc, Form::LoadTagOut),
        ("X'_0".to_string(), sub::OLA, 7, oxc, Form::LoadState(7, 0)),
    ];
    for k in 1..4usize {
        cases.push((format!("X'_{k}"), sub::OLB, k - 1, ola, Form::LoadCol { pos: (k - 1) as u8, col: (AUX + k) as u8, next: false }));
    }
    for q in 0..5usize {
        cases.push((format!("s_{q} = r'_{q}"), sub::OLB, 3 + q, ola, Form::LoadCol { pos: (3 + q) as u8, col: (PSI + q) as u8, next: false }));
    }
    for q in 5..8usize {
        cases.push((format!("s_{q} = r'_{q}"), sub::OLC, q - 5, olb, Form::LoadCol { pos: (q - 5) as u8, col: (PSI + q) as u8, next: false }));
    }
    assert_eq!(cases.len(), 14);
    for (name, blk, pos, link, form) in &cases {
        let (pos, link, form) = (*pos, *link, *form);
        let b = with_block(&sc, so(1, *blk), move |b| b[pos] += Felt::ONE);
        assert_ne!(b.public.cm[1], sc.p.cm[1], "{name}: cm_2 follows the block");
        named_only(&b, &format!("output 2: {name}"), move |x| at_link(x, link, form));
        if (pos == 1 && *blk == sub::OLA) || (pos == 3 && *blk == sub::OLB) {
            refused(&b, &format!("output 2: {name}"), move |x| at_link(x, link, form));
        }
    }
}

#[test]
fn output_2_aux_carries_its_x_prime_as_its_sponge_outputs_it() {
    // AUX one lane away from X' from L'a on: cm_2 absorbs it (the statement's
    // cm_2 follows), and only the load of AUX at the X'c link refuses.
    let sc = payment();
    let b = with_carry(&sc, so(1, sub::OLA), |c| c.aux[1] += Felt::ONE);
    assert_ne!(b.public.cm[1], sc.p.cm[1]);
    let oxc = so(1, sub::OXC);
    let form = Form::GroupLoad { col: (AUX + 1) as u8, lane: 1 };
    let fails = refused(&b, "output 2: X' + e_1 in AUX", move |x| at_link(x, oxc, form));
    only(&fails, move |x| at_link(x, oxc, form));
}

// ---- a dummy in slot 1 ---------------------------------------------------------------------

#[test]
fn a_dummy_in_slot_1_with_an_index_other_than_0_is_refused() {
    // The payment with its inputs swapped (the dummy in slot 1, the note in
    // slot 2), then the dummy's idx set to 6: the root is the note's, and the
    // dummy-index check of input 1 refuses.
    let p = payment();
    let mut sc = p;
    sc.w.inputs = [p.w.inputs[1], p.w.inputs[0]];
    let sc0 = sc.finish();
    accepted(&honest(&sc0), "the dummy in slot 1");
    let mut sc = sc0;
    sc.w.inputs[0].idx = 6;
    let mut b = honest(&sc);
    b.public.root = sc0.p.root;
    let t1b = sl(0, sub::T1B);
    refused(&b, "slot 1: dummy idx 6", move |x| at_link(x, t1b, Form::DummyIndex));
}
