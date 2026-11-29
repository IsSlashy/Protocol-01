//! Theorem A: the VJS AIR imposes exactly the relation of `native::check`,
//! with Poseidon2 as an uninterpreted permutation.
//!
//! The AIR's own constraint code (`constraints::transition_values`,
//! `constraints::events`, `constraints::eval_form`) runs here on symbolic
//! polynomials over F_p whose atoms are named trace cells, public inputs and
//! applications P_k(args) of the permutation. For each of the 144 flag cases
//! (6 per input: (kind, okind, rb) in (0,0,0), (1,0,0), (0,1,0), (0,1,1),
//! (0,2,0), (0,2,1); 2 per output: z' in {0, 1}), the test walks the 121 links
//! of the witness and eliminates every cell a constraint determines:
//!
//! - a constraint c·t + rest with c a non-zero constant and t a cell of the
//!   row after the link that nothing has read yet sets t = -rest / c (on every
//!   satisfying trace); the cells no constraint determines are the free
//!   parameters (sk, beta, rho, psi, r, the values, the siblings...);
//! - what is left are facts on the parameters. The facts of each case are
//!   compared, as polynomials up to a constant factor (and the range
//!   quantities exactly), with the clauses of `native::check` computed by
//!   `Spec`, a generic copy of `native.rs` that the differential test holds to
//!   the library's hash and to `native.rs` on random inputs.
//!
//! Equal fact sets mean the satisfying traces are, up to the free parameters,
//! the witnesses of the native relation: no hash input, owner, authority,
//! nullifier, commitment, membership or value clause is missing (soundness),
//! and none is added (completeness). Four lemmas carry the rows between two
//! links: L1 the round constraints of rows 0..30 set row 31 to the
//! permutation of row 0 plus its block (with `tests/p2_rows.rs`, that
//! permutation is `p01_poseidon2::permutation::permute`); L2 a Range event
//! reads a 40-bit value (the digit chain of its slot); L3 a carried column
//! keeps its value inside a slot and the path selector is 0 off the links;
//! L4 at a Merkle level, (1 - b)(L_k - c_k) = 0 and b(L_(4+k) - c_k) = 0 with b
//! a bit are L_k = (1 - b)c_k + b sib_k and L_(4+k) = (1 - b)sib_k + b c_k.
//! The case split is complete: `the_flag_cases_are_every_solution`.
//!
//! What this does not cover: Poseidon2 itself (collision resistance is an
//! assumption of the protocol), the composition polynomial and its zerofiers
//! (`tests/theorem_h.rs`, `tests/equivalence.rs`), and the value properties
//! the clauses imply (the SMT proof of the value template, `smt/`).

use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::ops::{Add, Mul, Neg, Sub};

use p01_compact_v2::{Ext, Felt, MODULUS}; // T7 merge: V61 (was p01_ext3::{Ext3, ..}; Ext is F_p^4)
use p01_poseidon2::hash::DOMAIN_TAG;
use p01_poseidon2::permutation::permute;
use p01_vjs::air::trace_generator;
use p01_vjs::constraints::{
    eval_form, events, periodic_at_row, transition_values, Form, Periodic, C_BIT0, C_BIT1, C_CARRY,
    C_PATH_STATE, C_RANGE_ACC, C_ROUND, NUM_TRANSITION,
};
use p01_vjs::fe::{Fe, INV2};
use p01_vjs::layout::*;
use p01_vjs::native::{self, pi, D4};
use p01_vjs::p2::{self, dom, row_kind, round_constant, RowKind, IV_MERKLE};

// ---- polynomials over F_p in named atoms -----------------------------------------------

type V = u32;

/// A monomial: (atom, exponent) pairs sorted by atom.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Debug, Default)]
struct Mono(Vec<(V, u32)>);

/// A polynomial: (monomial, canonical coefficient) pairs sorted by monomial, no zero coefficient.
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Debug, Default)]
struct Poly(Vec<(Mono, u64)>);

fn fe(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

impl Mono {
    fn mul(&self, o: &Mono) -> Mono {
        let (a, b) = (&self.0, &o.0);
        let mut out = Vec::with_capacity(a.len() + b.len());
        let (mut i, mut j) = (0, 0);
        while i < a.len() && j < b.len() {
            match a[i].0.cmp(&b[j].0) {
                Ordering::Less => {
                    out.push(a[i]);
                    i += 1;
                }
                Ordering::Greater => {
                    out.push(b[j]);
                    j += 1;
                }
                Ordering::Equal => {
                    out.push((a[i].0, a[i].1 + b[j].1));
                    i += 1;
                    j += 1;
                }
            }
        }
        out.extend_from_slice(&a[i..]);
        out.extend_from_slice(&b[j..]);
        Mono(out)
    }
    fn exp_of(&self, v: V) -> u32 {
        self.0.iter().find(|x| x.0 == v).map_or(0, |x| x.1)
    }
    fn without(&self, v: V) -> Mono {
        Mono(self.0.iter().copied().filter(|x| x.0 != v).collect())
    }
}

impl Poly {
    fn zero() -> Poly {
        Poly(Vec::new())
    }
    fn constant(c: Felt) -> Poly {
        if c.is_zero() {
            Poly::zero()
        } else {
            Poly(vec![(Mono::default(), c.as_u64())])
        }
    }
    fn var(v: V) -> Poly {
        Poly(vec![(Mono(vec![(v, 1)]), 1)])
    }
    fn is_zero(&self) -> bool {
        self.0.is_empty()
    }
    fn as_const(&self) -> Option<Felt> {
        match self.0.as_slice() {
            [] => Some(Felt::ZERO),
            [(m, c)] if m.0.is_empty() => Some(fe(*c)),
            _ => None,
        }
    }
    fn plus(&self, o: &Poly) -> Poly {
        let (a, b) = (&self.0, &o.0);
        let mut out = Vec::with_capacity(a.len() + b.len());
        let (mut i, mut j) = (0, 0);
        while i < a.len() && j < b.len() {
            match a[i].0.cmp(&b[j].0) {
                Ordering::Less => {
                    out.push(a[i].clone());
                    i += 1;
                }
                Ordering::Greater => {
                    out.push(b[j].clone());
                    j += 1;
                }
                Ordering::Equal => {
                    let c = fe(a[i].1) + fe(b[j].1);
                    if !c.is_zero() {
                        out.push((a[i].0.clone(), c.as_u64()));
                    }
                    i += 1;
                    j += 1;
                }
            }
        }
        out.extend(a[i..].iter().cloned());
        out.extend(b[j..].iter().cloned());
        Poly(out)
    }
    fn scale(&self, c: Felt) -> Poly {
        if c.is_zero() {
            return Poly::zero();
        }
        Poly(self.0.iter().map(|(m, x)| (m.clone(), (fe(*x) * c).as_u64())).collect())
    }
    fn minus(&self, o: &Poly) -> Poly {
        self.plus(&o.scale(-Felt::ONE))
    }
    fn times(&self, o: &Poly) -> Poly {
        if self.is_zero() || o.is_zero() {
            return Poly::zero();
        }
        let mut acc: BTreeMap<Mono, Felt> = BTreeMap::new();
        for (ma, ca) in &self.0 {
            for (mb, cb) in &o.0 {
                let e = acc.entry(ma.mul(mb)).or_insert(Felt::ZERO);
                *e += fe(*ca) * fe(*cb);
            }
        }
        Poly(acc.into_iter().filter(|(_, c)| !c.is_zero()).map(|(m, c)| (m, c.as_u64())).collect())
    }
    fn contains(&self, v: V) -> bool {
        self.0.iter().any(|(m, _)| m.exp_of(v) > 0)
    }
    fn subst(&self, v: V, e: &Poly) -> Poly {
        if !self.contains(v) {
            return self.clone();
        }
        let mut pows = vec![Poly::constant(Felt::ONE)];
        let mut out = Poly::zero();
        for (m, c) in &self.0 {
            let k = m.exp_of(v) as usize;
            while pows.len() <= k {
                let n = pows.last().unwrap().times(e);
                pows.push(n);
            }
            out = out.plus(&Poly(vec![(m.without(v), *c)]).times(&pows[k]));
        }
        out
    }
    /// self = c·v + rest with c a non-zero constant and v absent from rest: -rest / c.
    fn solve(&self, v: V) -> Option<Poly> {
        let mut coef = None;
        let mut rest = Vec::new();
        for (m, c) in &self.0 {
            match m.exp_of(v) {
                0 => rest.push((m.clone(), *c)),
                1 if m.0.len() == 1 => coef = Some(fe(*c)),
                _ => return None,
            }
        }
        let c = coef?;
        Some(Poly(rest).scale(-c.inv().expect("non-zero")))
    }
    /// The polynomial divided by the coefficient of its largest monomial.
    fn monic(&self) -> Poly {
        match self.0.last() {
            None => Poly::zero(),
            Some((_, c)) => self.scale(fe(*c).inv().expect("non-zero")),
        }
    }
    /// Reduced modulo v^2 - v (v a bit).
    fn reduce_bit(&self, v: V) -> Poly {
        let mut acc: BTreeMap<Mono, Felt> = BTreeMap::new();
        for (m, c) in &self.0 {
            let m = Mono(m.0.iter().map(|&(x, e)| if x == v { (x, 1) } else { (x, e) }).collect());
            let e = acc.entry(m).or_insert(Felt::ZERO);
            *e += fe(*c);
        }
        Poly(acc.into_iter().filter(|(_, c)| !c.is_zero()).map(|(m, c)| (m, c.as_u64())).collect())
    }
}

// ---- atoms: named cells and permutation outputs (per thread, reset per case) ---------------

enum Atom {
    Named(String),
    Perm { key: u32, lane: u8 },
}

#[derive(Default)]
struct Table {
    atoms: Vec<Atom>,
    names: HashMap<String, V>,
    perms: HashMap<Vec<Poly>, u32>,
    perm_base: Vec<V>,
}

std::thread_local! {
    static TABLE: RefCell<Table> = RefCell::new(Table::default());
    static ARENA: RefCell<Vec<Poly>> = const { RefCell::new(Vec::new()) };
}

fn reset_table() {
    TABLE.with(|t| *t.borrow_mut() = Table::default());
}

/// The atom of a name (the same atom for the same name).
fn named(name: &str) -> V {
    TABLE.with(|t| {
        let mut t = t.borrow_mut();
        if let Some(&v) = t.names.get(name) {
            return v;
        }
        let v = t.atoms.len() as V;
        t.atoms.push(Atom::Named(name.to_string()));
        t.names.insert(name.to_string(), v);
        v
    })
}

fn nvar(name: &str) -> Poly {
    Poly::var(named(name))
}

/// The 12 output atoms of the permutation of `args` (the same atoms for equal arguments).
fn perm_atoms(args: Vec<Poly>) -> [V; 12] {
    TABLE.with(|t| {
        let mut t = t.borrow_mut();
        let key = match t.perms.get(&args) {
            Some(&k) => k,
            None => {
                let k = t.perm_base.len() as u32;
                let base = t.atoms.len() as V;
                for lane in 0..12u8 {
                    t.atoms.push(Atom::Perm { key: k, lane });
                }
                t.perm_base.push(base);
                t.perms.insert(args, k);
                k
            }
        };
        let base = t.perm_base[key as usize];
        core::array::from_fn(|l| base + l as V)
    })
}

fn atom_name(v: V) -> String {
    TABLE.with(|t| match &t.borrow().atoms[v as usize] {
        Atom::Named(n) => n.clone(),
        Atom::Perm { key, lane } => format!("P{key}[{lane}]"),
    })
}

fn show_coeff(c: u64) -> String {
    if c > MODULUS / 2 {
        format!("-{}", MODULUS - c)
    } else {
        c.to_string()
    }
}

fn render(p: &Poly) -> String {
    if p.is_zero() {
        return "0".into();
    }
    let mut s = String::new();
    for (i, (m, c)) in p.0.iter().enumerate() {
        if i > 0 {
            s.push_str(" + ");
        }
        s.push_str(&show_coeff(*c));
        for &(v, e) in &m.0 {
            s.push('·');
            s.push_str(&atom_name(v));
            if e > 1 {
                s.push_str(&format!("^{e}"));
            }
        }
        if s.len() > 600 {
            s.push_str(" ...");
            break;
        }
    }
    s
}

// ---- the Fe the AIR's code runs on: a handle into a per-thread arena --------------------

#[derive(Clone, Copy, Debug)]
struct X(u32);

fn put(p: Poly) -> X {
    ARENA.with(|a| {
        let mut a = a.borrow_mut();
        a.push(p);
        X((a.len() - 1) as u32)
    })
}

fn get(x: X) -> Poly {
    ARENA.with(|a| a.borrow()[x.0 as usize].clone())
}

fn arena_clear() {
    ARENA.with(|a| a.borrow_mut().clear());
}

fn op2(a: X, b: X, f: impl Fn(&Poly, &Poly) -> Poly) -> X {
    let p = ARENA.with(|ar| {
        let ar = ar.borrow();
        f(&ar[a.0 as usize], &ar[b.0 as usize])
    });
    put(p)
}

impl Add for X {
    type Output = X;
    fn add(self, r: X) -> X {
        op2(self, r, Poly::plus)
    }
}
impl Sub for X {
    type Output = X;
    fn sub(self, r: X) -> X {
        op2(self, r, Poly::minus)
    }
}
impl Mul for X {
    type Output = X;
    fn mul(self, r: X) -> X {
        op2(self, r, Poly::times)
    }
}
impl Neg for X {
    type Output = X;
    fn neg(self) -> X {
        let p = get(self).scale(-Felt::ONE);
        put(p)
    }
}
impl Fe for X {
    fn cst(v: u64) -> Self {
        put(Poly::constant(fe(v)))
    }
    fn felt(v: Felt) -> Self {
        put(Poly::constant(v))
    }
    fn weigh(self, _alpha: Ext) -> Ext {
        unreachable!("a symbolic value is never weighed")
    }
}

// ---- the specification: native.rs over any algebra with a permutation ---------------------

trait Alg: Fe {
    fn perm(s: [Self; 12]) -> [Self; 12];
}

impl Alg for Felt {
    fn perm(s: [Felt; 12]) -> [Felt; 12] {
        let mut u = s.map(|x| x.as_u64());
        permute(&mut u);
        u.map(Felt::from_u64_reduced)
    }
}

impl Alg for X {
    fn perm(s: [X; 12]) -> [X; 12] {
        let args: Vec<Poly> = s.iter().map(|x| get(*x)).collect();
        perm_atoms(args).map(|v| put(Poly::var(v)))
    }
}

/// p01_poseidon2's sponge: IV [DOMAIN_TAG, domain, len, 1] in the capacity, blocks of 8
/// added to the rate then permuted, the last block the remainder, the pad felt 1, zeros.
fn sponge<A: Alg>(domain: u64, m: &[A]) -> [A; 4] {
    let mut s = [A::zero(); 12];
    for (k, iv) in [DOMAIN_TAG, domain, m.len() as u64, 1].into_iter().enumerate() {
        s[8 + k] = A::cst(iv);
    }
    let full = m.len() / 8;
    for b in 0..full {
        for i in 0..8 {
            s[i] = s[i] + m[8 * b + i];
        }
        s = A::perm(s);
    }
    let rem = &m[8 * full..];
    let mut last = [A::zero(); 8];
    last[..rem.len()].copy_from_slice(rem);
    last[rem.len()] = A::one();
    for i in 0..8 {
        s[i] = s[i] + last[i];
    }
    s = A::perm(s);
    [s[0], s[1], s[2], s[3]]
}

/// p01_poseidon2's Merkle node: one permutation of [left, right, IV_MERKLE].
fn compress<A: Alg>(left: &[A; 4], right: &[A; 4]) -> [A; 4] {
    let mut s = [A::zero(); 12];
    s[..4].copy_from_slice(left);
    s[4..8].copy_from_slice(right);
    for k in 0..4 {
        s[8 + k] = A::cst(IV_MERKLE[k]);
    }
    let s = A::perm(s);
    [s[0], s[1], s[2], s[3]]
}

fn cat<A: Copy>(parts: &[&[A]]) -> Vec<A> {
    parts.iter().flat_map(|p| p.iter().copied()).collect()
}

/// One input of the relation, the flags as integers (the case).
#[derive(Clone, Copy)]
struct SpecIn<A> {
    kind: u64,
    okind: u64,
    v: A,
    d: A,
    beta: [A; 12],
    pk: [A; 5],
    o_ref: [A; 4],
    t_exp: A,
    rho: [A; 4],
    psi: [A; 8],
    r: [A; 8],
    s: [A; 8],
    idx: A,
    bits: [A; DEPTH],
    sib: [[A; 4]; DEPTH],
}

impl<A: Alg> SpecIn<A> {
    fn t1(&self, nk: &[A; 4]) -> [A; 4] {
        sponge(dom::OWNER, &cat(&[nk, &[self.d], &self.beta]))
    }
    fn t2(&self) -> [A; 4] {
        let domain = if self.okind == 2 { dom::ENVOWNER } else { dom::CLAIMOWNER };
        sponge(domain, &cat(&[&self.pk, &self.o_ref, &[self.t_exp]]))
    }
    fn x(&self, nk: &[A; 4]) -> [A; 4] {
        let o = if self.okind == 0 { self.t1(nk) } else { self.t2() };
        sponge(dom::NOTEX, &cat(&[&o, &self.psi, &self.r]))
    }
    fn leaf(&self, nk: &[A; 4], a: A) -> [A; 4] {
        let tag = A::cst(self.kind + 2 * self.okind);
        sponge(dom::LEAF, &cat(&[&[self.v, a, tag], &self.rho, &self.x(nk), &self.s]))
    }
    fn nf(&self, nk: &[A; 4], a: A, g: A, era: A) -> [A; 4] {
        let tail = [self.idx, g, era];
        if self.okind == 0 {
            sponge(dom::NF, &cat(&[nk, &self.beta, &self.rho, &self.psi, &tail]))
        } else {
            sponge(dom::NF_CLAIM, &cat(&[&self.leaf(nk, a), &[A::zero(); 12], &self.rho, &self.psi, &tail]))
        }
    }
    /// The root, each level's children chosen by its bit as polynomials: (1 - b)c + b·sib.
    fn root(&self, nk: &[A; 4], a: A) -> [A; 4] {
        let mut cur = self.leaf(nk, a);
        for l in 0..DEPTH {
            let b = self.bits[l];
            let nb = A::one() - b;
            let left = core::array::from_fn(|k| nb * cur[k] + b * self.sib[l][k]);
            let right = core::array::from_fn(|k| nb * self.sib[l][k] + b * cur[k]);
            cur = compress(&left, &right);
        }
        cur
    }
}

#[derive(Clone, Copy)]
struct SpecOut<A> {
    v: A,
    okind: A,
    o: [A; 4],
    psi: [A; 8],
    r: [A; 8],
}

impl<A: Alg> SpecOut<A> {
    fn cm(&self, a: A, nf_j: &[A; 4]) -> [A; 4] {
        let x = sponge(dom::NOTEX, &cat(&[&self.o, &self.psi, &self.r]));
        sponge(dom::LEAF, &cat(&[&[self.v, a, A::cst(2) * self.okind], nf_j, &x, &self.r]))
    }
}

// ---- differential test: the specification is the library's hash and native.rs -------------

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> Felt {
        // splitmix64, reduced: test data only
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        fe(z ^ (z >> 31))
    }
    fn arr<const N: usize>(&mut self) -> [Felt; N] {
        core::array::from_fn(|_| self.next())
    }
}

#[test]
fn the_specification_is_the_library_hash_and_native_rs() {
    let mut r = Rng(0x5eed_a11);
    for (domain, n) in [
        (dom::NK, 4),
        (dom::OWNER, 17),
        (dom::CLAIMOWNER, 10),
        (dom::ENVOWNER, 10),
        (dom::NOTEX, 20),
        (dom::LEAF, 19),
        (dom::NF, 31),
        (dom::NF_CLAIM, 31),
        // lengths the AIR never uses, the multiple of 8 included
        (dom::LEAF, 8),
        (dom::LEAF, 0),
    ] {
        for _ in 0..8 {
            let m: Vec<Felt> = (0..n).map(|_| r.next()).collect();
            assert_eq!(sponge(domain, &m), native::sponge(domain, &m), "sponge {domain}, {n} felts");
        }
    }
    for _ in 0..16 {
        let (a, b): (D4, D4) = (r.arr(), r.arr());
        assert_eq!(compress(&a, &b), native::node(&a, &b));
    }
    for (kind, okind, rb) in FLAG_CASES {
        for t in 0..6 {
            let sk: D4 = r.arr();
            let nk = native::nk(&sk);
            assert_eq!(sponge(dom::NK, &sk), nk);
            let idx = (r.next().as_u64() as u32) & ((1 << DEPTH) - 1);
            let inp = native::Input {
                v: r.next().as_u64() >> 24,
                kind,
                okind,
                rb,
                d: r.next(),
                beta: r.arr(),
                pk: r.arr(),
                o_ref: r.arr(),
                t_exp: r.next(),
                rho: r.arr(),
                psi: r.arr(),
                r: r.arr(),
                s: if t % 2 == 0 { r.arr() } else { [Felt::ZERO; 8] },
                idx,
                siblings: core::array::from_fn(|_| r.arr()),
            };
            let si = SpecIn::<Felt> {
                kind,
                okind,
                v: fe(inp.v),
                d: inp.d,
                beta: inp.beta,
                pk: inp.pk,
                o_ref: inp.o_ref,
                t_exp: inp.t_exp,
                rho: inp.rho,
                psi: inp.psi,
                r: inp.r,
                s: inp.s,
                idx: fe(idx as u64),
                bits: core::array::from_fn(|l| fe(((idx >> l) & 1) as u64)),
                sib: inp.siblings,
            };
            let (a, g, era) = (r.next().as_u64() >> 32, r.next().as_u64() >> 40, r.next().as_u64() >> 40);
            assert_eq!(si.t1(&nk), inp.t1(&nk));
            assert_eq!(si.t2(), inp.t2());
            assert_eq!(si.x(&nk), inp.x(&nk));
            assert_eq!(si.leaf(&nk, fe(a)), inp.leaf(&nk, a));
            assert_eq!(si.nf(&nk, fe(a), fe(g), fe(era)), inp.nf(&nk, a, g, era));
            assert_eq!(si.root(&nk, fe(a)), inp.root(&nk, a));
            let out = native::Output { v: r.next().as_u64() >> 24, okind: t as u64 % 3, o: r.arr(), psi: r.arr(), r: r.arr() };
            let so = SpecOut::<Felt> { v: fe(out.v), okind: fe(out.okind), o: out.o, psi: out.psi, r: out.r };
            let nf_j: D4 = r.arr();
            assert_eq!(so.cm(fe(a), &nf_j), out.cm(a, &nf_j));
        }
    }
}

// ---- the AIR, link by link ------------------------------------------------------------------

/// (kind, okind, rb) of an input: the solutions of the flag constraints.
const FLAG_CASES: [(u64, u64, u64); 6] = [(0, 0, 0), (1, 0, 0), (0, 1, 0), (0, 1, 1), (0, 2, 0), (0, 2, 1)];

#[derive(Clone, Copy, Debug)]
struct Case {
    inputs: [(u64, u64, u64); 2],
    z: [u64; 2],
}

fn all_cases() -> Vec<Case> {
    let mut out = Vec::new();
    for a in FLAG_CASES {
        for b in FLAG_CASES {
            for z0 in 0..2 {
                for z1 in 0..2 {
                    out.push(Case { inputs: [a, b], z: [z0, z1] });
                }
            }
        }
    }
    out
}

fn col_name(c: usize) -> String {
    match c {
        0..=11 => format!("S{c}"),
        12..=19 => format!("L{}", c - L),
        20..=23 => format!("NK{}", c - NK),
        24..=35 => format!("BETA{}", c - BETA),
        36..=39 => format!("RHO{}", c - RHO),
        40..=47 => format!("PSI{}", c - PSI),
        48..=51 => format!("AUX{}", c - AUX),
        VALUE => "VALUE".into(),
        IDX => "IDX".into(),
        KIND => "KIND".into(),
        OKIND => "OKIND".into(),
        RB => "RB".into(),
        D0 => "D0".into(),
        D1 => "D1".into(),
        RACC => "RACC".into(),
        BAL => "BAL".into(),
        _ => unreachable!(),
    }
}

fn cell_name(row: usize, c: usize) -> String {
    format!("r{row}.{}", col_name(c))
}

fn pi_name(k: usize) -> String {
    match k {
        0..=3 => format!("ROOT{k}"),
        4..=7 => format!("NF1_{}", k - 4),
        8..=11 => format!("NF2_{}", k - 8),
        12..=15 => format!("CM1_{}", k - 12),
        16..=19 => format!("CM2_{}", k - 16),
        pi::A => "A".into(),
        pi::V_OUT => "V_OUT".into(),
        pi::FEE => "FEE".into(),
        pi::C_NOTE => "C_NOTE".into(),
        pi::B_DEP => "B_DEP".into(),
        pi::B_EXIT => "B_EXIT".into(),
        pi::T_LO => "T_LO".into(),
        pi::T_HI => "T_HI".into(),
        28..=32 => format!("PK{}", k - pi::PK),
        33..=36 => format!("EXT{}", k - pi::EXT),
        pi::V_MIN => "V_MIN".into(),
        pi::G => "G".into(),
        pi::ERA => "ERA".into(),
        _ => unreachable!(),
    }
}

fn is_carried(c: usize) -> bool {
    CARRY_GROUPS.iter().any(|g| (g.start..g.start + g.len).contains(&c))
}

/// The order in which a constraint picks the cell it sets: the block, the state, the
/// range accumulator, the carried columns, the digit bits.
fn priority() -> Vec<usize> {
    let mut p: Vec<usize> = (L..L + 8).chain(S..S + 12).collect();
    p.push(RACC);
    p.extend((NK..W_C).filter(|&c| is_carried(c)));
    p.push(D0);
    p.push(D1);
    assert_eq!(p.len(), W_C);
    p
}

/// The product of (x - g^r) over each carry group's reset links, at x = g^row.
fn reset_at(row: usize) -> [Felt; CARRY_GROUPS.len()] {
    let g = trace_generator();
    let x = g.exp(row as u64);
    core::array::from_fn(|k| CARRY_GROUPS[k].resets.iter().fold(Felt::ONE, |acc, &s| acc * (x - g.exp(link_row(s) as u64))))
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Tag {
    T(usize),
    E(usize, Form),
}

impl Tag {
    fn is_range(&self) -> bool {
        matches!(self, Tag::E(_, Form::Range(_)))
    }
}

fn per_of(r: usize) -> Periodic<X> {
    let p = periodic_at_row(r);
    Periodic {
        rc: p.rc.map(X::cst),
        load: X::cst(p.load),
        full: X::cst(p.full),
        part: X::cst(p.part),
        link: X::cst(p.link),
        acc: X::cst(p.acc),
        hold: X::cst(p.hold),
        dig: X::cst(p.dig),
    }
}

/// Every constraint on the frame (row, row + 1): the transition constraints if asked,
/// the events of event row `ev`.
fn values(row: usize, cur: &[Poly], nxt: &[Poly], pis: &[Poly], ev: Option<usize>, transitions: bool) -> Vec<(Tag, Poly)> {
    arena_clear();
    let cx: [X; W_C] = core::array::from_fn(|k| put(cur[k].clone()));
    let nx: [X; W_C] = core::array::from_fn(|k| put(nxt[k].clone()));
    let px: [X; pi::COUNT] = core::array::from_fn(|k| put(pis[k].clone()));
    let mut out = Vec::new();
    if transitions {
        let per = per_of(row % SLOT_ROWS);
        let reset = reset_at(row).map(X::felt);
        for (id, v) in transition_values(&per, &reset, &cx, &nx).iter().enumerate() {
            out.push((Tag::T(id), get(*v)));
        }
    }
    if let Some(e) = ev {
        events(e, |ch, form| {
            let v = eval_form(form, &cx, &nx, &px);
            out.push((Tag::E(ch, form), get(v)));
        });
    }
    out
}

/// Set every cell of `cells` that one constraint determines (a cell of `free`, in its
/// priority order, with a constant non-zero coefficient), until none is left to set.
fn fixpoint(free: &mut Vec<V>, cells: &mut [Poly], eval: &dyn Fn(&[Poly]) -> Vec<(Tag, Poly)>) {
    loop {
        let mut done: Vec<(V, Poly)> = Vec::new();
        for (tag, v) in eval(cells) {
            if tag.is_range() {
                continue;
            }
            let mut v = v;
            for (t, e) in &done {
                v = v.subst(*t, e);
            }
            if v.is_zero() {
                continue;
            }
            let pick = free.iter().copied().find_map(|t| if v.contains(t) { v.solve(t).map(|e| (t, e)) } else { None });
            if let Some((t, e)) = pick {
                for c in cells.iter_mut() {
                    *c = c.subst(t, &e);
                }
                for (_, pe) in done.iter_mut() {
                    *pe = pe.subst(t, &e);
                }
                done.push((t, e));
                free.retain(|&x| x != t);
            }
        }
        if done.is_empty() {
            return;
        }
    }
}

fn residuals(vals: Vec<(Tag, Poly)>) -> Vec<(Tag, Poly)> {
    vals.into_iter().filter(|(_, v)| !v.is_zero()).collect()
}

/// The Merkle level a link starts, if any: (input, level, the child comes from AUX).
fn path_level(s: usize) -> Option<(usize, usize, bool)> {
    match slot(s) {
        Slot::In(i, k) if k == sub::NFD => Some((i as usize, 0, true)),
        Slot::In(i, k) if (sub::P0..sub::P21).contains(&k) => Some((i as usize, (k - sub::P0) as usize + 1, false)),
        _ => None,
    }
}

struct Air {
    rows: HashMap<usize, Vec<Poly>>,
    facts: Vec<(String, Poly)>,
    ranges: Vec<(String, Poly)>,
    pis: Vec<Poly>,
}

/// The permutation's output atoms for a load row: P(state + block).
fn slot_output(row: &[Poly]) -> [Poly; 12] {
    let args: Vec<Poly> = (0..12).map(|k| if k < 8 { row[S + k].plus(&row[L + k]) } else { row[S + k].clone() }).collect();
    perm_atoms(args).map(Poly::var)
}

fn tag_text(t: &Tag, s: usize) -> String {
    match t {
        Tag::T(id) => format!("transition {id} at the link of slot {s} ({:?})", slot(s)),
        Tag::E(ch, f) => format!("{f:?} (channel {ch}) at the link of slot {s} ({:?})", slot(s)),
    }
}

fn run_air(case: &Case) -> Result<Air, String> {
    reset_table();
    let pis: Vec<Poly> = (0..pi::COUNT).map(|k| nvar(&pi_name(k))).collect();
    let prio = priority();
    let mut air = Air { rows: HashMap::new(), facts: Vec::new(), ranges: Vec::new(), pis: pis.clone() };
    // Row 0: the events of event row 0 read the row itself.
    let mut row0: Vec<Poly> = (0..W_C).map(|c| nvar(&cell_name(0, c))).collect();
    let row1: Vec<Poly> = (0..W_C).map(|c| nvar(&cell_name(1, c))).collect();
    let mut free: Vec<V> = prio.iter().map(|&c| named(&cell_name(0, c))).collect();
    fixpoint(&mut free, &mut row0, &|cells: &[Poly]| values(0, cells, &row1, &pis, Some(0), false));
    let left = residuals(values(0, &row0, &row1, &pis, Some(0), false));
    if let Some((t, v)) = left.first() {
        return Err(format!("row 0: {t:?} leaves {}", render(v)));
    }
    let mut out = slot_output(&row0);
    air.rows.insert(0, row0);
    for s in 0..SLOTS - 1 {
        let (lr, nr) = (link_row(s), load_row(s + 1));
        let load = air.rows[&load_row(s)].clone();
        // Row 31 of slot s: the permutation's output (L1), the carried columns of row 0 (L3),
        // the other cells free.
        let cur: Vec<Poly> = (0..W_C)
            .map(|c| if c < 12 { out[c].clone() } else if is_carried(c) { load[c].clone() } else { nvar(&cell_name(lr, c)) })
            .collect();
        let mut nxt: Vec<Poly> = (0..W_C).map(|c| nvar(&cell_name(nr, c))).collect();
        let mut free: Vec<V> = prio.iter().map(|&c| named(&cell_name(nr, c))).collect();
        let fix = |col: usize, p: Poly, free: &mut Vec<V>, nxt: &mut Vec<Poly>| {
            let v = named(&cell_name(nr, col));
            free.retain(|&x| x != v);
            for cell in nxt.iter_mut() {
                *cell = cell.subst(v, &p);
            }
        };
        // The case: the flags of a new input or output (their constraints are checked below).
        for i in 0..2 {
            if s + 1 == input_base(i) {
                let (kind, okind, rb) = case.inputs[i];
                fix(KIND, Poly::constant(fe(kind)), &mut free, &mut nxt);
                fix(OKIND, Poly::constant(fe(okind)), &mut free, &mut nxt);
                fix(RB, Poly::constant(fe(rb)), &mut free, &mut nxt);
            }
        }
        for j in 0..2 {
            if s + 1 == output_base(j) {
                fix(KIND, Poly::constant(fe(case.z[j])), &mut free, &mut nxt);
            }
        }
        // A Merkle level: IDX' = (IDX - b) / 2 names the level's bit b (a change of variables).
        let path = path_level(s);
        let bit = path.map(|(i, l, _)| named(&format!("b{i}.{l}")));
        if let Some(b) = bit {
            let e = cur[IDX].minus(&Poly::var(b)).scale(INV2);
            fix(IDX, e, &mut free, &mut nxt);
        }
        let ev = if is_event_link(s) { Some(event_index_of_link(s)) } else { None };
        fixpoint(&mut free, &mut nxt, &|cells: &[Poly]| values(lr, &cur, cells, &pis, ev, true));
        let mut left = residuals(values(lr, &cur, &nxt, &pis, ev, true));
        if let (Some((i, l, from_aux)), Some(b)) = (path, bit) {
            // L4: the two halves of the next block, by the bit.
            let bp = Poly::var(b);
            let nb = Poly::constant(Felt::ONE).minus(&bp);
            let mut take = |want: Poly, what: &str| -> Result<(), String> {
                let w = want.monic();
                match left.iter().position(|(_, v)| v.monic() == w) {
                    Some(k) => {
                        left.remove(k);
                        Ok(())
                    }
                    None => Err(format!("link of slot {s}: no constraint {what} = {}", render(&want))),
                }
            };
            for k in 0..4 {
                let child = if from_aux { cur[AUX + k].clone() } else { cur[S + k].clone() };
                let lk = nvar(&cell_name(nr, L + k));
                let rk = nvar(&cell_name(nr, L + 4 + k));
                take(nb.times(&lk.minus(&child)), "left")?;
                take(bp.times(&rk.minus(&child)), "right")?;
            }
            if !left.iter().any(|(_, v)| v.monic() == bp.times(&bp).minus(&bp).monic()) {
                return Err(format!("link of slot {s}: the bit of level {l} is not boolean"));
            }
            for k in 0..4 {
                let child = if from_aux { cur[AUX + k].clone() } else { cur[S + k].clone() };
                let sib = nvar(&format!("sib{i}.{l}.{k}"));
                let lv = named(&cell_name(nr, L + k));
                let rv = named(&cell_name(nr, L + 4 + k));
                let le = nb.times(&child).plus(&bp.times(&sib));
                let re = nb.times(&sib).plus(&bp.times(&child));
                for cell in nxt.iter_mut() {
                    *cell = cell.subst(lv, &le).subst(rv, &re);
                }
            }
            // Re-evaluated, every constraint is what was left, or 0 modulo b^2 - b.
            let kept: Vec<Poly> = left.iter().map(|(_, v)| v.monic()).collect();
            for (t, v) in residuals(values(lr, &cur, &nxt, &pis, ev, true)) {
                if !kept.contains(&v.monic()) && !v.reduce_bit(b).is_zero() {
                    return Err(format!("link of slot {s}: after the halves, {t:?} = {}", render(&v)));
                }
            }
        }
        for (t, v) in left {
            if let Some(c) = v.as_const() {
                return Err(format!("{} is the non-zero constant {}", tag_text(&t, s), c.as_u64()));
            }
            if t.is_range() {
                // L2: RACC on row 31 is the 40-bit value of the slot's digits, when row 0 holds
                // the first digit (set by the link before).
                let r = named(&cell_name(lr, RACC));
                let q = v.solve(r).ok_or_else(|| format!("{}: not RACC - q", tag_text(&t, s)))?;
                let row0 = &air.rows[&load_row(s)];
                let first = row0[D0].plus(&row0[D1].scale(fe(2)));
                if s == 0 || row0[RACC] != first {
                    return Err(format!("{}: the slot's accumulator does not start at its first digit", tag_text(&t, s)));
                }
                // Range(0) holds: 0 is a 40-bit value.
                if !q.is_zero() {
                    air.ranges.push((tag_text(&t, s), q));
                }
            } else {
                air.facts.push((tag_text(&t, s), v));
            }
        }
        out = slot_output(&nxt);
        air.rows.insert(nr, nxt);
    }
    Ok(air)
}

// ---- the clauses of native::check on the cells the AIR leaves -----------------------------

fn cells(air: &Air, row: usize, c: usize) -> X {
    put(air.rows[&row][c].clone())
}

fn blk(air: &Air, s: usize, k: usize) -> X {
    cells(air, load_row(s), L + k)
}

fn xs<const N: usize>(f: impl Fn(usize) -> X) -> [X; N] {
    core::array::from_fn(f)
}

struct Expected {
    facts: Vec<(String, Poly)>,
    ranges: Vec<(String, Poly)>,
}

fn expected(case: &Case, air: &Air) -> Result<Expected, String> {
    arena_clear();
    let p: [X; pi::COUNT] = xs(|k| put(air.pis[k].clone()));
    let mut facts: Vec<(String, X)> = Vec::new();
    let mut ranges: Vec<(String, X)> = Vec::new();
    let one = X::one();
    let sk: [X; 4] = xs(|k| blk(air, 0, k));
    let nk = sponge(dom::NK, &sk);
    let mut values = [X::zero(); 2];
    for i in 0..2 {
        let (kind, okind, rb) = case.inputs[i];
        let b0 = input_base(i);
        let row = load_row(b0 + sub::T1A as usize);
        let at = |k: u8| b0 + k as usize;
        let si = SpecIn::<X> {
            kind,
            okind,
            v: cells(air, row, VALUE),
            d: blk(air, at(sub::T1A), 4),
            beta: xs(|k| cells(air, row, BETA + k)),
            pk: xs(|k| blk(air, at(sub::T2A), k)),
            o_ref: [blk(air, at(sub::T2A), 5), blk(air, at(sub::T2A), 6), blk(air, at(sub::T2A), 7), blk(air, at(sub::T2B), 0)],
            t_exp: blk(air, at(sub::T2B), 1),
            rho: xs(|k| cells(air, row, RHO + k)),
            psi: xs(|k| cells(air, row, PSI + k)),
            r: xs(|k| if k < 4 { blk(air, at(sub::XB), 4 + k) } else { blk(air, at(sub::XC), k - 4) }),
            s: xs(|k| if k < 5 { blk(air, at(sub::LB), 3 + k) } else { blk(air, at(sub::LC), k - 5) }),
            idx: cells(air, row, IDX),
            bits: xs(|l| put(nvar(&format!("b{i}.{l}")))),
            sib: core::array::from_fn(|l| core::array::from_fn(|k| put(nvar(&format!("sib{i}.{l}.{k}"))))),
        };
        values[i] = si.v;
        let o = X::cst(okind);
        // C3: the authority of the branch, an identity on the cells.
        let t1 = si.t1(&nk);
        let same = |a: &[X], b: &[X]| a.iter().zip(b).all(|(x, y)| get(*x) == get(*y));
        let pk_pub: [X; 5] = xs(|k| p[pi::PK + k]);
        let ok = match (okind, rb) {
            (1, 0) => same(&si.pk, &pk_pub),
            (1, 1) | (2, 1) => same(&si.o_ref, &t1),
            (2, 0) => same(&si.pk[..4], &t1),
            _ => true,
        };
        if !ok {
            return Err(format!("input {i}: the authority of okind {okind}, rb {rb} is not an identity of the cells"));
        }
        let nf = si.nf(&nk, p[pi::A], p[pi::G], p[pi::ERA]);
        for k in 0..4 {
            facts.push((format!("nf{i}.{k}"), nf[k] - p[pi::nf(i) + k]));
        }
        let root = si.root(&nk, p[pi::A]);
        for k in 0..4 {
            facts.push((format!("membership{i}.{k}"), (si.v + o) * (root[k] - p[pi::ROOT + k])));
        }
        let u = put(nvar(&cell_name(link_row(at(sub::T1B)), L)));
        facts.push((format!("dummy index {i}"), si.idx * (one - (si.v + o) * u)));
        let mut sum = X::zero();
        for l in 0..DEPTH {
            sum = sum + X::cst(1u64 << l) * si.bits[l];
            facts.push((format!("bit {i}.{l}"), si.bits[l] * si.bits[l] - si.bits[l]));
        }
        facts.push((format!("index bits {i}"), si.idx - sum));
        ranges.push((format!("v{i}"), si.v));
        ranges.push((format!("maturity {i}"), p[pi::B_EXIT] - one - si.idx));
        if kind == 1 {
            ranges.push((format!("deposit maturity {i}"), p[pi::B_DEP] - one - si.idx));
        }
        if okind != 0 {
            let q = if rb == 0 { si.t_exp - p[pi::T_HI] - one } else { p[pi::T_LO] - si.t_exp };
            ranges.push((format!("time {i}"), q));
        }
    }
    let mut outs = [X::zero(); 2];
    for j in 0..2 {
        let b0 = output_base(j);
        let row = load_row(b0);
        let so = SpecOut::<X> {
            v: cells(air, row, VALUE),
            okind: cells(air, row, OKIND),
            o: xs(|k| blk(air, b0 + sub::OXA as usize, k)),
            psi: xs(|k| if k < 4 { blk(air, b0 + sub::OXA as usize, 4 + k) } else { blk(air, b0 + sub::OXB as usize, k - 4) }),
            r: xs(|k| cells(air, row, PSI + k)),
        };
        outs[j] = so.v;
        let nf_j: [X; 4] = xs(|k| p[pi::nf(j) + k]);
        let cm = so.cm(p[pi::A], &nf_j);
        for k in 0..4 {
            facts.push((format!("cm{j}.{k}"), cm[k] - p[pi::cm(j) + k]));
        }
        let o = so.okind;
        facts.push((format!("okind' {j}"), o * (o - one) * (o - X::cst(2))));
        ranges.push((format!("v'{j}"), so.v));
        ranges.push((format!("cap {j}"), p[pi::C_NOTE] - so.v));
        if case.z[j] == 1 {
            facts.push((format!("zero flag {j}"), so.v));
        } else {
            ranges.push((format!("minimum {j}"), so.v - p[pi::V_MIN]));
        }
    }
    let delta = cells(air, load_row(output_base(0)), IDX);
    ranges.push(("delta".into(), delta));
    ranges.push(("abandon".into(), p[pi::V_MIN] - one - delta));
    facts.push(("balance".into(), values[0] + values[1] - outs[0] - outs[1] - delta - p[pi::V_OUT] - p[pi::FEE]));
    let keep = |v: Vec<(String, X)>| -> Vec<(String, Poly)> {
        v.into_iter().map(|(n, x)| (n, get(x))).filter(|(_, p)| !p.is_zero()).collect()
    };
    Ok(Expected { facts: keep(facts), ranges: keep(ranges) })
}

/// The two lists hold the same polynomials (up to a constant factor if `scaled`).
fn diff(got: &[(String, Poly)], want: &[(String, Poly)], scaled: bool) -> Vec<String> {
    let norm = |p: &Poly| if scaled { p.monic() } else { p.clone() };
    let mut rest: Vec<(String, Poly)> = want.iter().map(|(n, p)| (n.clone(), norm(p))).collect();
    let mut out = Vec::new();
    for (n, p) in got {
        let q = norm(p);
        match rest.iter().position(|(_, w)| *w == q) {
            Some(k) => {
                rest.remove(k);
            }
            None => out.push(format!("the AIR has, not the relation: {n}: {}", render(p))),
        }
    }
    for (n, p) in rest {
        out.push(format!("the relation has, not the AIR: {n}: {}", render(&p)));
    }
    out
}

fn prove_case(case: &Case) -> Result<(usize, usize), String> {
    let air = run_air(case)?;
    let want = expected(case, &air)?;
    let mut bad = diff(&air.facts, &want.facts, true);
    bad.extend(diff(&air.ranges, &want.ranges, false));
    if bad.is_empty() {
        Ok((air.facts.len(), air.ranges.len()))
    } else {
        Err(bad.join("\n"))
    }
}

#[test]
fn every_case_of_the_air_is_the_native_relation() {
    let cases = all_cases();
    assert_eq!(cases.len(), 144);
    let workers = std::thread::available_parallelism().map_or(4, |n| n.get()).min(8);
    let results: Vec<(Case, Result<(usize, usize), String>)> = std::thread::scope(|sc| {
        let handles: Vec<_> = (0..workers)
            .map(|w| {
                let cases = &cases;
                sc.spawn(move || cases.iter().skip(w).step_by(workers).map(|c| (*c, prove_case(c))).collect::<Vec<_>>())
            })
            .collect();
        handles.into_iter().flat_map(|h| h.join().expect("worker")).collect()
    });
    let mut failed = Vec::new();
    for (c, r) in &results {
        match r {
            Ok((f, q)) => println!("{c:?}: {f} facts, {q} range checks, equal to the relation's"),
            Err(e) => failed.push(format!("{c:?}:\n{e}")),
        }
    }
    assert!(failed.is_empty(), "{} of 144 cases differ:\n{}", failed.len(), failed.join("\n\n"));
}

// ---- the lemmas ---------------------------------------------------------------------------

/// L1: on every witness transition, round constraint k is S'_k minus the step of its row in the
/// slot (row 0: the load M_E(state + block); rows 1..30: a full or a partial round with that
/// row's constants); on every link it is 0.
#[test]
fn lemma_l1_the_rows_of_a_slot_are_the_permutation_steps() {
    reset_table();
    let pis: Vec<Poly> = (0..pi::COUNT).map(|k| nvar(&pi_name(k))).collect();
    let cur: Vec<Poly> = (0..W_C).map(|c| nvar(&format!("cur.{}", col_name(c)))).collect();
    let nxt: Vec<Poly> = (0..W_C).map(|c| nvar(&format!("nxt.{}", col_name(c)))).collect();
    let mut steps: Vec<Option<[Poly; 12]>> = Vec::new();
    for r in 0..SLOT_ROWS {
        arena_clear();
        let s: [X; 12] = core::array::from_fn(|k| put(cur[S + k].clone()));
        let block: [X; 8] = core::array::from_fn(|k| put(cur[L + k].clone()));
        let rc: [X; 12] = core::array::from_fn(|k| X::cst(round_constant(r, k)));
        let step = match row_kind(r) {
            RowKind::Load => Some(p2::load_step(&s, &block)),
            RowKind::Full => Some(p2::full_step(&s, &rc)),
            RowKind::Partial => Some(p2::partial_step(&s, rc[0])),
            RowKind::Link => None,
        };
        steps.push(step.map(|e| core::array::from_fn(|k| nxt[S + k].minus(&get(e[k])))));
    }
    for row in 0..WITNESS_ROWS - 1 {
        let vals = values(row, &cur, &nxt, &pis, None, true);
        for k in 0..12 {
            match &steps[row % SLOT_ROWS] {
                Some(want) => assert_eq!(vals[C_ROUND + k].1, want[k], "row {row}, lane {k}"),
                None => assert!(vals[C_ROUND + k].1.is_zero(), "link row {row}, lane {k}"),
            }
        }
    }
}

/// L2: on every slot whose row 0 holds its first digit (set by the link before), the digit bits
/// of rows 0..19 are boolean and row 31 holds sum_j (b0_j + 2 b1_j) 4^(19 - j); no other
/// transition constraint reads RACC, D0 or D1 inside the slot.
#[test]
fn lemma_l2_a_range_compare_reads_forty_bits() {
    reset_table();
    let pis: Vec<Poly> = (0..pi::COUNT).map(|k| nvar(&pi_name(k))).collect();
    let row = |t: usize| -> Vec<Poly> {
        (0..W_C)
            .map(|c| match c {
                RACC => nvar(&format!("a{t}")),
                D0 => nvar(&format!("d0.{t}")),
                D1 => nvar(&format!("d1.{t}")),
                _ => nvar(&format!("c{t}.{}", col_name(c))),
            })
            .collect()
    };
    let rows: Vec<Vec<Poly>> = (0..SLOT_ROWS).map(row).collect();
    let range_cells = |t: usize| [named(&format!("a{t}")), named(&format!("d0.{t}")), named(&format!("d1.{t}"))];
    let mut want = Poly::zero();
    for j in 0..DIGIT_ROWS {
        let d = nvar(&format!("d0.{j}")).plus(&nvar(&format!("d1.{j}")).scale(fe(2)));
        want = want.plus(&d.scale(fe(4).exp((DIGIT_ROWS - 1 - j) as u64)));
    }
    for s in 0..FULL_SLOTS {
        let mut acc = nvar("d0.0").plus(&nvar("d1.0").scale(fe(2)));
        let mut bits = 0;
        for r in 0..SLOT_ROWS - 1 {
            let vals = values(load_row(s) + r, &rows[r], &rows[r + 1], &pis, None, true);
            let step = &vals[C_RANGE_ACC].1;
            let next = step
                .solve(named(&format!("a{}", r + 1)))
                .unwrap_or_else(|| panic!("slot {s}, row {r}: RACC' is not set: {}", render(step)));
            acc = next.subst(named(&format!("a{r}")), &acc);
            for (id, lane) in [(C_BIT0, "d0"), (C_BIT1, "d1")] {
                let v = &vals[id].1;
                if r < DIGIT_ROWS {
                    let b = nvar(&format!("{lane}.{r}"));
                    assert_eq!(*v, b.times(&b).minus(&b), "slot {s}, row {r}: bit constraint {id}");
                    bits += 1;
                } else {
                    assert!(v.is_zero(), "slot {s}, row {r}: bit constraint {id} off the digit rows");
                }
            }
            let cells: Vec<V> = range_cells(r).into_iter().chain(range_cells(r + 1)).collect();
            for (id, (_, v)) in vals.iter().enumerate() {
                if [C_RANGE_ACC, C_BIT0, C_BIT1].contains(&id) {
                    continue;
                }
                assert!(cells.iter().all(|&x| !v.contains(x)), "slot {s}, row {r}: constraint {id} reads a range cell");
            }
        }
        assert_eq!(acc, want, "slot {s}: RACC on row 31");
        assert_eq!(bits, 2 * DIGIT_ROWS);
    }
    // The sum is an integer below 4^20 = 2^40 < p: a 40-bit value.
    assert!((1u128 << 40) < MODULUS as u128);
}

/// L3: on every witness transition off the links, every carry constraint is a non-zero
/// constant times (x' - x) and the path constraints are 0; every event row is row 0 or a link row.
#[test]
fn lemma_l3_carried_columns_hold_inside_a_slot() {
    reset_table();
    let pis: Vec<Poly> = (0..pi::COUNT).map(|k| nvar(&pi_name(k))).collect();
    let cur: Vec<Poly> = (0..W_C).map(|c| nvar(&format!("cur.{}", col_name(c)))).collect();
    let nxt: Vec<Poly> = (0..W_C).map(|c| nvar(&format!("nxt.{}", col_name(c)))).collect();
    for row in 0..WITNESS_ROWS - 1 {
        if row % SLOT_ROWS == SLOT_ROWS - 1 {
            continue;
        }
        let vals = values(row, &cur, &nxt, &pis, None, true);
        let gates = reset_at(row);
        let mut id = C_CARRY;
        for (g, grp) in CARRY_GROUPS.iter().enumerate() {
            assert!(!gates[g].is_zero(), "row {row}: group {g} is reset off a link");
            for c in grp.start..grp.start + grp.len {
                let want = nxt[c].minus(&cur[c]).scale(gates[g]);
                assert_eq!(vals[id].1, want, "row {row}: carry of {}", col_name(c));
                id += 1;
            }
        }
        for id in C_PATH_STATE..NUM_TRANSITION {
            assert!(vals[id].1.is_zero(), "row {row}: path constraint {id}");
        }
    }
    for (e, &r) in EVENT_ROWS.iter().enumerate() {
        assert!(r == 0 && e == 0 || r % SLOT_ROWS == SLOT_ROWS - 1, "event row {e} at row {r}");
    }
}

/// The case split is complete: the flag events of each input (at its T1a link) and of each
/// output (at its X'a link) have exactly the solutions the cases take.
#[test]
fn the_flag_cases_are_every_solution() {
    reset_table();
    arena_clear();
    let (k, o, rb) = (nvar("k"), nvar("o"), nvar("rb"));
    let mut cur: Vec<Poly> = (0..W_C).map(|c| nvar(&format!("cur.{}", col_name(c)))).collect();
    cur[KIND] = k.clone();
    cur[OKIND] = o.clone();
    cur[RB] = rb.clone();
    let nxt: Vec<Poly> = (0..W_C).map(|c| nvar(&format!("nxt.{}", col_name(c)))).collect();
    let pis: Vec<Poly> = (0..pi::COUNT).map(|i| nvar(&pi_name(i))).collect();
    let flag_forms = [Form::KindBool, Form::RbBool, Form::OkindDomain, Form::RbWithOkind, Form::KindWithOkind];
    // Where they are: every input's T1a link has all five, every output's X'a link KindBool and OkindDomain.
    for i in 0..2 {
        let mut seen = Vec::new();
        events(event_index_of_link(input_base(i) + sub::T1A as usize), |_, f| seen.push(f));
        for f in flag_forms {
            assert!(seen.contains(&f), "input {i}: {f:?}");
        }
    }
    for j in 0..2 {
        let mut seen = Vec::new();
        events(event_index_of_link(output_base(j) + sub::OXA as usize), |_, f| seen.push(f));
        assert!(seen.contains(&Form::KindBool) && seen.contains(&Form::OkindDomain), "output {j}");
    }
    let eval = |f: Form, cur: &[Poly]| {
        arena_clear();
        let cx: [X; W_C] = core::array::from_fn(|c| put(cur[c].clone()));
        let nx: [X; W_C] = core::array::from_fn(|c| put(nxt[c].clone()));
        let px: [X; pi::COUNT] = core::array::from_fn(|c| put(pis[c].clone()));
        get(eval_form(f, &cx, &nx, &px))
    };
    // Univariate: x(x - 1) for kind and rb, o(o - 1)(o - 2) for okind, so these are all their roots.
    assert_eq!(eval(Form::KindBool, &cur), k.times(&k).minus(&k));
    assert_eq!(eval(Form::RbBool, &cur), rb.times(&rb).minus(&rb));
    let one = Poly::constant(Felt::ONE);
    let two = Poly::constant(fe(2));
    assert_eq!(eval(Form::OkindDomain, &cur), o.times(&o.minus(&one)).times(&o.minus(&two)));
    // On those roots, the two joint constraints keep exactly the six cases.
    let mut sols = Vec::new();
    for kv in 0..2u64 {
        for ov in 0..3u64 {
            for rv in 0..2u64 {
                let mut c = cur.clone();
                c[KIND] = Poly::constant(fe(kv));
                c[OKIND] = Poly::constant(fe(ov));
                c[RB] = Poly::constant(fe(rv));
                if flag_forms.iter().all(|&f| eval(f, &c).is_zero()) {
                    sols.push((kv, ov, rv));
                }
            }
        }
    }
    let mut want = FLAG_CASES.to_vec();
    want.sort();
    sols.sort();
    assert_eq!(sols, want);
}

// ---- the polynomial engine is the field ------------------------------------------------------

fn eval_at(p: &Poly, at: &HashMap<V, Felt>) -> Felt {
    let mut s = Felt::ZERO;
    for (m, c) in &p.0 {
        let mut t = fe(*c);
        for &(v, e) in &m.0 {
            t *= at[&v].exp(e as u64);
        }
        s += t;
    }
    s
}

/// The engine's polynomials, evaluated at random points, are the field computation: on every
/// transition constraint of every row class and every event of every event row (the AIR's own
/// code), and for substitution and solving.
#[test]
fn the_polynomial_engine_agrees_with_the_field() {
    reset_table();
    let mut rng = Rng(0xe9_61e);
    let names: Vec<String> = (0..2 * W_C + pi::COUNT).map(|k| format!("t{k}")).collect();
    let vars: Vec<V> = names.iter().map(|n| named(n)).collect();
    for round in 0..4 {
        let at: HashMap<V, Felt> = vars.iter().map(|&v| (v, rng.next())).collect();
        let val = |k: usize| at[&vars[k]];
        let curf: [Felt; W_C] = core::array::from_fn(val);
        let nxtf: [Felt; W_C] = core::array::from_fn(|c| val(W_C + c));
        let pf: [Felt; pi::COUNT] = core::array::from_fn(|k| val(2 * W_C + k));
        let curp: Vec<Poly> = (0..W_C).map(|c| Poly::var(vars[c])).collect();
        let nxtp: Vec<Poly> = (0..W_C).map(|c| Poly::var(vars[W_C + c])).collect();
        let pp: Vec<Poly> = (0..pi::COUNT).map(|k| Poly::var(vars[2 * W_C + k])).collect();
        for r in 0..SLOT_ROWS {
            let row = load_row(3 + round) + r;
            let pr = periodic_at_row(r);
            let per = Periodic {
                rc: pr.rc.map(fe),
                load: fe(pr.load),
                full: fe(pr.full),
                part: fe(pr.part),
                link: fe(pr.link),
                acc: fe(pr.acc),
                hold: fe(pr.hold),
                dig: fe(pr.dig),
            };
            let want = transition_values(&per, &reset_at(row), &curf, &nxtf);
            let got = values(row, &curp, &nxtp, &pp, None, true);
            for id in 0..NUM_TRANSITION {
                assert_eq!(eval_at(&got[id].1, &at), want[id], "row class {r}, constraint {id}");
            }
        }
        for e in 0..NUM_EVENT_ROWS {
            let got = values(EVENT_ROWS[e], &curp, &nxtp, &pp, Some(e), false);
            let mut k = 0;
            events(e, |_, form| {
                assert_eq!(eval_at(&got[k].1, &at), eval_form(form, &curf, &nxtf, &pf), "event row {e}, {form:?}");
                k += 1;
            });
        }
        // Substitution and solving.
        let a = Poly::var(vars[0]);
        let b = Poly::var(vars[1]);
        let c = Poly::var(vars[2]);
        let p = a.times(&a).times(&b).plus(&c.scale(fe(7))).minus(&a.times(&c)).plus(&Poly::constant(fe(5)));
        let e = b.times(&c).plus(&Poly::constant(fe(3)));
        let mut at2 = at.clone();
        at2.insert(vars[0], eval_at(&e, &at));
        assert_eq!(eval_at(&p.subst(vars[0], &e), &at), eval_at(&p, &at2));
        let lin = c.scale(fe(9)).plus(&a.times(&b)).minus(&Poly::constant(fe(11)));
        let sol = lin.solve(vars[2]).expect("linear in c");
        assert!(lin.subst(vars[2], &sol).is_zero());
        assert!(p.solve(vars[0]).is_none(), "a^2 b is not linear in a");
        assert!(a.times(&b).solve(vars[0]).is_none(), "a b has no constant coefficient in a");
        assert_eq!(eval_at(&p.monic(), &at), eval_at(&p, &at) * fe(p.0.last().unwrap().1).inv().unwrap());
    }
}
