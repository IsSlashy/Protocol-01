//! The composition polynomial on a quarter of D0 (founder decision D21, run2
//! of the frontier run, 2026-11-08). The prover evaluates q on D_q, the
//! 32,768 points 7·omega^(4p) (every fourth point of D0, |D0| = 131,072), and
//! refuses a broken witness with a row-by-row check of every constraint
//! before it proves. These tests hold the two facts that change rests on:
//!
//! - for every honest scenario of `common::contrasting` (15 witnesses), with
//!   random mask rows and composition coefficients, the interpolant of q's
//!   values on the quarter coset has the coefficients the interpolant of its
//!   values on all of D0 has, and both stop below 31,907: q has degree at
//!   most 28,790 (`tests/theorem_h.rs`), below 32,768, so its values on
//!   32,768 points determine it;
//! - the quarter coset's tail check alone cannot refuse every broken witness.
//!   A witness that moves the balance column (BAL) on the 862 last witness
//!   transitions, by amounts chosen in the kernel of the 861 x 862
//!   Vandermonde system of the tail coefficients 31,907..32,767, leaves the
//!   quarter-coset interpolant of q with no coefficient at 31,907 or above,
//!   while the D0 interpolant has some. The row check names exactly those 862
//!   transitions, and `prove` refuses the witness. A second witness does the
//!   same with a Poseidon2 round constraint (lane 0, id 0, of degree 7 in the
//!   state): the permutation is run on from a state moved on lane 0 after
//!   each of the 862 last round transitions of the idle slots, so that only
//!   that constraint fails, by amounts in the same kernel.
//!
//! And the two facts the row check's coverage rests on (SPEC-DELTA-V2-VALUE
//! 5.4, the composition of `VjsAir::composition_on_lde`): the period-32
//! columns the composition evaluates off the trace domain take, at g^i, the
//! values of `periodic_at_row(i mod 32)` that the row check uses, and every
//! event row names each channel at most once (each channel's residue at an
//! event row is one form's value, not a sum of forms).
//!
//! On the prover of D21: the AIR's composition on the view of D_q is its
//! composition on D0 at every fourth point; the row check holds on every
//! honest scenario, reads the statement's public inputs, and is what refuses
//! the aliasing witness (the VJS AIR with the row check removed proves it,
//! and the verifier refuses that proof at phase 2).
#![cfg(feature = "prover")]
mod common;

use common::faults::{d0_columns, d0_points, q_on_d0, random_alphas, tail_is_zero};
use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::domain::SHIFT;
use p01_compact_v2::ntt;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::prover::{composition_domain_size, composition_domain_stride, prove, AirProver, ProverInput, Trace, TraceLde};
use p01_compact_v2::shape::Shape;
use p01_compact_v2::{Error, Ext, Felt};
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::air::{batch_inv_in_place, row_indicators};
use p01_vjs::constraints::{
    events, periodic_at_row, periodic_from_indicators, round_constraints, Periodic, CHANNELS, C_RANGE_ACC, C_ROUND,
};
use p01_vjs::layout::S as STATE;
use p01_vjs::layout::*;
use p01_vjs::trace::{check_rows, check_trace, Built, Failure};
use p01_vjs::VjsAir;

type S = ProfileV61;

/// Positions of D0 per point of the quarter coset.
const STRIDE: usize = 4;
/// |D_q|: the smallest power of two above the composition degree bound.
const QUARTER: usize = 32_768;

/// The values at every fourth point of D0, which is the coset 7·<omega^4>
/// in its natural order.
fn quarter_of(q: &[Ext]) -> Vec<Ext> {
    q.iter().step_by(STRIDE).copied().collect()
}

#[test]
fn the_quarter_coset_is_the_coset_its_interpolation_assumes() {
    assert_eq!(S::LDE_SIZE / STRIDE, QUARTER);
    assert_eq!(S::COMPOSITION_DEGREE_BOUND.next_power_of_two(), QUARTER);
    // Position 4p of D0 is 7·(omega^4)^p, and omega^4 is the root of unity a
    // 32,768-point coset interpolation uses: the same felt, not just one of
    // the same order.
    assert_eq!(ntt::root_of_unity(QUARTER.trailing_zeros()), S::OMEGA_LDE.exp(STRIDE as u64));
    // g = omega^32 = (omega^4)^8: the trace generator is in the quarter
    // coset's group, so g·x of a quarter-coset point is a quarter-coset point.
    assert_eq!(S::OMEGA_TRACE, S::OMEGA_LDE.exp(STRIDE as u64).exp(8));
    // The degree q reaches on an honest witness (tests/theorem_h.rs), the
    // bound the prover checks, and the quarter coset's size.
    const { assert!(28_790 < ProfileV61::COMPOSITION_DEGREE_BOUND && ProfileV61::COMPOSITION_DEGREE_BOUND < QUARTER) };
}

#[test]
fn the_quarter_coset_gives_the_d0_coefficients_for_every_scenario() {
    let list = contrasting();
    assert_eq!(list.len(), 15);
    for (name, sc) in list {
        let b = honest(&sc);
        assert!(check_trace(&b.trace.columns, &b.public).is_empty(), "{name}: an honest witness");
        let q = q_on_d0(&b, &format!("quarter-{name}"));
        let full = ntt::coset_interpolate_ext(&q, SHIFT);
        let quarter = ntt::coset_interpolate_ext(&quarter_of(&q), SHIFT);
        assert_eq!(quarter.len(), QUARTER);
        assert!(tail_is_zero(&full), "{name}: D0 interpolant at or above the bound");
        assert!(tail_is_zero(&quarter), "{name}: quarter-coset interpolant at or above the bound");
        let bound = S::COMPOSITION_DEGREE_BOUND;
        assert!(full[..bound] == quarter[..bound], "{name}: the two interpolants differ");
        assert!(full[..bound].iter().any(|c| !c.is_zero()), "{name}: q is not zero");
    }
}

/// The transitions whose BAL carry the aliasing witness breaks: the
/// (|D_q| - bound) + 1 = 862 last witness transitions, 2,981 -> 2,982 up to
/// 3,842 -> 3,843.
fn alias_transitions() -> core::ops::RangeInclusive<usize> {
    let last = WITNESS_ROWS - 2;
    let count = QUARTER - S::COMPOSITION_DEGREE_BOUND + 1;
    last + 1 - count..=last
}

/// A built witness whose BAL column is moved on rows 2,982..3,843 so that q
/// aliases on the quarter coset.
///
/// Moving the BAL values of the trace by u_r (u = 0 off rows 2,982..3,843)
/// adds alpha·gate(X)·(E(gX) - E(X))/Z_T(X) to q, E = sum_r u_r L_r with L_r
/// the Lagrange basis of the trace domain and gate the product of (X - g^l)
/// over BAL's reset links (the BAL carry is (BAL' - BAL)·gate, and nothing
/// else reads BAL on those rows). With L_r(gX) = L_(r-1)(X), L_r(X) =
/// (g^r/n)(X^n - 1)/(X - g^r) and X^n - 1 = Z_T·P, P = prod_(i >= W-1)
/// (X - g^i), that is a polynomial of degree at most 257 plus, for each j in
/// T = 2,981..3,842, a pole at g^j of residue (alpha/n)·w_j·d_j, where w_j =
/// g^j·P(g^j)·gate(g^j) and d_j = u_(j+1) - u_j (the transition out of row
/// 3,843 has no pole: P(g^3,843) = 0).
///
/// On a coset c·<omega_N> with g^N = 1, the interpolant of 1/(X - g^j) has
/// coefficient g^(-j(k+1))/(c^N - 1) at index k. So with y_j = g^(-j), the
/// quarter coset's tail coefficients k = 31,907..32,767 are proportional to
/// sum_j R_j y_j^(k+1): 861 equations in 862 residues. Their kernel is
/// R_j = y_j^(-31,908) / prod_(l != j)(y_j - y_l), the divided-difference
/// identity sum_j y_j^s / prod_(l != j)(y_j - y_l) = 0 for s < 861. On D0 the
/// tail runs over 99,165 consecutive exponents, every residue mod 4,096: the
/// tail is zero there only if every R_j is.
fn aliasing_witness() -> Built {
    let mut b = honest(&payment());
    let g = S::OMEGA_TRACE;
    let t: Vec<usize> = alias_transitions().collect();
    assert_eq!((t.len(), t[0], *t.last().unwrap()), (862, 2_981, 3_842));
    // Nothing but the BAL carry reads rows 2,982..3,843: every event row reads
    // rows e and e + 1 <= 2,848, and BAL's resets are links below 2,981.
    assert!(EVENT_ROWS.iter().all(|&e| e + 1 < t[0] + 1));
    let bal = CARRY_GROUPS.last().unwrap();
    assert!(bal.start == BAL && bal.len == 1 && !bal.path_free);
    let resets: Vec<usize> = bal.resets.iter().map(|&s| link_row(s)).collect();
    assert!(resets.iter().all(|&l| l < t[0]));
    // The BAL carry at transition j is d_j·gate(g^j): d_j = c_j / gate(g^j),
    // the same felts as w_j = g^j·P(g^j)·gate(g^j) above.
    let c = kernel_values(&t);
    let mut u = Felt::ZERO;
    for (a, &j) in t.iter().enumerate() {
        let x = g.exp(j as u64);
        let mut gate = Felt::ONE;
        for &l in &resets {
            gate *= x - g.exp(l as u64);
        }
        let d = c[a] * gate.inv().unwrap();
        assert!(!d.is_zero());
        u += d;
        b.trace.columns[BAL][j + 1] += u;
    }
    b
}

/// For 862 distinct witness transitions `t` (roots g^j of Z_T), the values
/// c_j that one transition constraint must take there, and 0 at every other
/// root, for q to alias on the quarter coset: the pole of C/Z_T at g^j has
/// residue c_j·g^j·P(g^j)/n (Z_T'(g^j) = n·g^(-j)/P(g^j), P = prod_(i >=
/// W-1) (X - g^i)), so c_j = rho_j / (g^j·P(g^j)) with rho_j =
/// y_j^(-31,908) / prod_(l != j)(y_j - y_l), y_j = g^(-j), the kernel of the
/// tail's 861 x 862 Vandermonde system (`aliasing_witness`). The
/// divided-difference identity holds for any distinct nodes, consecutive or
/// not.
fn kernel_values(t: &[usize]) -> Vec<Felt> {
    let g = S::OMEGA_TRACE;
    let n = TRACE_ROWS;
    assert_eq!(t.len(), QUARTER - S::COMPOSITION_DEGREE_BOUND + 1);
    assert!(t.windows(2).all(|w| w[0] < w[1]) && *t.last().unwrap() <= WITNESS_ROWS - 2, "distinct roots of Z_T");
    let y: Vec<Felt> = t.iter().map(|&j| g.exp((n - j) as u64)).collect();
    let m0 = (S::COMPOSITION_DEGREE_BOUND + 1) as u64;
    t.iter()
        .enumerate()
        .map(|(a, &j)| {
            let mut den = Felt::ONE;
            for (l, &yl) in y.iter().enumerate() {
                if l != a {
                    den *= y[a] - yl;
                }
            }
            // rho_j = y_j^(-m0) / den = g^(j·m0) / den.
            let rho = g.exp((j as u64 * m0) % n as u64) * den.inv().unwrap();
            let x = g.exp(j as u64);
            let mut w = x;
            for i in WITNESS_ROWS - 1..n {
                w *= x - g.exp(i as u64);
            }
            rho * w.inv().unwrap()
        })
        .collect()
}

/// The period-32 columns of slot row `r` as felts (the row check's table).
fn periodic_felts(r: usize) -> Periodic<Felt> {
    let p = periodic_at_row(r);
    let f = Felt::from_u64_reduced;
    Periodic {
        rc: p.rc.map(f),
        load: f(p.load),
        full: f(p.full),
        part: f(p.part),
        link: f(p.link),
        acc: f(p.acc),
        hold: f(p.hold),
        dig: f(p.dig),
    }
}

/// The transitions the round alias breaks: the 862 last witness transitions
/// that are not a slot's link (slot row 31, where no round constraint is
/// enforced): 2,953..3,842 less the 28 links among them, all in idle slots
/// after the last event row.
fn round_alias_transitions() -> Vec<usize> {
    let count = QUARTER - S::COMPOSITION_DEGREE_BOUND + 1;
    let mut t: Vec<usize> = (0..WITNESS_ROWS - 1).rev().filter(|j| j % SLOT_ROWS != ROW_LINK).take(count).collect();
    t.reverse();
    t
}

/// A built witness whose Poseidon2 state is moved so that only the round
/// constraint of lane 0 (id `C_ROUND`) fails, at each transition j of
/// `round_alias_transitions`, by c_j of `kernel_values`: from row 2,954 on,
/// row j + 1's state is the round of row j's state (as moved) plus c_j on
/// lane 0, and a link (no round constraint) leaves the next slot's load row
/// as it was. The 11 other lanes' round constraints hold (each takes the
/// round of the moved state), and nothing else reads the state on those
/// rows (no event row reads a row after 2,848; the path selector is zero at
/// the idle links), so the row check must name exactly those 862 transitions
/// of id 0.
fn round_aliasing_witness() -> Built {
    let mut b = honest(&payment());
    let t = round_alias_transitions();
    assert_eq!((t.len(), t[0], *t.last().unwrap()), (862, 2_953, 3_842));
    assert!(EVENT_ROWS.iter().all(|&e| e + 1 < t[0] + 1));
    // One round selector on every round transition, none at a link.
    for r in 0..SLOT_ROWS {
        let p = periodic_at_row(r);
        assert_eq!(p.load + p.full + p.part, u64::from(r != ROW_LINK), "slot row {r}");
    }
    let c = kernel_values(&t);
    let cols = &mut b.trace.columns;
    for (a, &j) in t.iter().enumerate() {
        let cur: [Felt; W_C] = core::array::from_fn(|k| cols[k][j]);
        let mut nxt: [Felt; W_C] = core::array::from_fn(|k| cols[k][j + 1]);
        for k in 0..12 {
            nxt[STATE + k] = Felt::ZERO;
        }
        // With the next state at zero, lane k's round constraint is minus the
        // round's lane k (one selector is 1, the two others 0).
        let minus_round = round_constraints(&periodic_felts(j % SLOT_ROWS), &cur, &nxt);
        assert!(!c[a].is_zero());
        for (k, v) in minus_round.iter().enumerate() {
            cols[STATE + k][j + 1] = if k == 0 { c[a] - *v } else { -*v };
        }
    }
    b
}

#[test]
fn a_witness_that_aliases_on_the_quarter_coset_is_refused() {
    let b = aliasing_witness();
    // The row check names exactly the 862 BAL carry transitions.
    let bal_carry = C_RANGE_ACC - 1;
    let want: Vec<Failure> = alias_transitions().map(|row| Failure::Transition { id: bal_carry, row }).collect();
    assert_eq!(check_trace(&b.trace.columns, &b.public), want);
    // q is not a polynomial: its D0 interpolant reaches the bound, while its
    // quarter-coset interpolant stops below it, so a tail check on the
    // quarter coset alone would take q for a polynomial of degree < 31,907.
    let q = q_on_d0(&b, "alias");
    let full = ntt::coset_interpolate_ext(&q, SHIFT);
    let quarter = ntt::coset_interpolate_ext(&quarter_of(&q), SHIFT);
    assert!(!tail_is_zero(&full), "the D0 interpolant reaches the bound");
    assert!(tail_is_zero(&quarter), "the quarter-coset interpolant stops below the bound");
    // And the prover refuses the witness.
    assert_eq!(prove_built::<S>(&b, "alias").err(), Some(Error::Air));
}

#[test]
fn a_round_constraint_witness_that_aliases_on_the_quarter_coset_is_refused() {
    let b = round_aliasing_witness();
    // The row check names exactly the 862 round transitions of lane 0.
    let want: Vec<Failure> = round_alias_transitions().into_iter().map(|row| Failure::Transition { id: C_ROUND, row }).collect();
    assert_eq!(check_trace(&b.trace.columns, &b.public), want);
    let q = q_on_d0(&b, "round-alias");
    let full = ntt::coset_interpolate_ext(&q, SHIFT);
    let quarter = ntt::coset_interpolate_ext(&quarter_of(&q), SHIFT);
    assert!(!tail_is_zero(&full), "the D0 interpolant reaches the bound");
    assert!(tail_is_zero(&quarter), "the quarter-coset interpolant stops below the bound");
    // Without the row check the prover makes a proof the verifier refuses at
    // phase 2; with it, `prove` refuses the witness before any draw.
    let st = statement::<S>(&b.public);
    let input = ProverInput { trace: &b.trace, public_inputs: &st, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let proof = prove::<NoRowCheck, H, _>(&input, &mut rng("round-alias-no-row-check")).expect("the tail check alone lets it through");
    assert_eq!(verify::<S>(&proof, &b.public).err(), Some(Error::Phase2Mismatch));
    assert_eq!(prove_built::<S>(&b, "round-alias").err(), Some(Error::Air));
}

/// The period-32 columns, in a fixed order: the 12 round constants, then
/// load, full, part, link, acc, hold, dig.
fn flatten<F: Copy>(p: &Periodic<F>) -> Vec<F> {
    let mut v = p.rc.to_vec();
    v.extend([p.load, p.full, p.part, p.link, p.acc, p.hold, p.dig]);
    v
}

#[test]
fn the_periodic_columns_of_the_composition_are_the_row_tables_on_the_trace_domain() {
    // The composition evaluates the period-32 columns at x off the trace
    // domain from the row indicators; interpolated from the quarter coset,
    // each is a polynomial of degree at most 128·31 = 3,968 whose value at
    // g^i is the row check's periodic_at_row(i mod 32).
    let g = S::OMEGA_TRACE;
    assert_eq!(ntt::root_of_unity(TRACE_ROWS.trailing_zeros()), g);
    let w = ntt::root_of_unity(QUARTER.trailing_zeros());
    let mut cols: Vec<Vec<Felt>> = vec![Vec::with_capacity(QUARTER); 19];
    let mut x = SHIFT;
    for _ in 0..QUARTER {
        let ind = row_indicators(x, g, |d| batch_inv_in_place(d, |v: Felt| v.inv())).expect("off the trace domain");
        for (k, v) in flatten(&periodic_from_indicators(&ind)).into_iter().enumerate() {
            cols[k].push(v);
        }
        x *= w;
    }
    for (k, col) in cols.iter().enumerate() {
        let c = ntt::coset_interpolate(col, SHIFT);
        assert!(c[128 * 31 + 1..].iter().all(|v| v.is_zero()), "column {k} above degree 3,968");
        let on_h = ntt::coset_evaluate(&c[..TRACE_ROWS], TRACE_ROWS.trailing_zeros(), Felt::ONE);
        for (i, v) in on_h.iter().enumerate() {
            let want = Felt::from_u64_reduced(flatten(&periodic_at_row(i % SLOT_ROWS))[k]);
            assert_eq!(*v, want, "column {k} at row {i}");
        }
    }
}

#[test]
fn every_event_row_names_each_channel_at_most_once() {
    assert!(EVENT_ROWS.windows(2).all(|w| w[0] < w[1]), "distinct event rows, in order");
    for e in 0..NUM_EVENT_ROWS {
        let mut seen = [false; CHANNELS];
        events(e, |ch, form| {
            assert!(!seen[ch], "event row {e}: channel {ch} twice ({form:?})");
            seen[ch] = true;
        });
    }
}

#[test]
fn the_composition_on_d_q_is_the_composition_on_d0_at_every_fourth_point() {
    assert_eq!((composition_domain_size::<S>(), composition_domain_stride::<S>()), (QUARTER, STRIDE));
    let mut witnesses: Vec<(&str, Built)> =
        vec![("payment", honest(&payment())), ("claim", honest(&claim())), ("take-back of two", honest(&two_envelopes(0)))];
    // Whatever q is: the aliasing witnesses' q is not a polynomial.
    witnesses.push(("aliasing", aliasing_witness()));
    witnesses.push(("round aliasing", round_aliasing_witness()));
    for (name, b) in witnesses {
        let mut r = Felts::new(&format!("dq-{name}"));
        let cols = d0_columns(&b, &mut r);
        let xs = d0_points();
        let xq: Vec<Felt> = xs.iter().step_by(STRIDE).copied().collect();
        let alphas = random_alphas(&mut r);
        let pfe = statement::<S>(&b.public).to_felts().unwrap();
        let on_d0 = <VjsAir<S> as AirProver>::composition_on_lde(&TraceLde::<S>::new(&cols, &xs).unwrap(), &alphas, &pfe);
        let on_dq = <VjsAir<S> as AirProver>::composition_on_lde(&TraceLde::<S>::new(&cols, &xq).unwrap(), &alphas, &pfe);
        assert_eq!(on_dq.len(), QUARTER);
        assert!(on_dq == quarter_of(&on_d0), "{name}: q on D_q is q on D0 at every fourth point");
    }
}

#[test]
fn the_row_check_holds_on_every_honest_scenario_and_reads_the_statement() {
    for (name, sc) in contrasting() {
        let b = honest(&sc);
        let pfe = statement::<S>(&b.public).to_felts().unwrap();
        assert_eq!(pfe.as_ref(), &b.public.to_felts()[..], "{name}: the statement's felts are the public inputs");
        assert!(<VjsAir<S> as AirProver>::rows_hold(&b.trace, &pfe), "{name}");
    }
    // The payment's witness under the claim's public inputs: events fail.
    let (pay, other_b) = (honest(&payment()), honest(&claim()));
    assert!(!check_trace(&pay.trace.columns, &other_b.public).is_empty());
    let other = statement::<S>(&other_b.public).to_felts().unwrap();
    assert!(!<VjsAir<S> as AirProver>::rows_hold(&pay.trace, &other));
    // A trace that is not the witness rows: false, not a panic.
    let mut short = Trace { columns: pay.trace.columns.clone() };
    short.columns[BAL].pop();
    let own = statement::<S>(&pay.public).to_felts().unwrap();
    assert!(!<VjsAir<S> as AirProver>::rows_hold(&short, &own));
}

#[test]
fn the_row_check_reports_every_failure_or_stops_at_the_first() {
    // `check_rows` hands `on_fail` each constraint that fails, in row order,
    // while `on_fail` asks to go on, and returns false; it stops at the first
    // one when `on_fail` says stop (what `rows_hold` does). One witness breaks
    // transitions only (the aliasing witness: 862 BAL carries), the other
    // events only (the payment's rows under the claim's public inputs: the
    // transitions read no public input).
    let pay = honest(&payment());
    assert!(check_rows(&pay.trace.columns, &pay.public.to_felts(), |f| panic!("the honest payment fails {f:?}")));
    let alias = aliasing_witness();
    let round = round_aliasing_witness();
    let claim_public = honest(&claim()).public;
    let cases = [
        ("aliasing", &alias.trace.columns, &alias.public),
        ("round aliasing", &round.trace.columns, &round.public),
        ("payment under the claim's inputs", &pay.trace.columns, &claim_public),
    ];
    for (name, cols, public) in cases {
        let all = check_trace(cols, public);
        let transitions = all.iter().filter(|f| matches!(f, Failure::Transition { .. })).count();
        let events = all.iter().filter(|f| matches!(f, Failure::Event { .. })).count();
        match name {
            "aliasing" => assert_eq!((transitions, events), (alias_transitions().count(), 0)),
            "round aliasing" => assert_eq!((transitions, events), (round_alias_transitions().len(), 0)),
            _ => assert!(transitions == 0 && events >= 2, "{name}: {transitions} transitions, {events} events"),
        }
        let mut seen = Vec::new();
        let holds = check_rows(cols, &public.to_felts(), |f| {
            seen.push(f);
            true
        });
        assert!(!holds && seen == all, "{name}: every failure, and false");
        let mut calls = 0;
        let holds = check_rows(cols, &public.to_felts(), |_| {
            calls += 1;
            false
        });
        assert!(!holds && calls == 1, "{name}: stops at the first failure ({calls} calls)");
    }
}

/// The VJS AIR without its row check: `prove` with the tail check on D_q
/// alone.
struct NoRowCheck;

impl AirV2 for NoRowCheck {
    type Shape = S;
    const CIRCUIT_ID: u16 = <VjsAir<S> as AirV2>::CIRCUIT_ID;
    const NUM_PUBLIC_INPUTS: usize = <VjsAir<S> as AirV2>::NUM_PUBLIC_INPUTS;
    const NUM_CONSTRAINTS: usize = <VjsAir<S> as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(
        z: Ext,
        cur: &<S as Shape>::Cols,
        next: &<S as Shape>::Cols,
        alphas: &<S as Shape>::Alphas,
        pi: &<S as Shape>::PiFelts,
    ) -> Result<Ext, Error> {
        <VjsAir<S> as AirV2>::quotient_at_z(z, cur, next, alphas, pi)
    }
}

impl AirProver for NoRowCheck {
    const WITNESS_ROWS: usize = <VjsAir<S> as AirProver>::WITNESS_ROWS;
    fn rows_hold(_: &Trace, _: &<S as Shape>::PiFelts) -> bool {
        true
    }
    fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &<S as Shape>::Alphas, pi: &<S as Shape>::PiFelts) -> Vec<Ext> {
        <VjsAir<S> as AirProver>::composition_on_lde(lde, alphas, pi)
    }
}

#[test]
fn the_row_check_is_what_refuses_the_aliasing_witness() {
    let b = aliasing_witness();
    let st = statement::<S>(&b.public);
    assert!(!<VjsAir<S> as AirProver>::rows_hold(&b.trace, &st.to_felts().unwrap()));
    // Without the row check, the prover takes the aliased q for a polynomial
    // below the bound and makes a proof, which the verifier refuses at phase
    // 2. With it, `prove` refuses the witness before any draw.
    let input = ProverInput { trace: &b.trace, public_inputs: &st, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    let proof = prove::<NoRowCheck, H, _>(&input, &mut rng("alias-no-row-check")).expect("the tail check alone lets it through");
    assert_eq!(proof.len(), S::PROOF_BYTES);
    assert_eq!(verify::<S>(&proof, &b.public).err(), Some(Error::Phase2Mismatch));
    assert_eq!(prove_built::<S>(&b, "alias-no-row-check").err(), Some(Error::Air));
}
