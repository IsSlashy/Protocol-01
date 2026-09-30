//! The two halves of the AIR compute one polynomial, and the row-wise checker
//! sees what they see.
//!
//! - On a random trace (no constraint holds), the prover's composition at a
//!   point of the LDE domain equals the verifier's `quotient_at_z` evaluated at
//!   that same point from the trace's values there and one row on: both are the
//!   same rational function, so a constraint present in one half and missing in
//!   the other shows here.
//! - On every honest scenario, the row-wise checker finds no failure; changing
//!   one cell makes it fail (positive control).
#![cfg(feature = "prover")]
mod common;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::domain::SHIFT;
use p01_compact_v2::ntt;
use p01_compact_v2::params::{ProfileV36, ProfileV48};
use p01_compact_v2::prover::{AirProver, TraceLde};
use p01_compact_v2::shape::{FixedArray, Shape};
use p01_ext3::{Ext3, Felt};
use p01_vjs::layout::*;
use p01_vjs::trace::check_trace;
use p01_vjs::VjsAir;

fn random_lde<S: Shape>(tag: &str) -> (Vec<Vec<Felt>>, Vec<Felt>) {
    let mut r = Felts::new(tag);
    let cols: Vec<Vec<Felt>> = (0..W_C)
        .map(|_| {
            let coeffs: Vec<Felt> = (0..S::TRACE_LEN).map(|_| r.next()).collect();
            ntt::coset_evaluate(&coeffs, S::LDE_LOG2, SHIFT)
        })
        .collect();
    let mut xs = Vec::with_capacity(S::LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..S::LDE_SIZE {
        xs.push(x);
        x *= S::OMEGA_LDE;
    }
    (cols, xs)
}

fn halves_agree<S: Shape>(tag: &str) {
    let (cols, xs) = random_lde::<S>(tag);
    let lde = TraceLde::<S>::new(&cols, &xs).expect("lde");
    let mut r = Felts::new(&format!("{tag}-alpha"));
    let mut alphas = S::Alphas::filled(Ext3::ZERO);
    for a in alphas.as_mut().iter_mut() {
        *a = Ext3::new(r.next(), r.next(), r.next());
    }
    let mut pi = S::PiFelts::filled(Felt::ZERO);
    for v in pi.as_mut().iter_mut() {
        *v = r.next();
    }
    let q = <VjsAir<S> as AirProver>::composition_on_lde(&lde, &alphas, &pi);
    assert_eq!(q.len(), S::LDE_SIZE);
    // Points spread over the domain, and every residue of the period-32 tables.
    let step = S::LDE_SIZE / 97;
    let mut checked = 0;
    for k in 0..97 {
        let p = (k * step + k * 13) % S::LDE_SIZE;
        let mut cur = S::Cols::filled(Ext3::ZERO);
        let mut next = S::Cols::filled(Ext3::ZERO);
        for c in 0..W_C {
            cur.as_mut()[c] = Ext3::from_base(lde.cur(c, p));
            next.as_mut()[c] = Ext3::from_base(lde.next(c, p));
        }
        let v = <VjsAir<S> as AirV2>::quotient_at_z(Ext3::from_base(xs[p]), &cur, &next, &alphas, &pi).expect("off H");
        assert_eq!(v, q[p], "point {p}");
        checked += 1;
    }
    assert_eq!(checked, 97);
    // Positive control: another set of coefficients gives another value.
    let mut other = alphas;
    other.as_mut()[p01_vjs::constraints::C_EVENT] += Ext3::ONE;
    let p = 5;
    let mut cur = S::Cols::filled(Ext3::ZERO);
    let mut next = S::Cols::filled(Ext3::ZERO);
    for c in 0..W_C {
        cur.as_mut()[c] = Ext3::from_base(lde.cur(c, p));
        next.as_mut()[c] = Ext3::from_base(lde.next(c, p));
    }
    let v = <VjsAir<S> as AirV2>::quotient_at_z(Ext3::from_base(xs[p]), &cur, &next, &other, &pi).unwrap();
    assert_ne!(v, q[p]);
}

#[test]
fn prover_and_verifier_compute_one_polynomial_on_v48() {
    halves_agree::<ProfileV48>("eq-v48");
}

#[test]
fn prover_and_verifier_compute_one_polynomial_on_v36() {
    halves_agree::<ProfileV36>("eq-v36");
}

#[test]
fn the_checker_finds_nothing_on_every_honest_scenario() {
    for (name, sc) in scenarios() {
        let b = honest(&sc);
        let fails = check_trace(&b.trace.columns, &b.public);
        assert!(fails.is_empty(), "{name}: {:?}", &fails[..fails.len().min(8)]);
    }
}

#[test]
fn the_checker_sees_one_changed_cell() {
    let sc = payment();
    let mut b = honest(&sc);
    b.trace.columns[S + 3][load_row(20) + 9] += Felt::ONE;
    let fails = check_trace(&b.trace.columns, &b.public);
    assert!(!fails.is_empty());
}
