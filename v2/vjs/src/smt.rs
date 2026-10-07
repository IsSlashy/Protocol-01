//! The SMT-LIB emitter of the value template (feature `std`;
//! SPEC-DELTA-V2-VALUE 11 item 2 (b), SPEC-DELTA-SUBSCRIPTIONS 2.13).
//!
//! The constraints are `instance::instance` on symbolic leaves (`sym.rs`).
//! Each field equation E = 0 over F_p (p = 2^64 - 2^32 + 1) is written over
//! the integers with the modulus explicit: E = k p for a fresh integer k, every
//! field leaf an integer in [0, p). The problem is then linear:
//!
//! - a bit, a zero flag and kind take the values {0, 1}, and okind {0, 1, 2}:
//!   the root sets of b (b - 1) and o (o - 1)(o - 2) over the field F_p (a
//!   polynomial of degree d over a field has at most d roots; p is prime).
//!   Those constraints are discharged by these domains. rb takes {0, 1, 2}, the
//!   roots of rb (rb - 1)(rb - 2); its own constraint rb (rb - 1)(rb - 2 [okind
//!   = 2]) stays, split over rb and okind (decision 92: rb 2 for an envelope);
//! - a constraint that multiplies a flag or an okind by another leaf is split
//!   over the flag's values, each branch linear;
//! - a booleanity on an expression (the Merkle direction idx_l - 2 idx_(l+1))
//!   is e = d + k p with d in {0, 1}.
//!
//! Hypotheses on the public inputs: v_out, fee, C_note, V_min, B_exit and
//! B_dep below 2^W; the slots t_lo, t_hi and each t_exp below 2^T. The
//! properties, negated (the solver must answer unsat): integer balance, every
//! output 0 or in [V_min, C_note], delta below V_min, idx below B_exit (and
//! below B_dep for a deposit note), the two time branches, and the authority
//! of the claim, take-back, refund and draw branches.
//!
//! A variant removes one constraint (a booleanity: the leaf becomes a field
//! element, and a flag or an okind is then split over a wider finite set) and
//! asks for a model: `sat` is a counterexample to a property.

use std::collections::BTreeMap;
use std::format;
use std::string::{String, ToString};
use std::vec;
use std::vec::Vec;

use crate::instance::{self, Tag};
use crate::sym::{self, Linear};
use p01_ext3::MODULUS;

/// What a leaf ranges over.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Domain {
    /// [0, p).
    Field,
    /// [0, 2^bits).
    Below(u32),
    /// A finite set; the leaf is split over it where it multiplies another leaf.
    Set(Vec<u64>),
}

/// The flags, split over their values.
pub fn is_flag(name: &str) -> bool {
    matches!(name, "z1" | "z2" | "kind1" | "kind2" | "rb1" | "rb2" | "okind1" | "okind2" | "okout1" | "okout2")
}

fn is_okind(name: &str) -> bool {
    name.starts_with("okind") || name.starts_with("okout")
}

/// The wider set a removed flag or okind constraint lets the leaf take.
pub const WIDE_FLAG: [u64; 6] = [0, 1, 2, 3, MODULUS - 1, MODULUS.div_ceil(2)];

/// The emitter's configuration.
#[derive(Clone, Debug)]
pub struct Options {
    pub w_bits: usize,
    pub depth: usize,
    pub slot_bits: u32,
    /// The constraint left out (a variant), if any.
    pub removed: Option<Tag>,
}

impl Options {
    pub fn production() -> Self {
        Options { w_bits: 40, depth: 22, slot_bits: 63, removed: None }
    }
    pub fn small() -> Self {
        Options { w_bits: 4, depth: 3, slot_bits: 6, removed: None }
    }
}

fn domain_of(name: &str, o: &Options) -> Domain {
    let removed_leaf = removed_leaf(o);
    if removed_leaf.as_deref() == Some(name) {
        return if is_flag(name) { Domain::Set(WIDE_FLAG.to_vec()) } else { Domain::Field };
    }
    if name.starts_with("b.") {
        return Domain::Set(vec![0, 1]);
    }
    if is_okind(name) || name == "rb1" || name == "rb2" {
        return Domain::Set(vec![0, 1, 2]);
    }
    if is_flag(name) {
        return Domain::Set(vec![0, 1]);
    }
    match name {
        "v_out" | "fee" | "C_note" | "V_min" | "B_exit" | "B_dep" => Domain::Below(o.w_bits as u32),
        "t_lo" | "t_hi" | "t_exp1" | "t_exp2" => Domain::Below(o.slot_bits),
        _ => Domain::Field,
    }
}

/// The leaf a removed booleanity or okind constraint frees.
fn removed_leaf(o: &Options) -> Option<String> {
    use instance::names;
    Some(match o.removed? {
        Tag::Bit(c, b) => names::bit(c, b as usize),
        Tag::Kind(i) => format!("kind{}", i + 1),
        Tag::Rb(i) => format!("rb{}", i + 1),
        Tag::Okind(i) => format!("okind{}", i + 1),
        Tag::Zero(j) => format!("z{}", j + 1),
        Tag::OkindOut(j) => format!("okout{}", j + 1),
        _ => return None,
    })
}

/// A constraint whose leaf's domain replaces it (root sets over F_p).
fn discharged_by_domain(t: Tag) -> bool {
    matches!(t, Tag::Bit(..) | Tag::Kind(_) | Tag::Okind(_) | Tag::Zero(_) | Tag::OkindOut(_))
}

fn int(c: i128) -> String {
    if c < 0 {
        format!("(- {})", -c)
    } else {
        c.to_string()
    }
}

/// The symmetric representative of a field constant.
fn signed(c: u64) -> i128 {
    if c > MODULUS / 2 {
        c as i128 - MODULUS as i128
    } else {
        c as i128
    }
}

fn lin_term(l: &Linear) -> String {
    let mut parts: Vec<String> = Vec::new();
    for (name, c) in &l.terms {
        let s = signed(*c);
        parts.push(if s == 1 { name.clone() } else { format!("(* {} {name})", int(s)) });
    }
    if l.constant != 0 || parts.is_empty() {
        parts.push(int(signed(l.constant)));
    }
    if parts.len() == 1 {
        parts.pop().unwrap()
    } else {
        format!("(+ {})", parts.join(" "))
    }
}

/// The whole problem as SMT-LIB 2 text.
pub fn emit(o: &Options) -> String {
    let x = instance::symbolic(o.w_bits, o.depth);
    let cs = instance::instance(&x, o.w_bits, o.depth);
    let mut decls: BTreeMap<String, Domain> = BTreeMap::new();
    let mut body: Vec<String> = Vec::new();
    let mut k = 0usize;
    let p = MODULUS.to_string();
    for (tag, e) in cs.iter() {
        let mut ls = Vec::new();
        sym::leaves(*e, &mut ls);
        for l in &ls {
            decls.entry(l.clone()).or_insert_with(|| domain_of(l, o));
        }
        if Some(*tag) == o.removed {
            body.push(format!("; removed: {tag:?}"));
            continue;
        }
        if discharged_by_domain(*tag) {
            continue;
        }
        let tag_s = format!("{tag:?}");
        if let Tag::Dir(..) = tag {
            // boolean(e) with e = idx_l - 2 idx_(l+1): e = d + k p, d in {0, 1}.
            let sym::Node::Mul(a, _) = e.node() else { panic!("a booleanity is e (e - 1)") };
            let lin = sym::linear(a, &BTreeMap::new()).expect("the direction is linear");
            let (d, kk) = (format!("d{k}"), format!("k{k}"));
            body.push(format!("; {tag_s}"));
            body.push(format!("(declare-const {d} Int) (assert (or (= {d} 0) (= {d} 1)))"));
            body.push(format!("(declare-const {kk} Int) (assert (= {} (+ {d} (* {kk} {p}))))", lin_term(&lin)));
            k += 1;
            continue;
        }
        // Split over the flags this constraint reads.
        let flags: Vec<String> = ls.iter().filter(|l| is_flag(l)).cloned().collect();
        let doms: Vec<Vec<u64>> = flags
            .iter()
            .map(|fl| match domain_of(fl, o) {
                Domain::Set(v) => v,
                _ => unreachable!(),
            })
            .collect();
        let kk = format!("k{k}");
        body.push(format!("; {tag_s}"));
        body.push(format!("(declare-const {kk} Int)"));
        let mut idx = vec![0usize; flags.len()];
        loop {
            let mut subst = BTreeMap::new();
            let mut guard = Vec::new();
            for (n, fl) in flags.iter().enumerate() {
                let v = doms[n][idx[n]];
                subst.insert(fl.clone(), v);
                guard.push(format!("(= {fl} {v})"));
            }
            let lin = sym::linear(*e, &subst).unwrap_or_else(|| panic!("{tag_s}: not linear once the flags are fixed"));
            let eq = format!("(= {} (* {kk} {p}))", lin_term(&lin));
            body.push(if guard.is_empty() { format!("(assert {eq})") } else { format!("(assert (=> (and {}) {eq}))", guard.join(" ")) });
            // next assignment
            let mut n = 0;
            loop {
                if n == flags.len() {
                    break;
                }
                idx[n] += 1;
                if idx[n] < doms[n].len() {
                    break;
                }
                idx[n] = 0;
                n += 1;
            }
            if n == flags.len() {
                break;
            }
        }
        k += 1;
    }
    let mut out = String::new();
    out.push_str(&format!(
        "; p01-vjs value template, W = {}, path depth {}, slots below 2^{}; generated by p01_vjs::smt::emit\n",
        o.w_bits, o.depth, o.slot_bits
    ));
    out.push_str(&format!("; variant: {}\n", match o.removed { Some(t) => format!("{t:?} removed"), None => "none".into() }));
    out.push_str("(set-logic QF_LIA)\n");
    for (name, d) in &decls {
        out.push_str(&format!("(declare-const {name} Int)"));
        match d {
            Domain::Field => out.push_str(&format!(" (assert (and (<= 0 {name}) (< {name} {p})))\n")),
            Domain::Below(b) => out.push_str(&format!(" (assert (and (<= 0 {name}) (< {name} {})))\n", 1u128 << b)),
            Domain::Set(v) => {
                let alts: Vec<String> = v.iter().map(|c| format!("(= {name} {c})")).collect();
                out.push_str(&format!(" (assert (or {}))\n", alts.join(" ")));
            }
        }
    }
    for line in body {
        out.push_str(&line);
        out.push('\n');
    }
    out.push_str(&properties(o));
    out.push_str("(check-sat)\n");
    out
}

fn properties(o: &Options) -> String {
    let g = instance::grace_for(o.w_bits);
    let mut p: Vec<String> = Vec::new();
    p.push("(= (+ v1 v2) (+ w1 w2 v_out fee delta))".into());
    for j in 1..=2 {
        p.push(format!("(or (= w{j} 0) (and (<= V_min w{j}) (<= w{j} C_note)))"));
    }
    p.push("(< delta V_min)".into());
    for i in 1..=2 {
        p.push(format!("(< idx{i}.0 B_exit)"));
        p.push(format!("(=> (not (= kind{i} 0)) (< idx{i}.0 B_dep))"));
        p.push(format!("(=> (and (not (= okind{i} 0)) (= rb{i} 0)) (> t_exp{i} t_hi))"));
        p.push(format!("(=> (and (not (= okind{i} 0)) (= rb{i} 1)) (>= t_lo t_exp{i}))"));
        p.push(format!("(=> (and (not (= okind{i} 0)) (= rb{i} 2)) (>= t_lo (+ t_exp{i} {g})))"));
        p.push(format!("(=> (= rb{i} 2) (= okind{i} 2))"));
        let eq = |a: &str, b: &str, n: usize| (0..n).map(|k| format!("(= {a}{i}.{k} {b}.{k})")).collect::<Vec<_>>().join(" ");
        p.push(format!("(=> (and (= okind{i} 2) (not (= rb{i} 1))) (and {}))", eq("pk", &format!("T1_{i}"), 4)));
        p.push(format!("(=> (and (= okind{i} 1) (= rb{i} 1)) (and {}))", eq("o_ref", &format!("T1_{i}"), 4)));
        p.push(format!("(=> (and (= okind{i} 2) (= rb{i} 1)) (and {} (= pk{i}.4 PK.4)))", eq("o_ref", "PK", 4)));
        p.push(format!("(=> (and (= okind{i} 1) (= rb{i} 0)) (and {}))", eq("pk", "PK", 5)));
    }
    let _ = o;
    format!("; the properties, negated\n(assert (not (and\n  {}\n)))\n", p.join("\n  "))
}

/// The variants: every constraint of the template, removed one at a time.
pub fn variants(o: &Options) -> Vec<Tag> {
    let x = instance::symbolic(o.w_bits, o.depth);
    instance::instance(&x, o.w_bits, o.depth).into_iter().map(|(t, _)| t).collect()
}
