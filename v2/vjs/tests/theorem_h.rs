//! The conditions A4a to A4d of Theorem H (compact-v2 SPEC 12.4), re-derived
//! for the VJS layout (SPEC-DELTA-V2-VALUE 5.4) and measured on the AIR:
//!
//! - A4a: every constraint reads rows at offsets 0 and 1 only, plus public
//!   columns. The AIR's two halves take nothing but T(x), T(g·x) and public
//!   data (their signatures; `tests/equivalence.rs` holds them to one rational
//!   function), and every row a per-row constraint names is a witness row.
//! - A4b: every committed column keeps at least 4q + 6 unread rows: the
//!   transition zerofier's last root is the transition W - 2 -> W - 1, every
//!   event row and every reset link is below W - 1, and the 198 rows W..n are
//!   read by no constraint (198 = 4 × 48 + 6 for V48; V36 asks 150).
//! - A4c: the composition degree. Each constraint's numerator, measured by
//!   interpolation on a random trace, has at most degree 32,633 (the rounds:
//!   a period-32 selector of degree 3,968 times the S-box, 7 × 4,095); over
//!   Z_T (degree 3,897) that is 28,736, below 32,089 = (k - 1)m + n at k = 8
//!   (V48; 32,257 for V36). No numerator reaches 36,601, the degree a product
//!   of two period-32 selectors with the S-box would have. An event over its
//!   one row: at most 16,379. The composition of every honest scenario is
//!   measured too.
//! - A4d: no constraint reads the 3 mask columns: the prover hands the AIR the
//!   w_c = 61 constrained columns only.
//! - The Galois-closure step: g has order 4,096 and g^3 != 1.
#![cfg(feature = "prover")]
mod common;

use common::*;
use p01_compact_v2::domain::SHIFT;
use p01_compact_v2::ntt;
use p01_compact_v2::params::{ProfileV36, ProfileV48, MASK_COLUMNS};
use p01_compact_v2::prover::{AirProver, TraceLde};
use p01_compact_v2::shape::{FixedArray, Shape};
use p01_ext3::{Ext3, Felt};
use p01_vjs::air::row_indicators;
use p01_vjs::constraints::{self as c, periodic_from_indicators, Periodic, NUM_TRANSITION};
use p01_vjs::layout::*;
use p01_vjs::native::pi;
use p01_vjs::VjsAir;

fn degree(v: &[Felt]) -> usize {
    let coeffs = ntt::coset_interpolate(v, SHIFT);
    coeffs.iter().rposition(|x| !x.is_zero()).unwrap_or(0)
}

fn degree_ext(v: &[Ext3]) -> usize {
    let coeffs = ntt::coset_interpolate_ext(v, SHIFT);
    coeffs.iter().rposition(|x| !x.is_zero()).unwrap_or(0)
}

#[test]
fn a4b_no_constraint_reads_a_row_at_or_after_the_last_witness_row() {
    for &r in EVENT_ROWS.iter() {
        assert!(r + 1 < WITNESS_ROWS, "event row {r} reads row {}", r + 1);
    }
    for g in CARRY_GROUPS.iter() {
        for &s in g.resets {
            assert!(link_row(s) + 1 < WITNESS_ROWS);
        }
    }
    let last_event = *EVENT_ROWS.iter().max().unwrap();
    assert_eq!(last_event, link_row(PIN_SLOTS[1]));
    assert_eq!(last_event, 2_847);
    // The transition zerofier's roots: rows 0..W - 2 (the transition W - 2 -> W - 1 is the last).
    assert_eq!(<VjsAir<ProfileV48> as AirProver>::WITNESS_ROWS, 3_898);
    let unread = TRACE_ROWS - WITNESS_ROWS;
    assert_eq!(unread, 198);
    assert!(unread >= ProfileV48::MASK_ROWS_MIN && ProfileV48::MASK_ROWS_MIN == 4 * 48 + 6);
    assert!(unread >= ProfileV36::MASK_ROWS_MIN && ProfileV36::MASK_ROWS_MIN == 150);
    // The row budget: 87 slots of work fit, 3,898 rows in all.
    const { assert!(WORK_SLOTS * SLOT_ROWS <= WITNESS_ROWS) };
}

#[test]
fn a4c_every_constraint_numerator_and_the_composition_stay_below_the_bound() {
    type S = ProfileV48;
    let n = S::LDE_SIZE;
    let g = S::OMEGA_TRACE;
    let mut r = Felts::new("degrees");
    let cols: Vec<Vec<Felt>> = (0..W_C)
        .map(|_| {
            let coeffs: Vec<Felt> = (0..S::TRACE_LEN).map(|_| r.next()).collect();
            ntt::coset_evaluate(&coeffs, S::LDE_LOG2, SHIFT)
        })
        .collect();
    let mut xs = Vec::with_capacity(n);
    let mut x = SHIFT;
    for _ in 0..n {
        xs.push(x);
        x *= S::OMEGA_LDE;
    }
    let lde = TraceLde::<S>::new(&cols, &xs).unwrap();
    let pf: [Felt; pi::COUNT] = core::array::from_fn(|_| r.next());
    let reset_pts: Vec<Vec<Felt>> =
        CARRY_GROUPS.iter().map(|grp| grp.resets.iter().map(|&s| g.exp(link_row(s) as u64)).collect()).collect();
    let mut trans: Vec<Vec<Felt>> = (0..NUM_TRANSITION).map(|_| Vec::with_capacity(n)).collect();
    let mut evs: Vec<(usize, usize, c::Form, Vec<Felt>)> = Vec::new();
    for e in 0..NUM_EVENT_ROWS {
        c::events(e, |ch, form| evs.push((e, ch, form, Vec::with_capacity(n))));
    }
    let mut cur = [Felt::ZERO; W_C];
    let mut nxt = [Felt::ZERO; W_C];
    for (p, &xp) in xs.iter().enumerate() {
        for k in 0..W_C {
            cur[k] = lde.cur(k, p);
            nxt[k] = lde.next(k, p);
        }
        let ind = row_indicators(xp, g, |d| p01_vjs::air::batch_inv_in_place(d, |v: Felt| v.inv())).unwrap();
        let per: Periodic<Felt> = periodic_from_indicators(&ind);
        let reset: [Felt; 11] = core::array::from_fn(|k| reset_pts[k].iter().fold(Felt::ONE, |a, &r| a * (xp - r)));
        for (t, v) in c::transition_values(&per, &reset, &cur, &nxt).iter().enumerate() {
            trans[t].push(*v);
        }
        for (_, _, form, v) in evs.iter_mut() {
            v.push(c::eval_form(*form, &cur, &nxt, &pf));
        }
    }
    let zt = WITNESS_ROWS - 1; // deg Z_T
    let mut max_t = 0;
    for (t, v) in trans.iter().enumerate() {
        let d = degree(v);
        assert!(d < zt + S::COMPOSITION_DEGREE_BOUND, "transition {t}: numerator degree {d}");
        max_t = max_t.max(d);
    }
    assert_eq!(max_t, 3_968 + 7 * 4_095, "the rounds: one period-32 selector times the S-box");
    assert!(max_t < 2 * 3_968 + 7 * 4_095, "no two selectors with the S-box");
    assert_eq!(max_t - zt, 28_736);
    // V36's bound (32,257) is no smaller than V48's (32,089): V48's is the one to meet.
    const { assert!(ProfileV48::COMPOSITION_DEGREE_BOUND <= ProfileV36::COMPOSITION_DEGREE_BOUND) };
    assert!(max_t - zt < ProfileV48::COMPOSITION_DEGREE_BOUND);
    let mut max_e = 0;
    for (e, ch, form, v) in evs.iter() {
        let d = degree(v);
        assert!(d >= 1 || v.iter().all(|x| x.is_zero()), "event {e}/{ch} {form:?}");
        max_e = max_e.max(d);
    }
    assert!(max_e - 1 < 16_380, "an event over its row: {max_e}");
    println!("A4c: max transition numerator {max_t}, over Z_T {}, max event numerator {max_e}", max_t - zt);
}

#[test]
fn a4c_the_composition_of_every_honest_scenario_is_below_the_bound() {
    type S = ProfileV48;
    let mut worst = 0;
    for (name, sc) in scenarios() {
        let b = honest(&sc);
        let mut cols = b.trace.columns.clone();
        // Any mask rows: the AIR holds for every value of them (A4b).
        let mut r = Felts::new(name);
        let lde: Vec<Vec<Felt>> = cols
            .iter_mut()
            .map(|c| {
                c.resize(S::TRACE_LEN, Felt::ZERO);
                for v in c[WITNESS_ROWS..].iter_mut() {
                    *v = r.next();
                }
                let mut k = c.clone();
                ntt::intt(&mut k, S::OMEGA_TRACE);
                ntt::coset_evaluate(&k, S::LDE_LOG2, SHIFT)
            })
            .collect();
        let mut xs = Vec::with_capacity(S::LDE_SIZE);
        let mut x = SHIFT;
        for _ in 0..S::LDE_SIZE {
            xs.push(x);
            x *= S::OMEGA_LDE;
        }
        let view = TraceLde::<S>::new(&lde, &xs).unwrap();
        let mut alphas = <S as Shape>::Alphas::filled(Ext3::ZERO);
        for a in alphas.as_mut().iter_mut() {
            *a = Ext3::new(r.next(), r.next(), r.next());
        }
        let pfe = statement::<S>(&b.public).to_felts().unwrap();
        let q = <VjsAir<S> as AirProver>::composition_on_lde(&view, &alphas, &pfe);
        let d = degree_ext(&q);
        assert!(d < S::COMPOSITION_DEGREE_BOUND, "{name}: {d}");
        assert!(d <= 28_736, "{name}: {d}");
        worst = worst.max(d);
    }
    println!("A4c: the highest composition degree over the honest scenarios is {worst}");
}

#[test]
fn a4d_the_air_reads_the_constrained_columns_only() {
    assert_eq!(ProfileV48::CONSTRAINED_COLUMNS, W_C);
    assert_eq!(ProfileV48::TRACE_TREE_WIDTH, W_C + MASK_COLUMNS);
    // The prover's view of the trace takes exactly the w_c constrained columns.
    let n = ProfileV48::LDE_SIZE;
    let cols = vec![vec![Felt::ZERO; n]; W_C + MASK_COLUMNS];
    let xs = vec![Felt::ONE; n];
    assert!(TraceLde::<ProfileV48>::new(&cols, &xs).is_none(), "the mask columns are not AIR columns");
    assert!(TraceLde::<ProfileV48>::new(&cols[..W_C], &xs).is_some());
}

#[test]
fn the_galois_closure_step_holds_at_n_4096() {
    let g = ProfileV48::OMEGA_TRACE;
    assert_eq!(g.exp(4_096), Felt::ONE);
    assert_ne!(g.exp(2_048), Felt::ONE);
    assert_ne!(g.exp(3), Felt::ONE);
}
