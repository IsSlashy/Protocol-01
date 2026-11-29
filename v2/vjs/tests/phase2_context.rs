//! The phase-2 context at z computed the cheaper ways of lane ext4 equals the
//! context computed factor by factor: 1/Z_T by pairs of factors against one
//! factor at a time, the powers of g from the table against `Felt::exp`, and
//! the event denominators of any row range against the whole batch, and the
//! row indicators with the numerator folded into the batch inversion against
//! the indicators inverted then multiplied. These are
//! evaluation orders of the same rational functions of z, so a disagreement
//! at any z is a defect; the points are random F_p^4 elements, the
//! base-field embedding, and points of the subfield F_p^2 (x^2 = u).

use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::shape::Shape;
use p01_compact_v2::{Ext, Felt};
use p01_vjs::air::{batch_inv_in_place, ev_inv_into, ev_inv_range_into, row_indicators, row_indicators_at, zt_inv_at, zt_inv_at_by_factors, GPow, Invert, PHASE2_EVENT_BOUNDS, PHASE2_PARTS};
use p01_vjs::layout::{EVENT_ROWS, NUM_EVENT_ROWS, TRACE_ROWS};

fn points() -> Vec<Ext> {
    let mut v = 0x2545_f491_4f6c_dd1du64;
    let mut next = || {
        v ^= v << 13;
        v ^= v >> 7;
        v ^= v << 17;
        Felt::from_u64_reduced(v)
    };
    let mut out = Vec::new();
    for _ in 0..24 {
        out.push(Ext::new(next(), next(), next(), next()));
    }
    for _ in 0..4 {
        out.push(Ext::from_base(next()));
        out.push(Ext::new(next(), Felt::ZERO, next(), Felt::ZERO));
    }
    out
}

#[test]
fn one_over_zt_by_pairs_is_one_over_zt_by_factors() {
    let g = ProfileV61::OMEGA_TRACE;
    for z in points() {
        assert_eq!(zt_inv_at(z, g).unwrap(), zt_inv_at_by_factors(z, g).unwrap(), "z = {:?}", z.to_u64s());
    }
    // on the base field too (the prover's type)
    let z = Felt::from_u64_reduced(0x1234_5678_9abc_def0);
    assert_eq!(zt_inv_at(z, g).unwrap(), zt_inv_at_by_factors(z, g).unwrap());
    // a root of z^n - 1 has no 1/Z_T
    assert!(zt_inv_at(Ext::ONE, g).is_err());
}

#[test]
fn the_power_table_of_g_is_exp_on_every_row() {
    let g = ProfileV61::OMEGA_TRACE;
    let t = GPow::new(g);
    let mut gr = Felt::ONE;
    for r in 0..TRACE_ROWS {
        assert_eq!(t.pow(r), gr, "g^{r}");
        gr *= g;
    }
    assert_eq!(gr, Felt::ONE, "g has order n");
}

#[test]
#[should_panic]
fn the_power_table_refuses_a_row_past_the_trace() {
    let _ = GPow::new(ProfileV61::OMEGA_TRACE).pow(TRACE_ROWS);
}

#[test]
fn the_event_denominators_of_any_range_are_the_whole_batch_s() {
    let g = ProfileV61::OMEGA_TRACE;
    for z in points().into_iter().take(8) {
        let mut all = [Ext::ZERO; NUM_EVENT_ROWS];
        ev_inv_into(z, g, &mut all).unwrap();
        for e in 0..NUM_EVENT_ROWS {
            assert_eq!(all[e] * (z - Ext::from_base(g.exp(EVENT_ROWS[e] as u64))), Ext::ONE, "row {e}");
        }
        // every range of the phase-2 split, and a few others
        let mut ranges: Vec<(usize, usize)> = (1..PHASE2_PARTS).map(|k| (PHASE2_EVENT_BOUNDS[k - 1], PHASE2_EVENT_BOUNDS[k])).collect();
        ranges.extend([(0, 1), (47, 48), (5, 29), (0, NUM_EVENT_ROWS)]);
        for (a, b) in ranges {
            let sentinel = Ext::from_base(Felt::from_u64_reduced(99));
            let mut part = [sentinel; NUM_EVENT_ROWS];
            ev_inv_range_into(z, g, &mut part, a, b).unwrap();
            for e in 0..NUM_EVENT_ROWS {
                if (a..b).contains(&e) {
                    assert_eq!(part[e], all[e], "range {a}..{b}, row {e}");
                } else {
                    assert_eq!(part[e], sentinel, "range {a}..{b} wrote row {e}");
                }
            }
        }
        let mut part = [Ext::ZERO; NUM_EVENT_ROWS];
        assert!(ev_inv_range_into(z, g, &mut part, 3, 3).is_err());
        assert!(ev_inv_range_into(z, g, &mut part, 4, 3).is_err());
        assert!(ev_inv_range_into(z, g, &mut part, 0, NUM_EVENT_ROWS + 1).is_err());
    }
}

#[test]
fn the_split_covers_every_event_row_once() {
    assert_eq!(PHASE2_EVENT_BOUNDS[0], 0);
    assert_eq!(PHASE2_EVENT_BOUNDS[PHASE2_PARTS - 1], NUM_EVENT_ROWS);
    for k in 1..PHASE2_PARTS {
        assert!(PHASE2_EVENT_BOUNDS[k - 1] < PHASE2_EVENT_BOUNDS[k]);
    }
}

fn indicators_reference<F: Invert>(x: F, g: Felt) -> Option<[F; p01_vjs::layout::SLOT_ROWS]> {
    row_indicators(x, g, |d| batch_inv_in_place(d, |v: F| v.invert()))
}

#[test]
fn the_folded_row_indicators_are_the_reference_indicators() {
    let g = ProfileV61::OMEGA_TRACE;
    for z in points() {
        let a = row_indicators_at(z, g).expect("off the trace domain");
        assert_eq!(Some(a), indicators_reference(z, g), "z = {:?}", z.to_u64s());
    }
    let z = Felt::from_u64_reduced(0x0fed_cba9_8765_4321);
    assert_eq!(row_indicators_at(z, g), indicators_reference(z, g));
    // on the trace domain a denominator is zero: both refuse
    for r in [0u64, 5, 127, 128, 4_095] {
        let x = Ext::from_base(g.exp(r));
        assert_eq!(row_indicators_at(x, g), None, "row {r}");
        assert_eq!(indicators_reference(x, g), None, "row {r}");
    }
    // the numerator x^n - 1 is zero only on the trace domain, x = g^k, where
    // the denominator of r = k mod 32 is zero too: the refusal above is the
    // only case with a zero numerator
}
