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
//!   transitions, and `prove` refuses the witness.
//!
//! And the two facts the row check's coverage rests on (SPEC-DELTA-V2-VALUE
//! 5.4, the composition of `VjsAir::composition_on_lde`): the period-32
//! columns the composition evaluates off the trace domain take, at g^i, the
//! values of `periodic_at_row(i mod 32)` that the row check uses, and every
//! event row names each channel at most once (each channel's residue at an
//! event row is one form's value, not a sum of forms).
#![cfg(feature = "prover")]
mod common;

use common::*;
use p01_compact_v2::domain::SHIFT;
use p01_compact_v2::ntt;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::prover::{AirProver, TraceLde};
use p01_compact_v2::shape::{FixedArray, Shape};
use p01_compact_v2::{Error, Ext, Felt};
use p01_vjs::air::{batch_inv_in_place, row_indicators};
use p01_vjs::constraints::{events, periodic_at_row, periodic_from_indicators, Periodic, CHANNELS, C_RANGE_ACC};
use p01_vjs::layout::*;
use p01_vjs::trace::{check_trace, Built, Failure};
use p01_vjs::VjsAir;

type S = ProfileV61;

/// Positions of D0 per point of the quarter coset.
const STRIDE: usize = 4;
/// |D_q|: the smallest power of two above the composition degree bound.
const QUARTER: usize = 32_768;

/// The points of D0 in natural order: x_p = 7·omega^p.
fn d0_points() -> Vec<Felt> {
    let mut xs = Vec::with_capacity(S::LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..S::LDE_SIZE {
        xs.push(x);
        x *= S::OMEGA_LDE;
    }
    xs
}

/// The constrained columns of a built witness on D0 (natural order), with
/// mask rows drawn from `r`, as `prove` lays them out.
fn d0_columns(b: &Built, r: &mut Felts) -> Vec<Vec<Felt>> {
    b.trace
        .columns
        .iter()
        .map(|c| {
            let mut c = c.clone();
            c.resize(S::TRACE_LEN, Felt::ZERO);
            for v in c[WITNESS_ROWS..].iter_mut() {
                *v = r.next();
            }
            ntt::intt(&mut c, S::OMEGA_TRACE);
            ntt::coset_evaluate(&c, S::LDE_LOG2, SHIFT)
        })
        .collect()
}

fn random_alphas(r: &mut Felts) -> <S as Shape>::Alphas {
    let mut alphas = <S as Shape>::Alphas::filled(Ext::ZERO);
    for a in alphas.as_mut().iter_mut() {
        *a = Ext::new(r.next(), r.next(), r.next(), r.next());
    }
    alphas
}

/// q on all of D0 for a built witness, random mask rows and coefficients.
fn q_on_d0(b: &Built, tag: &str) -> Vec<Ext> {
    let mut r = Felts::new(tag);
    let cols = d0_columns(b, &mut r);
    let xs = d0_points();
    let view = TraceLde::<S>::new(&cols, &xs).expect("w_c columns on D0");
    let alphas = random_alphas(&mut r);
    let pfe = statement::<S>(&b.public).to_felts().unwrap();
    let q = <VjsAir<S> as AirProver>::composition_on_lde(&view, &alphas, &pfe);
    assert_eq!(q.len(), S::LDE_SIZE);
    q
}

/// The values at every fourth point of D0, which is the coset 7·<omega^4>
/// in its natural order.
fn quarter_of(q: &[Ext]) -> Vec<Ext> {
    q.iter().step_by(STRIDE).copied().collect()
}

fn tail_is_zero(coeffs: &[Ext]) -> bool {
    coeffs[S::COMPOSITION_DEGREE_BOUND..].iter().all(|c| c.is_zero())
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
    let n = TRACE_ROWS;
    let t: Vec<usize> = alias_transitions().collect();
    assert_eq!((t.len(), t[0], *t.last().unwrap()), (862, 2_981, 3_842));
    // Nothing but the BAL carry reads rows 2,982..3,843: every event row reads
    // rows e and e + 1 <= 2,848, and BAL's resets are links below 2,981.
    assert!(EVENT_ROWS.iter().all(|&e| e + 1 < t[0] + 1));
    let bal = CARRY_GROUPS.last().unwrap();
    assert!(bal.start == BAL && bal.len == 1 && !bal.path_free);
    let resets: Vec<usize> = bal.resets.iter().map(|&s| link_row(s)).collect();
    assert!(resets.iter().all(|&l| l < t[0]));
    let y: Vec<Felt> = t.iter().map(|&j| g.exp((n - j) as u64)).collect();
    let m0 = (S::COMPOSITION_DEGREE_BOUND + 1) as u64;
    let d: Vec<Felt> = t
        .iter()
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
            for &l in &resets {
                w *= x - g.exp(l as u64);
            }
            rho * w.inv().unwrap()
        })
        .collect();
    let mut u = Felt::ZERO;
    for (a, &j) in t.iter().enumerate() {
        assert!(!d[a].is_zero());
        u += d[a];
        b.trace.columns[BAL][j + 1] += u;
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
