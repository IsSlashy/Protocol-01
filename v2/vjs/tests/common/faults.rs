//! Helpers of the negative tests: the row-wise checker must name the
//! constraint a faulty trace breaks, the AIR's composition polynomial on all
//! of D0 must reach the degree bound (q is not a polynomial below it: the
//! refusal of the prover before founder decision D21, which reads no row
//! check), and `prove` must refuse the trace (since D21 through its row check,
//! `AirProver::rows_hold`, before any draw).
#![allow(dead_code)]

use super::*;
use p01_compact_v2::domain::SHIFT;
use p01_compact_v2::ntt;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::prover::{AirProver, TraceLde};
use p01_compact_v2::shape::FixedArray;
use p01_compact_v2::{Error, Ext};
use p01_vjs::constraints::{Form, C_CARRY};
use p01_vjs::layout::{CARRY_GROUPS, WITNESS_ROWS};
use p01_vjs::trace::{check_trace, Built, Carry, Failure, Hooks};

/// The honest proof of this trace must exist (positive control).
pub fn accepted(b: &Built, tag: &str) {
    let fails = check_trace(&b.trace.columns, &b.public);
    assert!(fails.is_empty(), "{tag}: the checker finds {:?}", &fails[..fails.len().min(6)]);
    let proof = prove_built::<ProfileV61>(b, tag).unwrap_or_else(|e| panic!("{tag}: honest proof refused: {e:?}"));
    verify::<ProfileV61>(&proof, &b.public).unwrap_or_else(|e| panic!("{tag}: honest proof not verified: {e:?}"));
}

/// `prove` refuses the trace, and the checker's failures satisfy `named`.
///
/// Two witnesses of the refusal that share no code path: the row check
/// (`check_trace` lists what `rows_hold` stops at) and the composition
/// polynomial on all of D0 (`d0_tail_reaches_the_bound`, the old prover's
/// refusal, computed by `composition_on_lde`, not by the row check).
pub fn refused(b: &Built, tag: &str, named: impl Fn(&Failure) -> bool) -> Vec<Failure> {
    let fails = check_trace(&b.trace.columns, &b.public);
    assert!(!fails.is_empty(), "{tag}: the checker finds nothing");
    assert!(fails.iter().any(&named), "{tag}: no failure of the named kind in {:?}", &fails[..fails.len().min(8)]);
    assert!(b.trace.is_well_formed::<ProfileV61>(WITNESS_ROWS), "{tag}: not the AIR's witness rows");
    assert!(d0_tail_reaches_the_bound(b, tag), "{tag}: q on D0 stops below the bound, a polynomial");
    let pf = statement::<ProfileV61>(&b.public).to_felts().expect("canonical public inputs");
    assert!(!<VjsAir<ProfileV61> as AirProver>::rows_hold(&b.trace, &pf), "{tag}: the row check holds");
    let r = prove_built::<ProfileV61>(b, tag);
    assert_eq!(r.err(), Some(Error::Air), "{tag}: prove did not refuse");
    fails
}

/// The points of D0 in natural order: x_p = 7·omega^p.
pub fn d0_points() -> Vec<Felt> {
    let mut xs = Vec::with_capacity(ProfileV61::LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..ProfileV61::LDE_SIZE {
        xs.push(x);
        x *= ProfileV61::OMEGA_LDE;
    }
    xs
}

/// The constrained columns of a built witness on D0 (natural order), with
/// mask rows drawn from `r`, as `prove` lays them out.
pub fn d0_columns(b: &Built, r: &mut Felts) -> Vec<Vec<Felt>> {
    b.trace
        .columns
        .iter()
        .map(|c| {
            let mut c = c.clone();
            c.resize(ProfileV61::TRACE_LEN, Felt::ZERO);
            for v in c[WITNESS_ROWS..].iter_mut() {
                *v = r.next();
            }
            ntt::intt(&mut c, ProfileV61::OMEGA_TRACE);
            ntt::coset_evaluate(&c, ProfileV61::LDE_LOG2, SHIFT)
        })
        .collect()
}

pub fn random_alphas(r: &mut Felts) -> <ProfileV61 as Shape>::Alphas {
    let mut alphas = <ProfileV61 as Shape>::Alphas::filled(Ext::ZERO);
    for a in alphas.as_mut().iter_mut() {
        *a = Ext::new(r.next(), r.next(), r.next(), r.next());
    }
    alphas
}

/// q on all of D0 for a built witness, random mask rows and coefficients.
pub fn q_on_d0(b: &Built, tag: &str) -> Vec<Ext> {
    let mut r = Felts::new(tag);
    let cols = d0_columns(b, &mut r);
    let xs = d0_points();
    let view = TraceLde::<ProfileV61>::new(&cols, &xs).expect("w_c columns on D0");
    let alphas = random_alphas(&mut r);
    let pfe = statement::<ProfileV61>(&b.public).to_felts().unwrap();
    let q = <VjsAir<ProfileV61> as AirProver>::composition_on_lde(&view, &alphas, &pfe);
    assert_eq!(q.len(), ProfileV61::LDE_SIZE);
    q
}

/// No coefficient at the composition degree bound (31,907) or above.
pub fn tail_is_zero(coeffs: &[Ext]) -> bool {
    coeffs[ProfileV61::COMPOSITION_DEGREE_BOUND..].iter().all(|c| c.is_zero())
}

/// The D0 interpolant of the AIR's q on this trace (random mask rows and
/// coefficients, from `tag`) has a coefficient at the bound or above: the
/// test the prover made before D21, on all 131,072 points, where no witness
/// that breaks a constraint can alias (`tests/composition_domain.rs`).
pub fn d0_tail_reaches_the_bound(b: &Built, tag: &str) -> bool {
    !tail_is_zero(&ntt::coset_interpolate_ext(&q_on_d0(b, &format!("d0-oracle-{tag}")), SHIFT))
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
