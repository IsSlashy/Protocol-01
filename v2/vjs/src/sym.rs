//! Symbolic terms over F_p (feature `std`): a [`Sym`] is a node of a
//! per-thread arena, so it is `Copy` and runs the constraint code of the AIR
//! and of the value template unchanged (`fe::Fe`). Constants fold as they are
//! built (0 + x = x, 1 x = x, 0 x = 0, constants combine mod p), the same way
//! on every path, so two computations of one polynomial render to the same
//! text (`render`) and linearize to the same form (`linear`).

use core::ops::{Add, Mul, Neg, Sub};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::string::{String, ToString};
use std::vec::Vec;

use crate::fe::Fe;
use p01_compact_v2::{Ext, Felt, MODULUS};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Node {
    Leaf(String),
    Const(u64),
    Add(Sym, Sym),
    Sub(Sym, Sym),
    Mul(Sym, Sym),
    Neg(Sym),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Sym(u32);

std::thread_local! {
    static ARENA: RefCell<Vec<Node>> = const { RefCell::new(Vec::new()) };
}

fn push(n: Node) -> Sym {
    ARENA.with(|a| {
        let mut a = a.borrow_mut();
        a.push(n);
        Sym((a.len() - 1) as u32)
    })
}

impl Sym {
    pub fn node(self) -> Node {
        ARENA.with(|a| a.borrow()[self.0 as usize].clone())
    }
    pub fn leaf(name: &str) -> Sym {
        push(Node::Leaf(name.to_string()))
    }
    pub fn constant(v: u64) -> Sym {
        push(Node::Const(v % MODULUS))
    }
    pub fn as_const(self) -> Option<u64> {
        match self.node() {
            Node::Const(c) => Some(c),
            _ => None,
        }
    }
}

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

impl Add for Sym {
    type Output = Sym;
    fn add(self, r: Sym) -> Sym {
        match (self.as_const(), r.as_const()) {
            (Some(a), Some(b)) => Sym::constant((f(a) + f(b)).as_u64()),
            (Some(0), _) => r,
            (_, Some(0)) => self,
            _ => push(Node::Add(self, r)),
        }
    }
}

impl Sub for Sym {
    type Output = Sym;
    fn sub(self, r: Sym) -> Sym {
        match (self.as_const(), r.as_const()) {
            (Some(a), Some(b)) => Sym::constant((f(a) - f(b)).as_u64()),
            (_, Some(0)) => self,
            (Some(0), _) => -r,
            _ => push(Node::Sub(self, r)),
        }
    }
}

impl Mul for Sym {
    type Output = Sym;
    fn mul(self, r: Sym) -> Sym {
        match (self.as_const(), r.as_const()) {
            (Some(a), Some(b)) => Sym::constant((f(a) * f(b)).as_u64()),
            (Some(0), _) | (_, Some(0)) => Sym::constant(0),
            (Some(1), _) => r,
            (_, Some(1)) => self,
            _ => push(Node::Mul(self, r)),
        }
    }
}

impl Neg for Sym {
    type Output = Sym;
    fn neg(self) -> Sym {
        match self.as_const() {
            Some(a) => Sym::constant((-f(a)).as_u64()),
            None => push(Node::Neg(self)),
        }
    }
}

impl Fe for Sym {
    fn cst(v: u64) -> Self {
        Sym::constant(v)
    }
    fn felt(v: Felt) -> Self {
        Sym::constant(v.as_u64())
    }
    fn weigh(self, _alpha: Ext) -> Ext {
        panic!("a symbolic term has no value to weigh")
    }
}

/// A constant as the text shows it: the symmetric representative, so p - 1 reads -1.
pub fn show_const(c: u64) -> String {
    if c > MODULUS / 2 {
        std::format!("-{}", MODULUS - c)
    } else {
        c.to_string()
    }
}

/// The term as fully parenthesized text.
pub fn render(s: Sym) -> String {
    match s.node() {
        Node::Leaf(n) => n,
        Node::Const(c) => show_const(c),
        Node::Add(a, b) => std::format!("({} + {})", render(a), render(b)),
        Node::Sub(a, b) => std::format!("({} - {})", render(a), render(b)),
        Node::Mul(a, b) => std::format!("({} * {})", render(a), render(b)),
        Node::Neg(a) => std::format!("(-{})", render(a)),
    }
}

/// Every leaf name the term reads.
pub fn leaves(s: Sym, out: &mut Vec<String>) {
    match s.node() {
        Node::Leaf(n) => {
            if !out.contains(&n) {
                out.push(n)
            }
        }
        Node::Const(_) => {}
        Node::Add(a, b) | Node::Sub(a, b) | Node::Mul(a, b) => {
            leaves(a, out);
            leaves(b, out);
        }
        Node::Neg(a) => leaves(a, out),
    }
}

/// A linear form over F_p: constant + sum of coefficient × leaf (coefficients
/// in [0, p), leaves in name order).
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct Linear {
    pub constant: u64,
    pub terms: BTreeMap<String, u64>,
}

impl Linear {
    fn scale(&self, c: u64) -> Linear {
        let mut out = Linear { constant: (f(self.constant) * f(c)).as_u64(), terms: BTreeMap::new() };
        for (k, v) in &self.terms {
            let x = (f(*v) * f(c)).as_u64();
            if x != 0 {
                out.terms.insert(k.clone(), x);
            }
        }
        out
    }
    fn plus(&self, o: &Linear) -> Linear {
        let mut out = self.clone();
        out.constant = (f(out.constant) + f(o.constant)).as_u64();
        for (k, v) in &o.terms {
            let e = out.terms.entry(k.clone()).or_insert(0);
            *e = (f(*e) + f(*v)).as_u64();
            if *e == 0 {
                out.terms.remove(k);
            }
        }
        out
    }
    pub fn is_const(&self) -> bool {
        self.terms.is_empty()
    }
}

/// The term as a linear form, with some leaves replaced by constants (`subst`).
/// `None` if a product of two non-constant parts remains.
pub fn linear(s: Sym, subst: &BTreeMap<String, u64>) -> Option<Linear> {
    Some(match s.node() {
        Node::Leaf(n) => match subst.get(&n) {
            Some(c) => Linear { constant: *c % MODULUS, terms: BTreeMap::new() },
            None => {
                let mut t = BTreeMap::new();
                t.insert(n, 1);
                Linear { constant: 0, terms: t }
            }
        },
        Node::Const(c) => Linear { constant: c, terms: BTreeMap::new() },
        Node::Add(a, b) => linear(a, subst)?.plus(&linear(b, subst)?),
        Node::Sub(a, b) => linear(a, subst)?.plus(&linear(b, subst)?.scale(MODULUS - 1)),
        Node::Neg(a) => linear(a, subst)?.scale(MODULUS - 1),
        Node::Mul(a, b) => {
            let (la, lb) = (linear(a, subst)?, linear(b, subst)?);
            if la.is_const() {
                lb.scale(la.constant)
            } else if lb.is_const() {
                la.scale(lb.constant)
            } else {
                return None;
            }
        }
    })
}

/// The field value of the polynomial with every leaf given (arithmetic mod p
/// on the arena's nodes; nothing is parsed or executed).
pub fn value_of(s: Sym, env: &BTreeMap<String, u64>) -> Option<Felt> {
    Some(match s.node() {
        Node::Leaf(n) => f(*env.get(&n)?),
        Node::Const(c) => f(c),
        Node::Add(a, b) => value_of(a, env)? + value_of(b, env)?,
        Node::Sub(a, b) => value_of(a, env)? - value_of(b, env)?,
        Node::Mul(a, b) => value_of(a, env)? * value_of(b, env)?,
        Node::Neg(a) => -value_of(a, env)?,
    })
}
