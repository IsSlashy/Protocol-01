//! Helpers of the negative tests: a faulty trace must be refused by `prove`
//! (the composition is not a polynomial of the bound's degree) and the
//! row-wise checker must name the constraint the fault breaks.
#![allow(dead_code)]

use super::*;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::Error;
use p01_vjs::constraints::{Form, C_CARRY};
use p01_vjs::layout::CARRY_GROUPS;
use p01_vjs::trace::{check_trace, Built, Carry, Failure, Hooks};

/// The honest proof of this trace must exist (positive control).
pub fn accepted(b: &Built, tag: &str) {
    let fails = check_trace(&b.trace.columns, &b.public);
    assert!(fails.is_empty(), "{tag}: the checker finds {:?}", &fails[..fails.len().min(6)]);
    let proof = prove_built::<ProfileV61>(b, tag).unwrap_or_else(|e| panic!("{tag}: honest proof refused: {e:?}"));
    verify::<ProfileV61>(&proof, &b.public).unwrap_or_else(|e| panic!("{tag}: honest proof not verified: {e:?}"));
}

/// `prove` refuses the trace, and the checker's failures satisfy `named`.
pub fn refused(b: &Built, tag: &str, named: impl Fn(&Failure) -> bool) -> Vec<Failure> {
    let fails = check_trace(&b.trace.columns, &b.public);
    assert!(!fails.is_empty(), "{tag}: the checker finds nothing");
    assert!(fails.iter().any(&named), "{tag}: no failure of the named kind in {:?}", &fails[..fails.len().min(8)]);
    let r = prove_built::<ProfileV61>(b, tag);
    assert_eq!(r.err(), Some(Error::Air), "{tag}: prove did not refuse");
    fails
}

pub fn is_form(f: &Failure, pred: impl Fn(Form) -> bool) -> bool {
    matches!(f, Failure::Event { form, .. } if pred(*form))
}

pub fn is_transition(f: &Failure, id: usize) -> bool {
    matches!(f, Failure::Transition { id: i, .. } if *i == id)
}

/// The carry constraint id of column `col`.
pub fn carry_id(col: usize) -> usize {
    let mut id = C_CARRY;
    for g in CARRY_GROUPS.iter() {
        if (g.start..g.start + g.len).contains(&col) {
            return id + col - g.start;
        }
        id += g.len;
    }
    panic!("not a carried column");
}

pub fn with_block(sc: &Scenario, slot: usize, edit: impl Fn(&mut [Felt; 8]) + 'static) -> Built {
    let mut h = Hooks { block: Some(Box::new(move |s, b| if s == slot { edit(b) })), ..Default::default() };
    built(sc, &mut h)
}

pub fn with_state(sc: &Scenario, slot: usize, edit: impl Fn(&mut [Felt; 12]) + 'static) -> Built {
    let mut h = Hooks { state: Some(Box::new(move |s, st| if s == slot { edit(st) })), ..Default::default() };
    built(sc, &mut h)
}

pub fn with_carry(sc: &Scenario, slot: usize, edit: impl Fn(&mut Carry) + 'static) -> Built {
    let mut h = Hooks { carry: Some(Box::new(move |s, c| if s == slot { edit(c) })), ..Default::default() };
    built(sc, &mut h)
}

pub fn with_cells(sc: &Scenario, edit: impl Fn(&mut [Vec<Felt>]) + 'static) -> Built {
    let mut h = Hooks { cells: Some(Box::new(edit)), ..Default::default() };
    built(sc, &mut h)
}

pub fn with_digits(sc: &Scenario, slot: usize, edit: impl Fn(&mut [(Felt, Felt); 20]) + 'static) -> Built {
    let mut h = Hooks { digits: Some(Box::new(move |s, d| if s == slot { edit(d) })), ..Default::default() };
    built(sc, &mut h)
}

/// The statement of a trace built with a changed witness: keep the trace's
/// own nf, cm and root, with `edit` applied to the other public inputs.
pub fn with_public(b: &mut Built, edit: impl Fn(&mut Public)) {
    edit(&mut b.public);
}

pub fn one() -> Felt {
    Felt::ONE
}
