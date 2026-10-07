//! The value template as one list of constraints (feature `std`), for any
//! [`Fe`], at any range width W and path depth: SPEC-DELTA-V2-VALUE 11 item 2
//! (range decompositions, cap, output minimum with its zero flag, abandon
//! term, balance, maturity comparisons), with the time logic and the authority
//! selection of the address-bound and envelope branches (SPEC-DELTA-
//! SUBSCRIPTIONS 2.13).
//!
//! Each constraint has the form of the AIR constraint it stands for, built by
//! the same functions (`template.rs`): a range check is an accumulator chain
//! (the AIR's RACC recurrence over one slot, `accumulate`), its bits, and the
//! compare acc = Q (the AIR's Range event); the balance is the AIR's chain of
//! BAL values; the index is the AIR's halving chain along the Merkle path.
//! `tests/template_source.rs` renders the AIR's own forms at their rows and
//! holds them to these, byte for byte; the W = 4 enumeration and the SMT-LIB
//! of `smt.rs` are built from this list.

use std::format;
use std::string::String;
use std::vec;
use std::vec::Vec;

use crate::fe::Fe;
use crate::template::{self as tpl, QInputs, Quantity};

/// A range check of the VJS (16 of them, as `trace::range_schedule` finds).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Check {
    In(u8),
    Maturity(u8),
    Deposit(u8),
    Time(u8),
    Out(u8),
    Cap(u8),
    Min(u8),
    Delta,
    Abandon,
}

pub const CHECKS: [Check; 16] = [
    Check::In(0),
    Check::In(1),
    Check::Maturity(0),
    Check::Maturity(1),
    Check::Deposit(0),
    Check::Deposit(1),
    Check::Time(0),
    Check::Time(1),
    Check::Out(0),
    Check::Out(1),
    Check::Cap(0),
    Check::Cap(1),
    Check::Min(0),
    Check::Min(1),
    Check::Delta,
    Check::Abandon,
];

impl Check {
    pub fn quantity(self) -> Quantity {
        match self {
            Check::In(_) => Quantity::InputValue,
            Check::Maturity(_) => Quantity::Maturity,
            Check::Deposit(_) => Quantity::DepositMaturity,
            Check::Time(_) => Quantity::Time,
            Check::Out(_) => Quantity::OutputValue,
            Check::Cap(_) => Quantity::Cap,
            Check::Min(_) => Quantity::OutputMinimum,
            Check::Delta => Quantity::Delta,
            Check::Abandon => Quantity::Abandon,
        }
    }
    pub fn name(self) -> String {
        match self {
            Check::In(i) => format!("in{}", i + 1),
            Check::Maturity(i) => format!("mat{}", i + 1),
            Check::Deposit(i) => format!("dep{}", i + 1),
            Check::Time(i) => format!("time{}", i + 1),
            Check::Out(j) => format!("out{}", j + 1),
            Check::Cap(j) => format!("cap{}", j + 1),
            Check::Min(j) => format!("min{}", j + 1),
            Check::Delta => "delta".into(),
            Check::Abandon => "abandon".into(),
        }
    }
    pub fn index(self) -> usize {
        CHECKS.iter().position(|c| *c == self).unwrap()
    }
}

/// One constraint of the template, by what it stands for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Tag {
    /// Digit 0 of check c starts its accumulator (the AIR's reset at the link into the slot).
    AccStart(Check),
    /// acc_(j+1) = 4 acc_j + digit_(j+1) (the AIR's RACC recurrence).
    AccStep(Check, u8),
    /// Bit b of check c is boolean.
    Bit(Check, u8),
    /// acc = Q (the AIR's Range event).
    Range(Check),
    Kind(u8),
    Rb(u8),
    Okind(u8),
    RbWithOkind(u8),
    KindWithOkind(u8),
    Zero(u8),
    ZeroOnZero(u8),
    OkindOut(u8),
    /// The balance chain: 0 is bal_0 = 0, 1..=5 the steps, 6 the final equality.
    Bal(u8),
    /// dir_l = idx_l - 2 idx_(l+1) is boolean (input i, level l).
    Dir(u8, u8),
    /// idx_depth = 0 after the last halving.
    IdxEnd(u8),
    ClaimOrTakeBack(u8, u8),
    Claim4(u8),
    RefundOrDraw(u8, u8),
}

/// The template's variables. Range check c has its accumulator chain `acc[c]`
/// (W/2 values: acc_j after digit j) and its bits `bits[c]` (W).
#[derive(Clone, Debug)]
pub struct Vars<F> {
    pub v: [F; 2],
    pub w: [F; 2],
    pub delta: F,
    pub z: [F; 2],
    pub okout: [F; 2],
    pub kind: [F; 2],
    pub okind: [F; 2],
    pub rb: [F; 2],
    pub t_exp: [F; 2],
    /// idx_0 .. idx_depth of each input (idx_0 = idx).
    pub idx: [Vec<F>; 2],
    pub t1: [[F; 4]; 2],
    pub pk: [[F; 5]; 2],
    pub o_ref: [[F; 4]; 2],
    /// bal_0 .. bal_5.
    pub bal: [F; 6],
    pub acc: Vec<Vec<F>>,
    pub bits: Vec<Vec<F>>,
    pub v_out: F,
    pub fee: F,
    pub c_note: F,
    pub v_min: F,
    pub b_exit: F,
    pub b_dep: F,
    pub t_lo: F,
    pub t_hi: F,
    pub pk_pub: [F; 5],
    /// G of the grace take-back (decision 92): [`grace_for`] of the width.
    pub grace: F,
}

/// G at a range width: the AIR's [`tpl::GRACE_SLOTS`] at W = 40; 2 slots at the small widths of the exhaustive
/// enumeration and the small SMT problems, so that every time branch is reachable there.
pub fn grace_for(w_bits: usize) -> u64 {
    if w_bits as u32 == tpl::W_AIR { tpl::GRACE_SLOTS } else { 2 }
}

impl<F: Fe> Vars<F> {
    /// The inputs of check c's quantity, as the AIR holds them at its link.
    pub fn q_inputs(&self, c: Check) -> QInputs<F> {
        let z = F::zero();
        let mut q = QInputs {
            value: z,
            idx: z,
            kind: z,
            okind: z,
            rb: z,
            t_exp: z,
            zero_flag: z,
            delta: z,
            b_exit: self.b_exit,
            b_dep: self.b_dep,
            t_lo: self.t_lo,
            t_hi: self.t_hi,
            c_note: self.c_note,
            v_min: self.v_min,
            grace: self.grace,
        };
        let input = |q: &mut QInputs<F>, i: usize| {
            q.value = self.v[i];
            q.idx = self.idx[i][0];
            q.kind = self.kind[i];
            q.okind = self.okind[i];
            q.rb = self.rb[i];
            q.t_exp = self.t_exp[i];
        };
        let output = |q: &mut QInputs<F>, j: usize| {
            q.value = self.w[j];
            q.kind = self.z[j];
            q.zero_flag = self.z[j];
            q.okind = self.okout[j];
            q.idx = self.delta;
            q.delta = self.delta;
        };
        match c {
            Check::In(i) | Check::Maturity(i) | Check::Deposit(i) | Check::Time(i) => input(&mut q, i as usize),
            Check::Out(j) | Check::Cap(j) | Check::Min(j) => output(&mut q, j as usize),
            Check::Delta | Check::Abandon => output(&mut q, 1),
        }
        q
    }
}

/// Every constraint of the template (each must be 0), at range width `w_bits`
/// (even) and path depth `depth`.
pub fn instance<F: Fe>(x: &Vars<F>, w_bits: usize, depth: usize) -> Vec<(Tag, F)> {
    let mut out = vec![];
    instance_into(x, w_bits, depth, &mut out);
    out
}

/// [`instance`] into a buffer the caller reuses (the enumeration calls it
/// millions of times).
pub fn instance_into<F: Fe>(x: &Vars<F>, w_bits: usize, depth: usize, out: &mut Vec<(Tag, F)>) {
    assert!(w_bits.is_multiple_of(2));
    out.clear();
    let digits = w_bits / 2;
    for c in CHECKS {
        let ci = c.index();
        let (acc, bits) = (&x.acc[ci], &x.bits[ci]);
        assert_eq!((acc.len(), bits.len()), (digits, w_bits));
        out.push((Tag::AccStart(c), acc[0] - tpl::accumulate(F::zero(), bits[0], bits[1])));
        for j in 1..digits {
            out.push((Tag::AccStep(c, j as u8), acc[j] - tpl::accumulate(acc[j - 1], bits[2 * j], bits[2 * j + 1])));
        }
        for (b, bit) in bits.iter().enumerate() {
            out.push((Tag::Bit(c, b as u8), tpl::boolean(*bit)));
        }
        out.push((Tag::Range(c), acc[digits - 1] - tpl::quantity(c.quantity(), &x.q_inputs(c))));
    }
    for i in 0..2 {
        let iu = i as u8;
        out.push((Tag::Kind(iu), tpl::boolean(x.kind[i])));
        out.push((Tag::Rb(iu), tpl::rb_domain(x.rb[i], x.okind[i])));
        out.push((Tag::Okind(iu), tpl::okind_domain(x.okind[i])));
        out.push((Tag::RbWithOkind(iu), tpl::rb_only_with_okind(x.rb[i], x.okind[i])));
        out.push((Tag::KindWithOkind(iu), tpl::kind_only_with_okind0(x.kind[i], x.okind[i])));
        for l in 0..depth {
            let d = x.idx[i][l] - F::cst(2) * x.idx[i][l + 1];
            out.push((Tag::Dir(iu, l as u8), tpl::boolean(d)));
        }
        out.push((Tag::IdxEnd(iu), x.idx[i][depth]));
        for k in 0..4 {
            out.push((
                Tag::ClaimOrTakeBack(iu, k as u8),
                tpl::claim_or_take_back(x.okind[i], x.rb[i], x.pk[i][k], x.pk_pub[k], x.t1[i][k]),
            ));
        }
        out.push((Tag::Claim4(iu), tpl::claim_only(x.okind[i], x.rb[i], x.pk[i][4], x.pk_pub[4])));
        for k in 0..4 {
            out.push((Tag::RefundOrDraw(iu, k as u8), tpl::refund_or_draw(x.okind[i], x.rb[i], x.o_ref[i][k], x.t1[i][k], x.pk_pub[k])));
        }
    }
    for j in 0..2 {
        let ju = j as u8;
        out.push((Tag::Zero(ju), tpl::boolean(x.z[j])));
        out.push((Tag::ZeroOnZero(ju), tpl::zero_flag_on_zero(x.z[j], x.w[j])));
        out.push((Tag::OkindOut(ju), tpl::okind_domain(x.okout[j])));
    }
    // The balance chain, in the order of the AIR's events.
    let b = &x.bal;
    out.push((Tag::Bal(0), b[0]));
    out.push((Tag::Bal(1), b[1] - tpl::balance_add(b[0], x.v[0])));
    out.push((Tag::Bal(2), b[2] - tpl::balance_add(b[1], x.v[1])));
    out.push((Tag::Bal(3), b[3] - tpl::balance_sub(b[2], x.w[0])));
    out.push((Tag::Bal(4), b[4] - tpl::balance_sub(b[3], x.w[1])));
    out.push((Tag::Bal(5), b[5] - tpl::balance_sub(b[4], x.delta)));
    out.push((Tag::Bal(6), tpl::balance_final(b[5], x.v_out, x.fee)));
}

/// The leaf names of the symbolic instance (`sym.rs`), one per variable.
pub mod names {
    use super::*;

    pub fn acc(c: Check, j: usize) -> String {
        format!("acc.{}.{}", c.name(), j)
    }
    pub fn bit(c: Check, b: usize) -> String {
        format!("b.{}.{}", c.name(), b)
    }
    pub fn idx(i: usize, l: usize) -> String {
        format!("idx{}.{}", i + 1, l)
    }
    pub fn bal(k: usize) -> String {
        format!("bal{k}")
    }
}

#[cfg(feature = "std")]
pub fn symbolic(w_bits: usize, depth: usize) -> Vars<crate::sym::Sym> {
    use crate::sym::Sym;
    let l = |s: &str| Sym::leaf(s);
    let two = |p: &str| [l(&format!("{p}1")), l(&format!("{p}2"))];
    Vars {
        v: two("v"),
        w: two("w"),
        delta: l("delta"),
        z: two("z"),
        okout: two("okout"),
        kind: two("kind"),
        okind: two("okind"),
        rb: two("rb"),
        t_exp: two("t_exp"),
        idx: core::array::from_fn(|i| (0..=depth).map(|k| l(&names::idx(i, k))).collect()),
        t1: core::array::from_fn(|i| core::array::from_fn(|k| l(&format!("T1_{}.{k}", i + 1)))),
        pk: core::array::from_fn(|i| core::array::from_fn(|k| l(&format!("pk{}.{k}", i + 1)))),
        o_ref: core::array::from_fn(|i| core::array::from_fn(|k| l(&format!("o_ref{}.{k}", i + 1)))),
        bal: core::array::from_fn(|k| l(&names::bal(k))),
        acc: CHECKS.iter().map(|c| (0..w_bits / 2).map(|j| l(&names::acc(*c, j))).collect()).collect(),
        bits: CHECKS.iter().map(|c| (0..w_bits).map(|b| l(&names::bit(*c, b))).collect()).collect(),
        v_out: l("v_out"),
        fee: l("fee"),
        c_note: l("C_note"),
        v_min: l("V_min"),
        b_exit: l("B_exit"),
        b_dep: l("B_dep"),
        t_lo: l("t_lo"),
        t_hi: l("t_hi"),
        pk_pub: core::array::from_fn(|k| l(&format!("PK.{k}"))),
        grace: Sym::cst(grace_for(w_bits)),
    }
}
