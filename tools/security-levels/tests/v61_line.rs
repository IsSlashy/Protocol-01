//! Audit 2026-12-04 (plan lot D, step D3, deliverable 3): the published
//! document carries the V61 line, the profile the V1 envelopes verify, and its
//! figures are the calculator's for the profile the verifier v2 actually pins.

use std::fs;

use p01_security_levels::calc::{self, Regime};
use p01_security_levels::{params, render, repo_root};

/// Two decimals, truncated, as `render` prints them.
fn b(x: f64) -> String {
    format!("{:.2}", calc::trunc2(x))
}

#[test]
fn the_verifier_v2_still_pins_profile_v61() {
    let path = repo_root().join("programs/p01_stark_verifier_v2/src/lib.rs");
    let src = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    assert!(
        src.contains("pub type S = p01_compact_v2::ProfileV61;"),
        "the verifier v2 no longer pins ProfileV61: the V61 line of docs/SECURITY-LEVELS.md describes another profile"
    );
}

#[test]
fn the_document_carries_the_v61_line_with_the_calculator_figures() {
    let doc = render::document();
    let p = params::profile_v61();
    assert_eq!((p.num_queries, p.grinding_bits, p.ext_degree, p.lde_size), (61, 20, 4, 131_072));
    assert!(doc.contains("## V61 (the profile the V1 envelopes verify)"), "no V61 section");
    assert!(doc.contains("| V61 | 4 | 4096 | 65 | 70 | 131072 | 1/32 | 5 | 61 | 20 |"), "no V61 summary row");
    assert!(doc.contains("### V61 "), "no V61 term table");

    let fig = |r: Regime| calc::evaluate(&p, r, p.sampler).bits;
    let jb = fig(Regime::JohnsonBciks20);
    let ud = fig(Regime::UniqueDecoding);
    let quote = format!(
        "{} classical and {} quantum, each next to its regime",
        b(calc::with_hash_cap(jb, p.merkle_hash_bits)),
        b(calc::quantum_bits(jb, p.merkle_hash_bits))
    );
    assert!(doc.contains(&quote), "the quoted V61 figures are not {quote:?}");
    let floor = format!(
        "{} classical and {} quantum",
        b(calc::with_hash_cap(ud, p.merkle_hash_bits)),
        b(calc::quantum_bits(ud, p.merkle_hash_bits))
    );
    assert!(doc.contains(&floor), "the V61 unique-decoding floor is not {floor:?}");

    // the values the audit derived by hand on 2026-12-04 (D3 note): the calculator agrees to 0.01
    assert!((ud - 78.29).abs() < 0.01, "unique decoding {ud}");
    assert!(jb > 171.0 && jb < 171.1, "Johnson BCIKS20 {jb}");
    assert_eq!(b(calc::quantum_bits(ud, p.merkle_hash_bits)), "39.14");
    assert_eq!(b(calc::quantum_bits(jb, p.merkle_hash_bits)), "85.33");
}
