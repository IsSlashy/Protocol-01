//! (5, static half) The no_std core must stay usable by an SBF verifier program: no floating
//! point, no heap, no std, no randomness, no unsafe. The build half is
//! `cargo build -p p01-poseidon2 --target wasm32-unknown-unknown` (no_std, no default features),
//! logged under logs/wp2/.
#![allow(clippy::needless_range_loop, clippy::manual_is_multiple_of, clippy::manual_repeat_n, clippy::assertions_on_constants, clippy::doc_lazy_continuation)] // test code: index-heavy linear algebra

const CORE: &[(&str, &str)] = &[
    ("lib.rs", include_str!("../src/lib.rs")),
    ("field.rs", include_str!("../src/field.rs")),
    ("constants.rs", include_str!("../src/constants.rs")),
    ("permutation.rs", include_str!("../src/permutation.rs")),
    ("hash.rs", include_str!("../src/hash.rs")),
    ("tree.rs", include_str!("../src/tree.rs")),
];

fn code_only(src: &str) -> String {
    // drop block comments (`/* .. */`, not nested), then line comments and doc comments
    let mut s = String::with_capacity(src.len());
    let mut rest = src;
    while let Some(i) = rest.find("/*") {
        s.push_str(&rest[..i]);
        rest = match rest[i + 2..].find("*/") {
            Some(j) => &rest[i + 2 + j + 2..],
            None => "",
        };
    }
    s.push_str(rest);
    s.lines().map(|l| l.split("//").next().unwrap_or("")).collect::<Vec<_>>().join("\n")
}

/// `true` if `attr` stands on a line of its own in the CODE of `src` (comments removed).
fn has_inner_attribute(src: &str, attr: &str) -> bool {
    code_only(src).lines().any(|l| l.trim() == attr)
}

#[test]
fn inner_attribute_detector_self_test() {
    // gate WP2+WP3 item 2 (mutants R97 / R97b / R98): a comment must not satisfy the check
    assert!(has_inner_attribute("//! doc\n#![no_std]\n", "#![no_std]"));
    assert!(!has_inner_attribute("//! The core is `#![no_std]`\n", "#![no_std]"));
    assert!(!has_inner_attribute("// #![no_std]\n", "#![no_std]"));
    assert!(!has_inner_attribute("/* #![no_std] */\n", "#![no_std]"));
    assert!(!has_inner_attribute("/*\n#![no_std]\n*/\n", "#![no_std]"));
    assert!(!has_inner_attribute("// #![forbid(unsafe_code)] removed\n", "#![forbid(unsafe_code)]"));
}

/// `1.0`, `2.5e3`, `1f64`, `3_f32`: a decimal digit followed by `.` and a digit, or a decimal
/// literal with an `f32`/`f64` suffix. Hex literals (`0xf32a...`) and ranges (`0..8`) are not.
fn has_float_literal(line: &str) -> bool {
    let b = line.as_bytes();
    for i in 0..b.len() {
        let starts_token = i == 0 || !(b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_');
        if !(starts_token && b[i].is_ascii_digit()) || (i > 0 && b[i - 1] == b'.') {
            continue; // not a literal start, or a tuple field index such as `t.0`
        }
        if b.get(i + 1) == Some(&b'x') || b.get(i + 1) == Some(&b'b') || b.get(i + 1) == Some(&b'o') {
            continue; // hex / binary / octal literal
        }
        let mut j = i;
        while j < b.len() && (b[j].is_ascii_digit() || b[j] == b'_') {
            j += 1;
        }
        if j + 1 < b.len() && b[j] == b'.' && b[j + 1].is_ascii_digit() {
            return true;
        }
        if line[j..].starts_with("f32") || line[j..].starts_with("f64") {
            return true;
        }
    }
    false
}

#[test]
fn float_literal_detector_self_test() {
    for yes in ["let a = 1.0;", "x * 2.5e3", "1f64", "3_f32 + y", "(0.5)"] {
        assert!(has_float_literal(yes), "{yes}");
    }
    for no in ["0xf32a46ab5f465b5f", "s[0..8]", "t.0", "x as u64", "0b1010", "a.1.2"] {
        assert!(!has_float_literal(no), "{no}");
    }
}

#[test]
fn core_has_no_float_heap_std_rand_or_unsafe() {
    // Whole identifiers (so a hex literal such as 0xf32a... is not "f32") ...
    let banned_idents = ["f32", "f64", "Vec", "Box", "String", "HashMap", "rand", "unsafe", "alloc", "std"];
    // ... and exact substrings.
    let banned_substr = ["vec!", "format!", "std::", "alloc::"];
    for (name, src) in CORE {
        for line in code_only(src).lines() {
            // lib.rs gates the emitter module behind `feature = "std"`; allow exactly that.
            if *name == "lib.rs" && (line.contains("feature = \"std\"") || line.contains("extern crate std")) {
                continue;
            }
            for id in line.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
                assert!(!banned_idents.contains(&id), "{name}: banned identifier {id:?} in {line:?}");
            }
            for b in banned_substr {
                assert!(!line.contains(b), "{name}: banned token {b:?} in {line:?}");
            }
            assert!(!has_float_literal(line), "{name}: floating-point literal in {line:?}");
        }
    }
    // on code only: the lib.rs doc comment also says `#![no_std]` (gate item 2, mutants R97 / R98)
    assert!(has_inner_attribute(CORE[0].1, "#![no_std]"), "lib.rs: #![no_std] missing from the code");
    assert!(has_inner_attribute(CORE[0].1, "#![forbid(unsafe_code)]"), "lib.rs: #![forbid(unsafe_code)] missing from the code");
}
