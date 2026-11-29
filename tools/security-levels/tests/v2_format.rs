//! Profile V61 is the format `v2/compact-v2` implements (lane ext4,
//! 2026-11-04); profiles R, V48 and V36 are the F_p^3 formats it implemented
//! before (WP4 and WP4b). This test reads the crate's own compile-time pins
//! (`const _: () = assert!(NAME == value ...)` in `v2/compact-v2/src/params.rs`)
//! and holds the calculator's V61 to them, so a change of the proof format that
//! is not carried into the calculator (or the reverse) fails here. R, V48 and
//! V36 are held to the same file as of commit 5d2ef286, frozen in
//! `tests/data/compact-v2-params-5d2ef286.rs` (lane ext4 removed them from the
//! crate). Numbers are read from the source text, as `tests/blinding_line.rs`
//! reads the web client's mask.
//!
//! Since WP4b the crate pins each profile's numbers under its name
//! (`ProfileR::TRACE_LEN == 1_024`, `ProfileV48::TRACE_LEN == 4_096`,
//! `ProfileV36::NUM_QUERIES == 36`) and the
//! numbers every shape shares without one (`EXT_DEGREE == 3` in the frozen
//! file, `EXT_DEGREE == 4` in the live one). The reader
//! looks a shared name up unqualified and every other name under the
//! profile's own name, never the reverse, so a pin removed from one profile
//! cannot be read from the other.

use std::collections::BTreeMap;
use std::fs;

use p01_security_levels::calc::{self, Regime};
use p01_security_levels::params::{self, Sampler, SHA256_BITS};
use p01_security_levels::repo_root;

const PARAMS_RS: &str = "v2/compact-v2/src/params.rs";
/// The same file at commit 5d2ef286, the last with the F_p^3 profiles R, V48 and V36.
const FROZEN_PARAMS_RS: &str = "tools/security-levels/tests/data/compact-v2-params-5d2ef286.rs";

/// The numbers every shape shares, pinned without a profile name.
const SHARED: [&str; 6] = ["EXT_DEGREE", "GRINDING_BITS", "QUOTIENT_SEGMENTS", "FRI_FOLDS", "COMMITMENT_BYTES", "CAP_NODES"];

/// (profile, name) -> value, for every `NAME == <integer>` and
/// `ProfileX::NAME == <integer>` inside a `const _: () = assert!(...);` line
/// of the live file. The profile is "" for an unqualified name.
fn pins() -> BTreeMap<(String, String), u64> {
    pins_of(PARAMS_RS)
}

/// The same, from the frozen copy of commit 5d2ef286 (profiles R, V48, V36).
fn frozen_pins() -> BTreeMap<(String, String), u64> {
    pins_of(FROZEN_PARAMS_RS)
}

fn pins_of(file: &str) -> BTreeMap<(String, String), u64> {
    let path = repo_root().join(file);
    let src = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{file}: {e}"));
    let mut out = BTreeMap::new();
    for line in src.lines().map(str::trim) {
        let Some(body) = line.strip_prefix("const _: () = assert!(").and_then(|r| r.strip_suffix(");")) else {
            continue;
        };
        for part in body.split("&&") {
            let Some((name, value)) = part.split_once("==") else { continue };
            let (profile, name) = match name.trim().split_once("::") {
                Some((p, n)) if p.starts_with("Profile") && p.chars().all(|c| c.is_ascii_alphanumeric()) => (p, n),
                Some(_) => continue,
                None => ("", name.trim()),
            };
            let value = value.trim().replace('_', "");
            if name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_') {
                if let Ok(v) = value.parse::<u64>() {
                    let key = (profile.to_string(), name.to_string());
                    let prev = out.insert(key, v);
                    assert!(prev.is_none() || prev == Some(v), "{profile}::{name} pinned twice with different values");
                }
            }
        }
    }
    out
}

/// The pinned value of `name` for `profile` ("ProfileV61"; "ProfileR",
/// "ProfileV48", "ProfileV36" in the frozen file).
fn pin(p: &BTreeMap<(String, String), u64>, profile: &str, name: &str) -> usize {
    let key = if SHARED.contains(&name) { (String::new(), name.to_string()) } else { (profile.to_string(), name.to_string()) };
    *p.get(&key).unwrap_or_else(|| {
        panic!("{PARAMS_RS} does not pin {}::{name} (found {:?})", key.0, p.keys().collect::<Vec<_>>())
    }) as usize
}

/// The calculator's profile against the crate's pins for that profile.
fn holds_to_the_pins(r: &params::StarkParams, profile: &str, p: &BTreeMap<(String, String), u64>) {
    let p = p.clone();
    assert_eq!(r.ext_degree as usize, pin(&p, profile, "EXT_DEGREE"), "{profile}");
    assert_eq!(r.trace_length, pin(&p, profile, "TRACE_LEN"), "{profile}");
    assert_eq!(r.lde_size, pin(&p, profile, "LDE_SIZE"), "{profile}");
    assert_eq!(r.num_queries, pin(&p, profile, "NUM_QUERIES"), "{profile}");
    assert_eq!(r.grinding_bits as usize, pin(&p, profile, "GRINDING_BITS"), "{profile}");
    assert_eq!(r.deep_columns, pin(&p, profile, "CONSTRAINED_COLUMNS"), "{profile}");
    assert_eq!(r.trace_width, pin(&p, profile, "TRACE_TREE_WIDTH"), "{profile}");
    assert_eq!(r.quotient_segments, pin(&p, profile, "QUOTIENT_SEGMENTS"), "{profile}");
    assert_eq!(r.folds() as usize, pin(&p, profile, "FRI_FOLDS"), "{profile}");
    assert_eq!(r.fri_final_poly_size, pin(&p, profile, "FINAL_DOMAIN"), "{profile}");
    assert_eq!(r.fri_final_poly_degree_bound, pin(&p, profile, "FINAL_POLY_LEN"), "{profile}");
    assert_eq!(r.batched_functions(), pin(&p, profile, "BATCHED_FUNCTIONS"), "{profile}");
    // The DEEP draw is every batch coefficient but R's (which is 1) plus beta_0.
    assert_eq!(pin(&p, profile, "NUM_DEEP_COEFFS"), r.batched_functions() - r.mask_polys + 1, "{profile}");
    // The constraint bound the calculator assumes is the composition coefficients drawn.
    assert_eq!(r.constraint_bound, pin(&p, profile, "NUM_COMPOSITION_COEFFS"), "{profile}");
    // The Merkle and transcript hash is SHA-256: 256 bits, the 32-byte nodes
    // of the crate's caps (COMMITMENT_BYTES / CAP_NODES). Every capped and
    // quantum line `--terms` prints reads this field (round 1 of the WP4b
    // verification, 2026-09-27: V48 set to 192 bits left every test green).
    assert_eq!(r.merkle_hash_bits, 256, "{profile}: SHA-256");
    assert_eq!(r.merkle_hash_bits as usize, 8 * pin(&p, profile, "COMMITMENT_BYTES") / pin(&p, profile, "CAP_NODES"), "{profile}");
    // compact-v2 draws every challenge by rejection sampling: uniform over
    // the extension (F_p^3 before lane ext4, F_p^4 since), not the u64-mod-p
    // sampler of v1.
    assert_eq!(r.sampler, Sampler::Uniform, "{profile}");
}

/// Every query in exactly one fragment of at most QUERIES_PER_FRAGMENT, none empty.
fn fragments_cover_the_queries(q: usize, fragments: usize, per_fragment: usize) {
    assert!(fragments * per_fragment >= q, "{fragments} fragments of {per_fragment} miss a query of {q}");
    assert!((fragments - 1) * per_fragment < q, "{fragments} fragments of {per_fragment} leave one empty for {q} queries");
}

#[test]
fn profile_r_is_the_compact_v2_format_of_wp4() {
    let p = frozen_pins();
    let r = params::v2_profiles().into_iter().find(|x| x.label == "R").expect("profile R");
    holds_to_the_pins(&r, "ProfileR", &p);
    // The fragments: every query in exactly one of them.
    assert_eq!(params::V2_FRAGMENTS, pin(&p, "ProfileR", "NUM_FRAGMENTS"));
    assert_eq!(r.num_queries, params::V2_FRAGMENTS * pin(&p, "ProfileR", "QUERIES_PER_FRAGMENT"));
    fragments_cover_the_queries(r.num_queries, params::V2_FRAGMENTS, pin(&p, "ProfileR", "QUERIES_PER_FRAGMENT"));
}

/// WP4b: the value join-split shape of SPEC-DELTA-V2-VALUE §1.2 (F_p^3,
/// retired by lane ext4), against the frozen pins.
#[test]
fn profile_v48_is_the_compact_v2_format_of_wp4b() {
    let p = frozen_pins();
    let v = params::v2_retired_value_profiles().into_iter().find(|x| x.label == "V48").expect("profile V48");
    holds_to_the_pins(&v, "ProfileV48", &p);
    assert_eq!(params::V2_VJS_FRAGMENTS, pin(&p, "ProfileV48", "NUM_FRAGMENTS"));
    fragments_cover_the_queries(v.num_queries, params::V2_VJS_FRAGMENTS, pin(&p, "ProfileV48", "QUERIES_PER_FRAGMENT"));
    // The decided shape, as SPEC-DELTA-V2-VALUE §1.2 states it.
    assert_eq!((v.trace_length, v.lde_size, v.num_queries, v.deep_columns), (4_096, 131_072, 48, 61));
    assert_eq!((v.fri_final_poly_degree_bound, v.fri_final_poly_size, v.folds()), (128, 4_096, 5));
    assert_eq!((v.constraint_bound, v.batched_functions()), (256, 70));
    assert_eq!(pin(&p, "ProfileV48", "COMPOSITION_DEGREE_BOUND"), 32_089);
    assert_eq!(pin(&p, "ProfileV48", "PI_FELTS"), 40);
}

/// Founder decision D-V19 (2026-09-27): profile V36, the fallback of the VJS
/// shape used only if the WP10 latency gate fails with V48, is the V48 shape
/// with q = 36 in 6 fragments of 6 (SPEC-DELTA-V2-VALUE §1.2 and §2.1).
#[test]
fn profile_v36_is_the_compact_v2_format_of_wp4b() {
    let p = frozen_pins();
    let f = params::v2_retired_value_profiles().into_iter().find(|x| x.label == "V36").expect("profile V36");
    holds_to_the_pins(&f, "ProfileV36", &p);
    assert_eq!(params::V2_VJS_FALLBACK_FRAGMENTS, pin(&p, "ProfileV36", "NUM_FRAGMENTS"));
    fragments_cover_the_queries(f.num_queries, params::V2_VJS_FALLBACK_FRAGMENTS, pin(&p, "ProfileV36", "QUERIES_PER_FRAGMENT"));
    assert_eq!((f.num_queries, params::V2_VJS_FALLBACK_QUERIES), (36, 36));
    // Everything but q is V48's, in the calculator and in the crate.
    let v = params::profile_v48();
    assert_eq!((f.trace_length, f.lde_size, f.deep_columns, f.trace_width), (v.trace_length, v.lde_size, v.deep_columns, v.trace_width));
    assert_eq!((f.fri_final_poly_degree_bound, f.fri_final_poly_size, f.folds()), (v.fri_final_poly_degree_bound, v.fri_final_poly_size, v.folds()));
    assert_eq!((f.constraint_bound, f.batched_functions(), f.grinding_bits, f.ext_degree), (v.constraint_bound, v.batched_functions(), v.grinding_bits, v.ext_degree));
    for name in ["TRACE_LEN", "CONSTRAINED_COLUMNS", "PI_FELTS", "NUM_COMPOSITION_COEFFS", "FINAL_POLY_LEN"] {
        assert_eq!(pin(&p, "ProfileV36", name), pin(&p, "ProfileV48", name), "{name}");
    }
    assert_eq!(pin(&p, "ProfileV36", "COMPOSITION_DEGREE_BOUND"), 32_257);
    // A fallback, not a second choice under the rule of D-V2: at q = 36 the
    // quantum Johnson BCIKS20 line is below the target that fixes V48's q.
    let j = calc::evaluate(&f, Regime::JohnsonBciks20, Sampler::Uniform).bits;
    assert!(calc::quantum_bits(j, SHA256_BITS) < params::V2_VJS_QUANTUM_TARGET);
}

/// The smallest q whose quantum Johnson BCIKS20 line (the CMS19 rule) reaches
/// the target, at the shape of profile V48 with `w_c` constrained columns.
fn smallest_q_for(w_c: usize) -> usize {
    let base = params::profile_v48();
    (36..=80)
        .find(|&q| {
            let s = params::StarkParams {
                num_queries: q,
                deep_columns: w_c,
                trace_width: w_c + base.mask_polys * 3,
                ..base.clone()
            };
            let j = calc::evaluate(&s, Regime::JohnsonBciks20, Sampler::Uniform).bits;
            calc::quantum_bits(j, SHA256_BITS) >= params::V2_VJS_QUANTUM_TARGET
        })
        .expect("a q in 36..=80 reaches the target")
}

/// Founder decision D-V2: q is the smallest query count whose quantum Johnson
/// BCIKS20 line reaches 64 (48 for w_c 60 to 63, 49 for w_c 64 to 68,
/// SPEC-DELTA-V2-VALUE §2.1). The calculator recomputes it at the w_c the
/// crate pins, so a w_c set by WP5 without the matching q fails here.
#[test]
fn the_v48_query_count_is_the_calculator_rule_at_the_pinned_columns() {
    let p = frozen_pins();
    let w_c = pin(&p, "ProfileV48", "CONSTRAINED_COLUMNS");
    assert_eq!(pin(&p, "ProfileV48", "NUM_QUERIES"), smallest_q_for(w_c), "w_c {w_c}");
    // The rule's table, recomputed.
    for w in 60..=63 {
        assert_eq!(smallest_q_for(w), 48, "w_c {w}");
    }
    for w in 64..=68 {
        assert_eq!(smallest_q_for(w), 49, "w_c {w}");
    }
    // At the pinned shape the quantum line reaches the target; one query less does not.
    let v = params::profile_v48();
    let j = calc::evaluate(&v, Regime::JohnsonBciks20, Sampler::Uniform).bits;
    assert!(calc::quantum_bits(j, SHA256_BITS) >= params::V2_VJS_QUANTUM_TARGET);
    let fewer = params::StarkParams { num_queries: v.num_queries - 1, ..v.clone() };
    let j = calc::evaluate(&fewer, Regime::JohnsonBciks20, Sampler::Uniform).bits;
    assert!(calc::quantum_bits(j, SHA256_BITS) < params::V2_VJS_QUANTUM_TARGET);
}

/// The reader is not vacuous: it finds the pins it needs, and nothing in the
/// file pins them to other values.
#[test]
fn the_pin_reader_reads_the_file() {
    let p = frozen_pins();
    for profile in ["ProfileR", "ProfileV48", "ProfileV36"] {
        let n = p.keys().filter(|(pr, _)| pr == profile).count();
        assert!(n >= 20, "only {n} pins read for {profile}");
    }
    assert_eq!(pin(&p, "", "EXT_DEGREE"), 3, "the frozen file is the F_p^3 one");
    let live = pins();
    let n = live.keys().filter(|(pr, _)| pr == "ProfileV61").count();
    assert!(n >= 20, "only {n} pins read for ProfileV61");
    // The live file has no F_p^3 profile left.
    for profile in ["ProfileR", "ProfileV48", "ProfileV36"] {
        assert!(!live.keys().any(|(pr, _)| pr == profile), "{profile} is still pinned in {PARAMS_RS}");
    }
    assert_eq!(pin(&live, "", "EXT_DEGREE"), 4);
    assert_eq!(pin(&live, "ProfileV61", "NUM_OOD_EVALS"), 130);
    assert_eq!(pin(&live, "ProfileV61", "COMPOSITION_DEGREE_BOUND"), 31_907);
    assert!(p.keys().filter(|(pr, _)| pr.is_empty()).count() >= SHARED.len());
    assert_eq!(pin(&p, "ProfileR", "NUM_OOD_EVALS"), 70);
    assert_eq!(pin(&p, "ProfileR", "COMPOSITION_DEGREE_BOUND"), 7_681);
    assert_eq!(pin(&p, "ProfileV48", "NUM_OOD_EVALS"), 130);
    assert_eq!(pin(&p, "ProfileV48", "COMPOSITION_DEGREE_BOUND"), 32_089);
    assert_eq!(pin(&p, "ProfileV36", "NUM_QUERIES"), 36);
    // A profile's name is required: an unqualified TRACE_LEN is not read for either.
    assert!(!p.contains_key(&(String::new(), "TRACE_LEN".to_string())));
    assert!(!live.contains_key(&(String::new(), "TRACE_LEN".to_string())));
}

// ---- profile V61 (lane ext4, 2026-11-04) ------------------------------------------------

/// Lane ext4: the VJS shape over F_p^4, q = 61, g = 20, is the format compact-v2
/// implements; everything but e, the mask columns, q and g is V48's.
#[test]
fn profile_v61_is_the_compact_v2_format() {
    let p = pins();
    let v = params::v2_value_profiles().into_iter().find(|x| x.label == "V61").expect("profile V61");
    assert_eq!(params::v2_value_profiles().len(), 1, "V61 is the one value profile");
    holds_to_the_pins(&v, "ProfileV61", &p);
    assert_eq!(params::V2_V61_FRAGMENTS, pin(&p, "ProfileV61", "NUM_FRAGMENTS"));
    fragments_cover_the_queries(v.num_queries, params::V2_V61_FRAGMENTS, pin(&p, "ProfileV61", "QUERIES_PER_FRAGMENT"));
    assert_eq!((v.ext_degree, v.num_queries, v.grinding_bits, v.trace_width), (4, 61, 20, 65));
    assert_eq!((v.trace_length, v.lde_size, v.deep_columns), (4_096, 131_072, 61));
    assert_eq!((v.fri_final_poly_degree_bound, v.fri_final_poly_size, v.folds()), (128, 4_096, 5));
    assert_eq!((v.constraint_bound, v.batched_functions()), (256, 70));
    assert_eq!(pin(&p, "ProfileV61", "PI_FELTS"), 40);
    // The F_p^3 shape it replaces differs in e, the mask columns, q and g only.
    let old = params::profile_v48();
    assert_eq!(
        params::StarkParams { label: old.label.clone(), name: old.name.clone(), ext_degree: 3, trace_width: 64, num_queries: 48, grinding_bits: 16, ..v.clone() },
        old
    );
}

/// The smallest q whose quantum Johnson BCIKS20 line reaches the SHA-256
/// ceiling at e = 4, g = `g` and the V61 shape otherwise.
fn smallest_v61_q(g: u32) -> usize {
    let base = params::profile_v61();
    (20..=160)
        .find(|&q| {
            let s = params::StarkParams { num_queries: q, grinding_bits: g, ..base.clone() };
            let j = calc::evaluate(&s, Regime::JohnsonBciks20, Sampler::Uniform).bits;
            calc::quantum_bits(j, SHA256_BITS) >= params::V2_V61_QUANTUM_TARGET
        })
        .expect("a q in 20..=160 reaches the ceiling")
}

/// The lane's rule: q is the smallest query count whose quantum line reaches
/// 256/3 at g = 20; the crate pins that q. FRONTIER.md §3 gives the row of the
/// as-built blowup 32: 63 at g = 16, 61 at g = 20, 60 at g = 24.
#[test]
fn the_v61_query_count_is_the_smallest_reaching_the_sha256_ceiling_at_g20() {
    let p = pins();
    assert_eq!(pin(&p, "ProfileV61", "GRINDING_BITS"), 20);
    assert_eq!(pin(&p, "ProfileV61", "NUM_QUERIES"), smallest_v61_q(20));
    assert_eq!((smallest_v61_q(16), smallest_v61_q(20), smallest_v61_q(24)), (63, 61, 60));
    assert_eq!(params::V2_V61_QUANTUM_TARGET, 256.0 / 3.0);
}

/// The figures lane ext4 sets out to reach, truncated to two decimals as the
/// document truncates them: 128.00 classical and 85.33 quantum for V61 (the
/// SHA-256 bounds bind, not the IOP), against 128.00 and 64.01 for V48. One
/// query fewer leaves V61 under the quantum ceiling.
#[test]
fn v61_prints_the_sha256_ceiling_and_v48_did_not() {
    let t2 = |x: f64| (x * 100.0).floor() / 100.0;
    let lines = |s: &params::StarkParams| {
        let j = calc::evaluate(s, Regime::JohnsonBciks20, Sampler::Uniform).bits;
        (j, t2(calc::with_hash_cap(j, SHA256_BITS)), t2(calc::quantum_bits(j, SHA256_BITS)))
    };
    let v61 = params::profile_v61();
    let (iop, classical, quantum) = lines(&v61);
    assert_eq!((classical, quantum), (128.00, 85.33), "V61: IOP {iop:.4}");
    assert!(iop / 2.0 >= 256.0 / 3.0, "the IOP does not bind: {iop:.4}");
    let (_, c48, q48) = lines(&params::profile_v48());
    assert_eq!((c48, q48), (128.00, 64.01), "V48");
    let fewer = params::StarkParams { num_queries: 60, ..v61.clone() };
    assert!(calc::quantum_bits(lines(&fewer).0, SHA256_BITS) < params::V2_V61_QUANTUM_TARGET, "q = 60 at g = 20");
}

/// The document counts the v2 inputs that stay estimates in two places: the
/// sentence under "Where the parameters come from" names how many there are,
/// and assumption A7 lists them. The two must agree (review of WP4, round 1:
/// the sentence said two while A7 listed three).
#[test]
fn the_count_of_estimated_v2_inputs_is_the_list_in_a7() {
    let doc = p01_security_levels::render::document();
    let sentence = "inputs stay assumptions until the v2 AIRs exist (WP5)";
    let at = doc.find(sentence).unwrap_or_else(|| panic!("the document has no sentence {sentence:?}"));
    let word = doc[..at].split_whitespace().last().expect("a word before the sentence");
    let words = ["One", "Two", "Three", "Four", "Five", "Six"];
    let named = words.iter().position(|w| *w == word).unwrap_or_else(|| panic!("{word:?} is not a count")) + 1;

    let a7 = doc.lines().find(|l| l.starts_with("- **A7. v2 inputs.**")).expect("assumption A7");
    let marker = "[E] until the v2 AIRs exist (WP5): ";
    let list = &a7[a7.find(marker).unwrap_or_else(|| panic!("A7 has no {marker:?}")) + marker.len()..];
    // Each listed input is written `name = value` or `name <= value`.
    let listed = list.matches(" = ").count() + list.matches(" <= ").count();
    assert!(listed >= 1, "A7 lists no estimated input: {list:?}");
    assert_eq!(named, listed, "the sentence says {word:?} but A7 lists {listed}: {list:?}");
}
