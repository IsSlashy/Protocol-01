//! Emitters: the TypeScript and JSON outputs carry exactly the crate's constants.
#![allow(clippy::needless_range_loop, clippy::manual_is_multiple_of, clippy::manual_repeat_n, clippy::assertions_on_constants, clippy::doc_lazy_continuation)] // test code: index-heavy linear algebra

use p01_poseidon2::constants::{DIAG_M_1, EXT_FINAL, EXT_INIT, INTERNAL};
use p01_poseidon2::emit::{json, typescript};
use p01_poseidon2::hash::DOMAIN_TAG;
use p01_poseidon2::tree::ZEROS_V2;

fn hex_values(s: &str) -> Vec<u64> {
    s.split("0x")
        .skip(1)
        .map(|t| {
            let h: String = t.chars().take_while(|c| c.is_ascii_hexdigit()).collect();
            u64::from_str_radix(&h, 16).unwrap()
        })
        .collect()
}

fn expected() -> Vec<u64> {
    let mut v = Vec::new();
    v.extend_from_slice(&DIAG_M_1);
    for r in EXT_INIT {
        v.extend_from_slice(&r);
    }
    v.extend_from_slice(&INTERNAL);
    for r in EXT_FINAL {
        v.extend_from_slice(&r);
    }
    v.push(DOMAIN_TAG);
    for z in ZEROS_V2 {
        v.extend_from_slice(&z.limbs());
    }
    v
}

#[test]
fn typescript_carries_every_constant_in_order() {
    let ts = typescript();
    assert!(ts.contains("export const P2_DIAG_M_1"));
    assert!(ts.contains("export const ZEROS_V2"));
    assert!(ts.contains("bigint"));
    assert_eq!(hex_values(&ts), expected());
}

#[test]
fn json_carries_every_constant_in_order() {
    let j = json();
    assert!(j.trim_start().starts_with('{'));
    assert_eq!(hex_values(&j), expected());
}

// ---- Scalar fields (verifier finding, round 1: only the 0x values were checked). Each scalar
// is compared twice: with the crate constant and with the literal value of the spec / founder
// decisions (D2: t = 12, R_F = 8, R_P = 22; D3: depth 22), so a wrong emitter line and a
// silently changed crate constant are both caught.

use p01_poseidon2::field::P;
use p01_poseidon2::hash::{Domain, MODE_FIXED, MODE_SPONGE};
use p01_poseidon2::permutation::{ROUNDS_F, ROUNDS_P, WIDTH};
use p01_poseidon2::tree::DEPTH;

/// `(crate value, spec value, TypeScript export name, JSON key)`.
fn scalars() -> Vec<(u64, u64, &'static str, &'static str)> {
    vec![
        (WIDTH as u64, 12, "P2_WIDTH", "width"),
        (ROUNDS_F as u64, 8, "P2_ROUNDS_F", "rounds_f"),
        (ROUNDS_P as u64, 22, "P2_ROUNDS_P", "rounds_p"),
        (P, 0xFFFF_FFFF_0000_0001, "P2_P", "p_decimal"),
        (MODE_FIXED, 0, "MODE_FIXED", "fixed"),
        (MODE_SPONGE, 1, "MODE_SPONGE", "sponge"),
        (Domain::NULLIFIER.id(), 1, "DOMAIN_NULLIFIER", "nullifier"),
        (Domain::MERKLE_NODE.id(), 2, "DOMAIN_MERKLE_NODE", "merkle_node"),
        (Domain::POOL_TAG.id(), 3, "DOMAIN_POOL_TAG", "pool_tag"),
        (Domain::GENERIC.id(), 4, "DOMAIN_GENERIC", "generic"),
        (DEPTH as u64, 22, "TREE_DEPTH", "tree_depth"),
    ]
}

/// A decimal integer literal, optionally followed by the bigint suffix `n`.
fn parse_dec(v: &str) -> u64 {
    let v = v.trim().trim_end_matches(';').trim();
    let v = v.strip_suffix('n').unwrap_or(v);
    v.parse::<u64>().unwrap_or_else(|e| panic!("not a decimal integer: {v:?} ({e})"))
}

/// The value of `export const NAME = <v>;` (exactly one such line).
fn ts_scalar(ts: &str, name: &str) -> u64 {
    let pre = format!("export const {name} = ");
    let hits: Vec<&str> = ts.lines().filter_map(|l| l.strip_prefix(pre.as_str())).collect();
    assert_eq!(hits.len(), 1, "TypeScript export {name}: {} lines", hits.len());
    parse_dec(hits[0])
}

/// The value of `"key": <v>` or `"key": "<v>"` (exactly one occurrence of the key).
fn json_scalar(j: &str, key: &str) -> u64 {
    let pat = format!("\"{key}\":");
    assert_eq!(j.matches(pat.as_str()).count(), 1, "JSON key {key}");
    let rest = j.split(pat.as_str()).nth(1).unwrap().trim_start();
    let rest = rest.strip_prefix('"').unwrap_or(rest);
    let num: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    parse_dec(&num)
}

#[test]
fn typescript_scalars_match_the_crate_and_the_spec() {
    let ts = typescript();
    for (crate_v, spec_v, name, _) in scalars() {
        assert_eq!(crate_v, spec_v, "crate constant behind {name}");
        assert_eq!(ts_scalar(&ts, name), crate_v, "TypeScript {name}");
    }
}

#[test]
fn json_scalars_match_the_crate_and_the_spec() {
    let j = json();
    for (crate_v, spec_v, _, key) in scalars() {
        assert_eq!(crate_v, spec_v, "crate constant behind {key}");
        assert_eq!(json_scalar(&j, key), crate_v, "JSON {key}");
    }
    // modes and domains sit in their own objects
    assert!(j.contains(&format!("\"modes\": {{\"fixed\": {MODE_FIXED}, \"sponge\": {MODE_SPONGE}}}")));
}

#[test]
fn scalar_parsers_self_test() {
    assert_eq!(parse_dec(" 22;"), 22);
    assert_eq!(parse_dec("1n;"), 1);
    assert_eq!(ts_scalar("export const X = 7n;\nexport const XY = 8;", "X"), 7);
    assert_eq!(json_scalar("{\"a\": 3, \"b\": \"18446744069414584321\"}", "b"), P);
    assert_eq!(json_scalar("{\"a\": 3, \"b\": 4}", "a"), 3);
}

// ---- Round 3 (verifier mutants V60-V63): the NAMES are checked, not only the order of the hex
// values. V60 swapped the TypeScript names P2_EXT_INIT / P2_EXT_FINAL (values in the same
// order), V61 renamed P2_INTERNAL, V62 swapped the JSON keys ext_init / ext_final, V63 renamed
// diag_m_1: all four survived the suite, since `hex_values` reads the values in order and never
// the name they are bound to. The tests below parse each TypeScript `export const NAME = ...;`
// and each JSON key, require the exact list of names, and compare the value bound to each name
// with the matching crate array.

/// A parsed TypeScript value: a number (hex or decimal, optional bigint suffix) or an array.
#[derive(Debug, PartialEq)]
enum Ts {
    Num(u64),
    Arr(Vec<Ts>),
}

fn ts_value(s: &str) -> (Ts, &str) {
    let s = s.trim_start();
    if let Some(mut rest) = s.strip_prefix('[') {
        let mut items = Vec::new();
        loop {
            rest = rest.trim_start();
            if let Some(r) = rest.strip_prefix(']') {
                return (Ts::Arr(items), r);
            }
            let (v, r) = ts_value(rest);
            items.push(v);
            rest = r.trim_start();
            if let Some(r) = rest.strip_prefix(',') {
                rest = r;
            } else {
                assert!(rest.starts_with(']'), "TypeScript array: expected , or ] at {:?}", &rest[..rest.len().min(20)]);
            }
        }
    }
    let end = s.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap_or(s.len());
    let tok = &s[..end];
    let t = tok.strip_suffix('n').unwrap_or(tok);
    let v = match t.strip_prefix("0x") {
        Some(h) => u64::from_str_radix(h, 16),
        None => t.parse::<u64>(),
    }
    .unwrap_or_else(|e| panic!("TypeScript literal {tok:?}: {e}"));
    (Ts::Num(v), &s[end..])
}

/// Every `export const NAME[: type] = value;`, in order (line comments removed first).
fn ts_exports(ts: &str) -> Vec<(String, Ts)> {
    let code = ts.lines().map(|l| l.split("//").next().unwrap()).collect::<Vec<_>>().join("\n");
    let mut out = Vec::new();
    let mut rest = code.as_str();
    while let Some(i) = rest.find("export const ") {
        rest = &rest[i + "export const ".len()..];
        let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).unwrap();
        let name = rest[..end].to_string();
        let eq = rest.find('=').expect("export without =");
        let (v, tail) = ts_value(&rest[eq + 1..]);
        let tail = tail.trim_start();
        assert!(tail.starts_with(';'), "export {name}: value not followed by ;");
        out.push((name, v));
        rest = tail;
    }
    out
}

/// A parsed JSON value (the subset the emitter writes).
#[derive(Debug, PartialEq)]
enum Js {
    Obj(Vec<(String, Js)>),
    Arr(Vec<Js>),
    Str(String),
    Num(u64),
}

fn js_value(s: &str) -> (Js, &str) {
    let s = s.trim_start();
    if let Some(mut rest) = s.strip_prefix('{') {
        let mut kv = Vec::new();
        loop {
            rest = rest.trim_start();
            if let Some(r) = rest.strip_prefix('}') {
                return (Js::Obj(kv), r);
            }
            let (k, r) = js_value(rest);
            let Js::Str(k) = k else { panic!("JSON key is not a string") };
            let r = r.trim_start().strip_prefix(':').expect("JSON: missing :");
            let (v, r) = js_value(r);
            kv.push((k, v));
            rest = r.trim_start();
            rest = rest.strip_prefix(',').unwrap_or(rest);
        }
    }
    if let Some(mut rest) = s.strip_prefix('[') {
        let mut items = Vec::new();
        loop {
            rest = rest.trim_start();
            if let Some(r) = rest.strip_prefix(']') {
                return (Js::Arr(items), r);
            }
            let (v, r) = js_value(rest);
            items.push(v);
            rest = r.trim_start();
            rest = rest.strip_prefix(',').unwrap_or(rest);
        }
    }
    if let Some(body) = s.strip_prefix('"') {
        let mut out = String::new();
        let mut it = body.char_indices();
        while let Some((i, c)) = it.next() {
            match c {
                '"' => return (Js::Str(out), &body[i + 1..]),
                '\\' => out.push(it.next().expect("JSON escape at end").1),
                c => out.push(c),
            }
        }
        panic!("JSON: unterminated string");
    }
    let end = s.find(|c: char| !c.is_ascii_digit()).unwrap_or(s.len());
    assert!(end > 0, "JSON: unexpected {:?}", &s[..s.len().min(20)]);
    (Js::Num(s[..end].parse().unwrap()), &s[end..])
}

fn js_hex(v: &Js) -> u64 {
    match v {
        Js::Str(s) => u64::from_str_radix(s.strip_prefix("0x").expect("0x prefix"), 16).unwrap(),
        other => panic!("expected a hex string, got {other:?}"),
    }
}

fn js_row(v: &Js) -> Vec<u64> {
    match v {
        Js::Arr(a) => a.iter().map(js_hex).collect(),
        other => panic!("expected an array, got {other:?}"),
    }
}

fn js_rows(v: &Js) -> Vec<Vec<u64>> {
    match v {
        Js::Arr(a) => a.iter().map(js_row).collect(),
        other => panic!("expected an array of arrays, got {other:?}"),
    }
}

fn js_obj(v: &Js) -> &Vec<(String, Js)> {
    match v {
        Js::Obj(kv) => kv,
        other => panic!("expected an object, got {other:?}"),
    }
}

fn ts_row(v: &Ts) -> Vec<u64> {
    match v {
        Ts::Arr(a) => a.iter().map(|x| if let Ts::Num(n) = x { *n } else { panic!("nested array in a row") }).collect(),
        Ts::Num(_) => panic!("expected an array"),
    }
}

fn ts_rows(v: &Ts) -> Vec<Vec<u64>> {
    match v {
        Ts::Arr(a) => a.iter().map(ts_row).collect(),
        Ts::Num(_) => panic!("expected an array of arrays"),
    }
}

fn crate_rows<const N: usize>(rs: &[[u64; N]]) -> Vec<Vec<u64>> {
    rs.iter().map(|r| r.to_vec()).collect()
}

fn zeros_rows() -> Vec<Vec<u64>> {
    ZEROS_V2.iter().map(|z| z.limbs().to_vec()).collect()
}

#[test]
fn typescript_binds_each_array_to_its_own_name() {
    let ex = ts_exports(&typescript());
    let names: Vec<&str> = ex.iter().map(|(n, _)| n.as_str()).collect();
    assert_eq!(
        names,
        [
            "P2_P", "P2_WIDTH", "P2_ROUNDS_F", "P2_ROUNDS_P", "P2_DIAG_M_1", "P2_EXT_INIT", "P2_INTERNAL", "P2_EXT_FINAL",
            "DOMAIN_TAG", "MODE_FIXED", "MODE_SPONGE", "DOMAIN_NULLIFIER", "DOMAIN_MERKLE_NODE", "DOMAIN_POOL_TAG",
            "DOMAIN_GENERIC", "TREE_DEPTH", "ZEROS_V2",
        ],
        "the exact list of TypeScript exports"
    );
    let get = |n: &str| &ex.iter().find(|(k, _)| k == n).unwrap().1;
    assert_eq!(ts_row(get("P2_DIAG_M_1")), DIAG_M_1.to_vec(), "P2_DIAG_M_1");
    assert_eq!(ts_rows(get("P2_EXT_INIT")), crate_rows(&EXT_INIT), "P2_EXT_INIT");
    assert_eq!(ts_row(get("P2_INTERNAL")), INTERNAL.to_vec(), "P2_INTERNAL");
    assert_eq!(ts_rows(get("P2_EXT_FINAL")), crate_rows(&EXT_FINAL), "P2_EXT_FINAL");
    assert_eq!(ts_rows(get("ZEROS_V2")), zeros_rows(), "ZEROS_V2");
    assert_eq!(get("DOMAIN_TAG"), &Ts::Num(DOMAIN_TAG), "DOMAIN_TAG");
    // every scalar, by name (the crate constant is checked against the spec in scalars())
    for (crate_v, _, name, _) in scalars() {
        assert_eq!(get(name), &Ts::Num(crate_v), "TypeScript {name}");
    }
}

#[test]
fn json_binds_each_array_to_its_own_key() {
    let j = json();
    let (root, tail) = js_value(&j);
    assert!(tail.trim().is_empty(), "trailing text after the JSON object");
    let kv = js_obj(&root);
    let keys: Vec<&str> = kv.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(
        keys,
        [
            "comment", "p_decimal", "width", "rounds_f", "rounds_p", "diag_m_1", "ext_init", "internal", "ext_final",
            "domain_tag", "modes", "domains", "tree_depth", "zeros_v2",
        ],
        "the exact list of JSON keys"
    );
    let get = |k: &str| &kv.iter().find(|(n, _)| n == k).unwrap().1;
    assert_eq!(js_row(get("diag_m_1")), DIAG_M_1.to_vec(), "diag_m_1");
    assert_eq!(js_rows(get("ext_init")), crate_rows(&EXT_INIT), "ext_init");
    assert_eq!(js_row(get("internal")), INTERNAL.to_vec(), "internal");
    assert_eq!(js_rows(get("ext_final")), crate_rows(&EXT_FINAL), "ext_final");
    assert_eq!(js_rows(get("zeros_v2")), zeros_rows(), "zeros_v2");
    assert_eq!(js_hex(get("domain_tag")), DOMAIN_TAG, "domain_tag");
    assert_eq!(get("p_decimal"), &Js::Str(P.to_string()), "p_decimal");
    assert_eq!(get("width"), &Js::Num(WIDTH as u64));
    assert_eq!(get("rounds_f"), &Js::Num(ROUNDS_F as u64));
    assert_eq!(get("rounds_p"), &Js::Num(ROUNDS_P as u64));
    assert_eq!(get("tree_depth"), &Js::Num(DEPTH as u64));
    assert_eq!(
        js_obj(get("modes")),
        &vec![("fixed".to_string(), Js::Num(MODE_FIXED)), ("sponge".to_string(), Js::Num(MODE_SPONGE))]
    );
    assert_eq!(
        js_obj(get("domains")),
        &vec![
            ("nullifier".to_string(), Js::Num(Domain::NULLIFIER.id())),
            ("merkle_node".to_string(), Js::Num(Domain::MERKLE_NODE.id())),
            ("pool_tag".to_string(), Js::Num(Domain::POOL_TAG.id())),
            ("generic".to_string(), Js::Num(Domain::GENERIC.id())),
        ]
    );
}

#[test]
fn name_parsers_self_test() {
    // a swap of two names with the values left in place must be visible to the parsers
    let good = "export const A: readonly bigint[] = [0x1n, 0x2n];\nexport const B = [\n  [3n, 0x4n],\n];\n";
    let ex = ts_exports(good);
    assert_eq!(
        ex,
        vec![
            ("A".to_string(), Ts::Arr(vec![Ts::Num(1), Ts::Num(2)])),
            ("B".to_string(), Ts::Arr(vec![Ts::Arr(vec![Ts::Num(3), Ts::Num(4)])])),
        ]
    );
    let swapped = good.replace("const A", "const TMP").replace("const B", "const A").replace("const TMP", "const B");
    assert_ne!(ts_exports(&swapped), ex);
    let (j, _) = js_value("{\"a\": [\"0x1\", \"0x2\"], \"b\": {\"c\": 3}, \"s\": \"x\\\"y\"}");
    assert_eq!(
        j,
        Js::Obj(vec![
            ("a".to_string(), Js::Arr(vec![Js::Str("0x1".into()), Js::Str("0x2".into())])),
            ("b".to_string(), Js::Obj(vec![("c".to_string(), Js::Num(3))])),
            ("s".to_string(), Js::Str("x\"y".into())),
        ])
    );
}
