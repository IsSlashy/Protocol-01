//! SPEC-DELTA-V2-VALUE 11 item 2 (c): one source of truth, compared byte for
//! byte. Every constraint of the value template at W = 40 (the production
//! width, path depth 22) is rendered twice with the same symbolic leaves:
//!
//! - from the template (`instance::instance`), as the SMT-LIB and the
//!   enumeration use it;
//! - from the AIR itself: the event forms `constraints::eval_form` evaluates at
//!   their rows (range compares, flags, balance, authority, the path's index),
//!   and the transition constraints `constraints::transition_values` evaluates
//!   on the rows of each range slot (accumulator, bits) and on the links
//!   between two Merkle levels (the direction bits).
//!
//! The two texts must be equal for every tag, and every value-related form of
//! the AIR's schedule must map to a tag. The SMT-LIB problems checked into
//! `v2/vjs/smt/` must equal a fresh emission, byte for byte.
#![cfg(all(feature = "prover", feature = "std"))]
use std::collections::BTreeMap;

use p01_vjs::constraints::{self as c, events, eval_form, periodic_at_row, transition_values, Form, Periodic};
use p01_vjs::instance::{self, names, Check, Tag};
use p01_vjs::layout::*;
use p01_vjs::native::pi;
use p01_vjs::sym::{render, Sym};
use p01_vjs::template::Quantity;
use p01_vjs::trace::range_schedule;

const W: usize = 40;
const DEPTH: usize = 22;
const DIG: usize = W / 2;

fn l(s: &str) -> Sym {
    Sym::leaf(s)
}

/// A frame of symbolic leaves: unmapped cells get neutral names.
struct Frame {
    cur: [Sym; W_C],
    nxt: [Sym; W_C],
    p: [Sym; pi::COUNT],
}

fn frame() -> Frame {
    let pub_names: BTreeMap<usize, String> = [
        (pi::C_NOTE, "C_note"),
        (pi::V_MIN, "V_min"),
        (pi::B_EXIT, "B_exit"),
        (pi::B_DEP, "B_dep"),
        (pi::T_LO, "t_lo"),
        (pi::T_HI, "t_hi"),
        (pi::V_OUT, "v_out"),
        (pi::FEE, "fee"),
    ]
    .into_iter()
    .map(|(k, v)| (k, v.to_string()))
    .chain((0..5).map(|k| (pi::PK + k, format!("PK.{k}"))))
    .collect();
    Frame {
        cur: core::array::from_fn(|k| l(&format!("cur.{k}"))),
        nxt: core::array::from_fn(|k| l(&format!("nxt.{k}"))),
        p: core::array::from_fn(|k| l(pub_names.get(&k).map(|s| s.as_str()).unwrap_or(&format!("pub.{k}")))),
    }
}

fn check_of(q: Quantity, s: usize) -> Check {
    match (slot(s), q) {
        (Slot::In(i, _), Quantity::InputValue) => Check::In(i),
        (Slot::In(i, _), Quantity::Maturity) => Check::Maturity(i),
        (Slot::In(i, _), Quantity::DepositMaturity) => Check::Deposit(i),
        (Slot::In(i, _), Quantity::Time) => Check::Time(i),
        (Slot::Out(j, _), Quantity::OutputValue) => Check::Out(j),
        (Slot::Out(j, _), Quantity::Cap) => Check::Cap(j),
        (Slot::Out(j, _), Quantity::OutputMinimum) => Check::Min(j),
        (Slot::Out(1, _), Quantity::Delta) => Check::Delta,
        (Slot::Out(1, _), Quantity::Abandon) => Check::Abandon,
        other => panic!("no check {other:?}"),
    }
}

/// Name the cells an input's or an output's forms read at the link of slot s.
fn name_owner(fr: &mut Frame, s: usize) {
    match slot(s) {
        Slot::In(i, k) => {
            let n = i as usize + 1;
            fr.cur[VALUE] = l(&format!("v{n}"));
            fr.cur[IDX] = l(&names::idx(i as usize, 0));
            fr.cur[KIND] = l(&format!("kind{n}"));
            fr.cur[OKIND] = l(&format!("okind{n}"));
            fr.cur[RB] = l(&format!("rb{n}"));
            if k == sub::T1C {
                for q in 0..4 {
                    fr.cur[S + q] = l(&format!("T1_{n}.{q}"));
                }
                for q in 0..5 {
                    fr.nxt[L + q] = l(&format!("pk{n}.{q}"));
                }
                for q in 0..3 {
                    fr.nxt[L + 5 + q] = l(&format!("o_ref{n}.{q}"));
                }
            }
            if k == sub::T2A {
                fr.nxt[L] = l(&format!("o_ref{n}.3"));
                fr.nxt[L + 1] = l(&format!("t_exp{n}"));
                fr.cur[AUX + 3] = l(&format!("T1_{n}.3"));
            }
        }
        Slot::Out(j, _) => {
            let n = j as usize + 1;
            fr.cur[VALUE] = l(&format!("w{n}"));
            fr.cur[KIND] = l(&format!("z{n}"));
            fr.cur[OKIND] = l(&format!("okout{n}"));
            fr.cur[IDX] = l("delta");
        }
        _ => {}
    }
}

/// The index of the BAL chain step at the link of slot s (cur = bal_k, nxt = bal_(k+1)).
fn bal_step(s: usize) -> Option<usize> {
    [input_base(0), input_base(1), output_base(0), output_base(1), output_base(1) + sub::OLB as usize]
        .iter()
        .position(|&x| x == s)
}

/// The AIR's rendering of every value-related constraint, by template tag.
fn air_renderings() -> BTreeMap<Tag, String> {
    let mut out: BTreeMap<Tag, String> = BTreeMap::new();
    let mut put = |t: Tag, s: String| {
        assert!(out.insert(t, s).is_none(), "{t:?} rendered twice");
    };
    let sched = range_schedule();
    // Events.
    for e in 0..NUM_EVENT_ROWS {
        let s = if e == 0 { None } else { Some(EVENT_SLOTS[e - 1]) };
        events(e, |_, form| {
            let mut fr = frame();
            if let Some(s) = s {
                name_owner(&mut fr, s);
                if let Some(q) = sched[s] {
                    fr.cur[RACC] = l(&names::acc(check_of(q, s), DIG - 1));
                }
                if let Some(k) = bal_step(s) {
                    fr.cur[BAL] = l(&names::bal(k));
                    fr.nxt[BAL] = l(&names::bal(k + 1));
                }
                if s == output_base(1) + sub::OLC as usize {
                    fr.cur[BAL] = l(&names::bal(5));
                }
            } else {
                fr.cur[BAL] = l(&names::bal(0));
            }
            let text = || render(eval_form(form, &fr.cur, &fr.nxt, &fr.p));
            let io = |s: usize| match slot(s) {
                Slot::In(i, _) | Slot::Out(i, _) => i,
                _ => unreachable!(),
            };
            match form {
                Form::Range(q) => put(Tag::Range(check_of(q, s.unwrap())), text()),
                Form::KindBool => match slot(s.unwrap()) {
                    Slot::In(i, _) => put(Tag::Kind(i), text()),
                    _ => put(Tag::Zero(io(s.unwrap())), text()),
                },
                Form::RbBool => put(Tag::Rb(io(s.unwrap())), text()),
                Form::OkindDomain => match slot(s.unwrap()) {
                    Slot::In(i, _) => put(Tag::Okind(i), text()),
                    _ => put(Tag::OkindOut(io(s.unwrap())), text()),
                },
                Form::RbWithOkind => put(Tag::RbWithOkind(io(s.unwrap())), text()),
                Form::KindWithOkind => put(Tag::KindWithOkind(io(s.unwrap())), text()),
                Form::ZeroFlagOnZero => put(Tag::ZeroOnZero(io(s.unwrap())), text()),
                Form::Row0Balance => put(Tag::Bal(0), text()),
                Form::BalAdd | Form::BalSub | Form::BalSubDelta => put(Tag::Bal(bal_step(s.unwrap()).unwrap() as u8 + 1), text()),
                Form::BalFinal => put(Tag::Bal(6), text()),
                Form::LoadClaimOrTakeBack(k) => put(Tag::ClaimOrTakeBack(io(s.unwrap()), k), text()),
                Form::LoadClaim4 => put(Tag::Claim4(io(s.unwrap())), text()),
                Form::LoadRefundOrDraw(k) => put(Tag::RefundOrDraw(io(s.unwrap()), k - 5), text()),
                Form::LoadRefundOrDraw3 => put(Tag::RefundOrDraw(io(s.unwrap()), 3), text()),
                Form::DirBool => {
                    let i = io(s.unwrap()) as usize;
                    let mut fr = frame();
                    fr.cur[IDX] = l(&names::idx(i, 0));
                    fr.nxt[IDX] = l(&names::idx(i, 1));
                    put(Tag::Dir(i as u8, 0), render(eval_form(form, &fr.cur, &fr.nxt, &fr.p)));
                }
                Form::IdxZero => {
                    let i = io(s.unwrap()) as usize;
                    let mut fr = frame();
                    fr.cur[IDX] = l(&names::idx(i, DEPTH));
                    put(Tag::IdxEnd(i as u8), render(eval_form(form, &fr.cur, &fr.nxt, &fr.p)));
                }
                _ => {}
            }
        });
    }
    // Transition constraints on the rows of each range slot.
    let reset: [Sym; 11] = core::array::from_fn(|_| Sym::constant(1));
    let per_at = |r: usize| -> Periodic<Sym> {
        let v = periodic_at_row(r);
        Periodic {
            rc: v.rc.map(Sym::constant),
            load: Sym::constant(v.load),
            full: Sym::constant(v.full),
            part: Sym::constant(v.part),
            link: Sym::constant(v.link),
            acc: Sym::constant(v.acc),
            hold: Sym::constant(v.hold),
            dig: Sym::constant(v.dig),
        }
    };
    for (s, q) in sched.iter().enumerate() {
        let Some(q) = q else { continue };
        let ch = check_of(*q, s);
        // The reset at the link into the slot (row 31 of s - 1 to row 0 of s).
        let mut fr = frame();
        fr.nxt[RACC] = l(&names::acc(ch, 0));
        fr.nxt[D0] = l(&names::bit(ch, 0));
        fr.nxt[D1] = l(&names::bit(ch, 1));
        put(Tag::AccStart(ch), render(transition_values(&per_at(SLOT_ROWS - 1), &reset, &fr.cur, &fr.nxt)[c::C_RANGE_ACC]));
        for j in 1..DIG {
            let mut fr = frame();
            fr.cur[RACC] = l(&names::acc(ch, j - 1));
            fr.nxt[RACC] = l(&names::acc(ch, j));
            fr.nxt[D0] = l(&names::bit(ch, 2 * j));
            fr.nxt[D1] = l(&names::bit(ch, 2 * j + 1));
            put(Tag::AccStep(ch, j as u8), render(transition_values(&per_at(j - 1), &reset, &fr.cur, &fr.nxt)[c::C_RANGE_ACC]));
        }
        for j in 0..DIG {
            let mut fr = frame();
            fr.cur[D0] = l(&names::bit(ch, 2 * j));
            fr.cur[D1] = l(&names::bit(ch, 2 * j + 1));
            let v = transition_values(&per_at(j), &reset, &fr.cur, &fr.nxt);
            put(Tag::Bit(ch, 2 * j as u8), render(v[c::C_BIT0]));
            put(Tag::Bit(ch, 2 * j as u8 + 1), render(v[c::C_BIT1]));
        }
    }
    // The direction bits of the links between two Merkle levels (the path flag's).
    for i in 0..2usize {
        for lv in 1..DEPTH {
            let mut fr = frame();
            fr.cur[KIND] = Sym::constant(2);
            fr.nxt[KIND] = Sym::constant(2);
            fr.cur[IDX] = l(&names::idx(i, lv));
            fr.nxt[IDX] = l(&names::idx(i, lv + 1));
            let v = transition_values(&per_at(SLOT_ROWS - 1), &reset, &fr.cur, &fr.nxt);
            put(Tag::Dir(i as u8, lv as u8), render(v[c::C_PATH_DIR]));
        }
    }
    out
}

#[test]
fn the_air_renders_every_template_constraint_byte_for_byte() {
    let air = air_renderings();
    let x = instance::symbolic(W, DEPTH);
    let tpl = instance::instance(&x, W, DEPTH);
    assert_eq!(tpl.len(), 1_063);
    let mut compared = 0;
    for (tag, e) in &tpl {
        let t = render(*e);
        let a = air.get(tag).unwrap_or_else(|| panic!("{tag:?}: the AIR has no such constraint"));
        assert_eq!(a, &t, "{tag:?}");
        compared += 1;
    }
    assert_eq!(compared, tpl.len());
    assert_eq!(air.len(), tpl.len(), "every value-related form of the AIR is a template constraint");
    println!("{compared} constraints: the AIR's rendering equals the template's, byte for byte");
}

#[test]
fn a_changed_quantity_would_show() {
    // Positive control: the template's cap, rendered with another leaf, differs.
    let x = instance::symbolic(W, DEPTH);
    let t = instance::instance(&x, W, DEPTH);
    let cap = t.iter().find(|(tag, _)| *tag == Tag::Range(Check::Cap(0))).unwrap();
    let air = air_renderings();
    let mut other = render(cap.1);
    other = other.replace("C_note", "V_min");
    assert_ne!(air[&Tag::Range(Check::Cap(0))], other);
}

fn smt_dir() -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("smt")
}

#[test]
fn the_checked_in_smt_problems_are_the_generator_s_byte_for_byte() {
    use p01_vjs::smt::{emit, Options};
    for (file, o) in [("value-template-w40.smt2", Options::production()), ("value-template-w4.smt2", Options::small())] {
        let on_disk = std::fs::read_to_string(smt_dir().join(file)).unwrap_or_else(|e| panic!("{file}: {e}"));
        assert!(on_disk == emit(&o), "{file} differs from the generator's output");
    }
}
