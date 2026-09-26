//! Profile R is the format `v2/compact-v2` implements (WP4). This test reads the
//! crate's own compile-time pins (`const _: () = assert!(NAME == value ...)` in
//! `v2/compact-v2/src/params.rs`) and holds the calculator's profile R to them,
//! so a change of the proof format that is not carried into the calculator (or
//! the reverse) fails here. Numbers are read from the source text, as
//! `tests/blinding_line.rs` reads the web client's mask.

use std::collections::BTreeMap;
use std::fs;

use p01_security_levels::params;
use p01_security_levels::repo_root;

const PARAMS_RS: &str = "v2/compact-v2/src/params.rs";

/// Every `NAME == <integer>` inside a `const _: () = assert!(...);` line.
fn pins() -> BTreeMap<String, u64> {
    let path = repo_root().join(PARAMS_RS);
    let src = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{PARAMS_RS}: {e}"));
    let mut out = BTreeMap::new();
    for line in src.lines().map(str::trim) {
        let Some(body) = line.strip_prefix("const _: () = assert!(").and_then(|r| r.strip_suffix(");")) else {
            continue;
        };
        for part in body.split("&&") {
            let Some((name, value)) = part.split_once("==") else { continue };
            let name = name.trim();
            let value = value.trim().replace('_', "");
            if name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_') {
                if let Ok(v) = value.parse::<u64>() {
                    let prev = out.insert(name.to_string(), v);
                    assert!(prev.is_none() || prev == Some(v), "{name} pinned twice with different values");
                }
            }
        }
    }
    out
}

fn pin(p: &BTreeMap<String, u64>, name: &str) -> usize {
    *p.get(name).unwrap_or_else(|| panic!("{PARAMS_RS} does not pin {name} (found {:?})", p.keys().collect::<Vec<_>>()))
        as usize
}

#[test]
fn profile_r_is_the_compact_v2_format() {
    let p = pins();
    let r = params::v2_profiles().into_iter().find(|x| x.label == "R").expect("profile R");
    assert_eq!(r.ext_degree as usize, pin(&p, "EXT_DEGREE"));
    assert_eq!(r.trace_length, pin(&p, "TRACE_LEN"));
    assert_eq!(r.lde_size, pin(&p, "LDE_SIZE"));
    assert_eq!(r.num_queries, pin(&p, "NUM_QUERIES"));
    assert_eq!(r.grinding_bits as usize, pin(&p, "GRINDING_BITS"));
    assert_eq!(r.deep_columns, pin(&p, "CONSTRAINED_COLUMNS"));
    assert_eq!(r.trace_width, pin(&p, "TRACE_TREE_WIDTH"));
    assert_eq!(r.quotient_segments, pin(&p, "QUOTIENT_SEGMENTS"));
    assert_eq!(r.folds() as usize, pin(&p, "FRI_FOLDS"));
    assert_eq!(r.fri_final_poly_size, pin(&p, "FINAL_DOMAIN"));
    assert_eq!(r.fri_final_poly_degree_bound, pin(&p, "FINAL_POLY_LEN"));
    assert_eq!(r.batched_functions(), pin(&p, "BATCHED_FUNCTIONS"));
    // The DEEP draw is every batch coefficient but R's (which is 1) plus beta_0.
    assert_eq!(pin(&p, "NUM_DEEP_COEFFS"), r.batched_functions() - r.mask_polys + 1);
    // The fragments: every query in exactly one of them.
    assert_eq!(params::V2_FRAGMENTS, pin(&p, "NUM_FRAGMENTS"));
    assert_eq!(r.num_queries, params::V2_FRAGMENTS * pin(&p, "QUERIES_PER_FRAGMENT"));
}

/// The reader is not vacuous: it finds the pins it needs, and nothing in the
/// file pins them to other values.
#[test]
fn the_pin_reader_reads_the_file() {
    let p = pins();
    assert!(p.len() >= 15, "only {} pins read: {p:?}", p.len());
    assert_eq!(pin(&p, "NUM_OOD_EVALS"), 70);
    assert_eq!(pin(&p, "COMPOSITION_DEGREE_BOUND"), 7_681);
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
