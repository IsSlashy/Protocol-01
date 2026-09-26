//! v2 profiles: well-formed, in the format `v2/compact-v2` implements (WP4),
//! and where they stand against the Phase 3 exit criterion of the master plan
//! ("calculateur >= 100 bits Johnson (théorème) pour C6v2 et C7v2"). The D1
//! decision (profile R) was taken on the DESIGN-V2 model, kept as
//! `params::d1_gate_profiles` for the tests that pinned it.

use p01_security_levels::calc::{self, Regime};
use p01_security_levels::params::{self, Generation, Sampler};

fn profile(label: &str) -> params::StarkParams {
    params::v2_profiles().into_iter().find(|p| p.label == label).unwrap_or_else(|| panic!("no profile {label}"))
}

#[test]
fn the_v2_profiles_are_well_formed() {
    let profiles = params::v2_profiles();
    assert_eq!(profiles.iter().map(|p| p.label.as_str()).collect::<Vec<_>>(), ["Q", "R", "R-128"]);
    for p in &profiles {
        assert_eq!(p.generation, Generation::V2Candidate);
        assert_eq!(p.sampler, Sampler::Uniform, "v2 draws challenges by rejection sampling");
        assert!(p.lde_size.is_power_of_two() && p.fri_final_poly_size.is_power_of_two());
        assert!(p.fri_final_poly_degree_bound >= 1 && p.fri_final_poly_degree_bound < p.fri_final_poly_size);
        // The FRI rate the verifier would enforce is the trace rate.
        assert_eq!(p.fri_final_poly_degree_bound * p.blowup(), p.fri_final_poly_size, "{}", p.label);
        assert!((p.rho() - p.trace_length as f64 / p.lde_size as f64).abs() < 1e-15);
        assert_eq!(p.lde_size >> p.folds(), p.fri_final_poly_size);
        assert!(p.ext_degree >= 2, "v2 draws its challenges in an extension field");
        // The compact-v2 format (SPEC.md §2, §13): 31 constrained columns and the
        // 3 coordinates of the FRI mask R are committed; the batch holds the 31
        // two-point column quotients, the 8 chunks and R (coefficient 1); 5 folds
        // to a final polynomial of 32 coefficients on |D0| / 32 points.
        assert_eq!((p.trace_width, p.deep_columns, p.mask_polys, p.quotient_segments), (34, 31, 1, 8), "{}", p.label);
        assert_eq!(p.batched_functions(), 40, "{}", p.label);
        assert_eq!((p.folds(), p.fri_final_poly_degree_bound, p.fri_final_poly_size), (5, 32, p.lde_size / 32), "{}", p.label);
    }
    // v1 batches every column and every segment, with no mask polynomial.
    for p in params::v1_circuits() {
        assert_eq!((p.deep_columns, p.mask_polys), (p.trace_width, 0), "{}", p.label);
        assert_eq!(p.batched_functions(), p.trace_width + p.quotient_segments, "{}", p.label);
    }
}

/// The master plan's Phase 3 exit: >= 100 bits in the Johnson (theorem)
/// regime for C6v2 and C7v2. R and R-128 meet it under BCIKS20, the regime
/// the public headline uses.
#[test]
fn profiles_r_and_r128_meet_the_phase3_exit_criterion() {
    for label in ["R", "R-128"] {
        let p = profile(label);
        let j = calc::evaluate(&p, Regime::JohnsonBciks20, p.sampler);
        assert!(j.bits >= 100.0, "{label}: Johnson (BCIKS20) {:.2} < 100", j.bits);
    }
}

/// Q does not: its quadratic extension leaves the BCIKS20 commit term, which
/// grows with |D0|^2 / |F|, in the way.
#[test]
fn profile_q_falls_short_of_the_exit_criterion() {
    let p = profile("Q");
    let j = calc::evaluate(&p, Regime::JohnsonBciks20, p.sampler);
    assert!(j.bits < 100.0, "Q: Johnson (BCIKS20) {:.2}", j.bits);
}

/// DESIGN-V2 §1's table quotes unique decoding ~49 / ~50 / ~61 and the
/// conjecture ~110 / ~173 / 173 for Q / R / R-128. The calculator must land
/// within a bit of those (the design derived them by hand) on the design's own
/// model, the one the D1 decision was taken with.
#[test]
fn the_design_estimates_for_unique_decoding_and_the_conjecture_hold() {
    for (label, ud_est, conj_est) in [("Q", 49.0, 110.0), ("R", 50.0, 173.0), ("R-128", 61.0, 173.0)] {
        let p = params::d1_gate_profiles().into_iter().find(|p| p.label == label).expect("gate profile");
        let ud = calc::evaluate(&p, Regime::UniqueDecoding, p.sampler).bits;
        let conj = calc::evaluate(&p, Regime::Conjectured, p.sampler).bits;
        assert!((ud - ud_est).abs() <= 1.0, "{label}: unique decoding {ud:.2} vs design ~{ud_est}");
        assert!((conj - conj_est).abs() <= 1.0, "{label}: conjectured {conj:.2} vs design ~{conj_est}");
    }
}

/// compact-v2 SPEC §13 predicted what the format changes against the D1-gate
/// model of R, before m is re-optimised: the batching term moves by
/// log2((44 - 1/2) / (40 - 1/2)) (L from 44 to 40), the fold term by exactly one
/// bit (5 folds instead of 10 halve the summed arities), and the ALI, DEEP and
/// query terms not at all (rho+, q, g, k and n are unchanged). At the gate's
/// optimum m = 56 the calculator must show exactly that.
#[test]
fn the_compact_v2_format_moves_r_by_what_spec_13_predicts() {
    let gate = params::d1_gate_profiles().into_iter().find(|p| p.label == "R").expect("gate R");
    let now = profile("R");
    let at = |p: &params::StarkParams| calc::evaluate_at_m(p, Regime::JohnsonBciks20, p.sampler, 56);
    let (g, n) = (at(&gate), at(&now));
    let d = |group: &str| n.group_bits(group).unwrap() - g.group_bits(group).unwrap();
    assert!((d("FRI batching") - (43.5f64 / 39.5).log2()).abs() < 1e-3, "batching moved by {:.4}", d("FRI batching"));
    assert!((d("FRI folds") - 1.0).abs() < 1e-6, "folds moved by {:.6}", d("FRI folds"));
    for group in ["ALI", "DEEP", "FRI queries + grinding"] {
        assert!(d(group).abs() < 1e-9, "{group} moved by {:.9}", d(group));
    }
    // Re-optimised, R keeps the exit criterion with the same query-bound margin.
    let best = calc::evaluate(&now, Regime::JohnsonBciks20, now.sampler);
    assert!(best.bits >= 100.0 && best.bits >= g.bits, "R: {:.4} (gate model at m = 56: {:.4})", best.bits, g.bits);
}
