//! Public-API allow-list (gate WP2+WP3, 2026-09-23, item 2; break-verifier mutants A04-A09).
//!
//! The round-3 API closure (no public fixed mode with a caller-chosen capacity, no unchecked `iv`,
//! no unchecked `Digest` or `PoolTag` constructor) was guarded by names only: `compile_fail`
//! doctests on `hash_fixed`, `fixed`, `iv_unchecked`, `from_canonical`, `PoolTag(..)`, `into()` and
//! `default()`. A new public route under a NEW name (`PoolTag::from_digest`, `iv_raw`,
//! `Domain::new`, ...) passed every test. This test lists every public item, derive and trait impl
//! of the crate's source, line by line, and fails on any addition, removal or change. Changing
//! the public API therefore means editing `ALLOWED` below, in review.
//!
//! This is misuse resistance for Rust callers, not a security boundary: `permute` is public, so
//! any capacity is a few lines away. The boundary is the on-chain `pool_tag` pinning (SPEC.md).

const SOURCES: &[(&str, &str)] = &[
    ("lib.rs", include_str!("../src/lib.rs")),
    ("field.rs", include_str!("../src/field.rs")),
    ("constants.rs", include_str!("../src/constants.rs")),
    ("permutation.rs", include_str!("../src/permutation.rs")),
    ("hash.rs", include_str!("../src/hash.rs")),
    ("tree.rs", include_str!("../src/tree.rs")),
    ("emit.rs", include_str!("../src/emit.rs")),
];

/// Every `pub` item line, `#[derive(..)]` line, `impl .. for ..` line and `#[macro_export]` of
/// the code (comments removed), cut at ` =` and stripped of a trailing `{`, `;` or `,`.
const ALLOWED: &[&str] = &[
    "lib.rs: pub mod constants",
    "lib.rs: pub mod field",
    "lib.rs: pub mod hash",
    "lib.rs: pub mod permutation",
    "lib.rs: pub mod tree",
    "lib.rs: pub mod emit",
    "field.rs: pub const P: u64",
    "field.rs: pub const fn canonical(x: u64) -> u64",
    "field.rs: pub const fn add(a: u64, b: u64) -> u64",
    "field.rs: pub const fn sub(a: u64, b: u64) -> u64",
    "field.rs: pub const fn reduce128(x: u128) -> u64",
    "field.rs: pub const fn mul(a: u64, b: u64) -> u64",
    "field.rs: pub const fn pow7(x: u64) -> u64",
    "constants.rs: pub const DIAG_M_1: [u64; 12]",
    "constants.rs: pub const EXT_INIT: [[u64; 12]; 4]",
    "constants.rs: pub const EXT_FINAL: [[u64; 12]; 4]",
    "constants.rs: pub const INTERNAL: [u64; 22]",
    "permutation.rs: pub const WIDTH: usize",
    "permutation.rs: pub const RATE: usize",
    "permutation.rs: pub const CAPACITY: usize",
    "permutation.rs: pub const ROUNDS_F: usize",
    "permutation.rs: pub const ROUNDS_P: usize",
    "permutation.rs: #[derive(Clone, Copy, Debug)]",
    "permutation.rs: pub struct Params<const RP: usize>",
    "permutation.rs: pub ext_init: [[u64; WIDTH]; 4]",
    "permutation.rs: pub internal: [u64; RP]",
    "permutation.rs: pub ext_final: [[u64; WIDTH]; 4]",
    "permutation.rs: pub diag_m_1: [u64; WIDTH]",
    "permutation.rs: pub const HL_GOLDILOCKS_12: Params<ROUNDS_P>",
    "permutation.rs: pub fn external_linear_layer(s: &mut [u64; WIDTH])",
    "permutation.rs: pub fn internal_linear_layer(s: &mut [u64; WIDTH], diag_m_1: &[u64; WIDTH])",
    "permutation.rs: pub fn permute_with<const RP: usize>(params: &Params<RP>, s: &mut [u64; WIDTH])",
    "permutation.rs: pub fn permute(s: &mut [u64; WIDTH])",
    "hash.rs: pub const DOMAIN_TAG: u64",
    "hash.rs: pub const MODE_FIXED: u64",
    "hash.rs: pub const MODE_SPONGE: u64",
    "hash.rs: #[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, PartialOrd, Ord)]",
    "hash.rs: pub struct Digest([u64; 4])",
    "hash.rs: pub const ZERO: Digest",
    "hash.rs: pub const fn from_limbs(l: [u64; 4]) -> Option<Digest>",
    "hash.rs: pub const fn limbs(&self) -> [u64; 4]",
    "hash.rs: pub fn to_bytes(&self) -> [u8; 32]",
    "hash.rs: pub fn from_bytes(b: &[u8; 32]) -> Option<Digest>",
    "hash.rs: #[derive(Clone, Copy, PartialEq, Eq, Debug)]",
    "hash.rs: pub struct Domain(u64)",
    "hash.rs: pub const NULLIFIER: Domain",
    "hash.rs: pub const MERKLE_NODE: Domain",
    "hash.rs: pub const POOL_TAG: Domain",
    "hash.rs: pub const GENERIC: Domain",
    "hash.rs: pub const fn sponge(id: u64) -> Option<Domain>",
    "hash.rs: pub const fn id(&self) -> u64",
    "hash.rs: pub const fn iv(domain: Domain, len: u64, mode: u64) -> Option<[u64; 4]>",
    "hash.rs: #[derive(Clone, Copy, PartialEq, Eq, Debug)]",
    "hash.rs: pub enum HashError",
    "hash.rs: pub fn nullifier(secret: &Digest, rho: &Digest) -> Digest",
    "hash.rs: pub fn commitment(pool_tag: &PoolTag, nullifier: &Digest, r: &Digest) -> Digest",
    "hash.rs: #[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]",
    "hash.rs: pub struct PoolTag(Digest)",
    "hash.rs: pub const fn digest(&self) -> Digest",
    "hash.rs: pub const fn limbs(&self) -> [u64; 4]",
    "hash.rs: pub fn pool_tag(pool_id: &[u8; 32]) -> PoolTag",
    "hash.rs: pub fn hash_elements(domain: Domain, input: &[u64]) -> Result<Digest, HashError>",
    "tree.rs: pub const DEPTH: usize",
    "tree.rs: pub fn compress(left: &Digest, right: &Digest) -> Digest",
    "tree.rs: pub fn root_from_path(leaf: &Digest, index: u32, siblings: &[Digest; DEPTH]) -> Option<Digest>",
    "tree.rs: pub const ZEROS_V2: [Digest; DEPTH + 1]",
    "emit.rs: pub fn typescript() -> String",
    "emit.rs: pub fn json() -> String",
];

fn strip_comments(src: &str) -> String {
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

fn api_lines(name: &str, src: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in strip_comments(src).lines() {
        let t = line.trim();
        let is_api = t.starts_with("pub ")
            || t.starts_with("#[derive(")
            || (t.starts_with("impl") && t.contains(" for "))
            || t.starts_with("#[macro_export");
        if !is_api {
            continue;
        }
        let t = match t.find(" =") {
            Some(i) => &t[..i],
            None => t,
        };
        out.push(format!("{name}: {}", t.trim_end_matches([' ', '{', ';', ','])));
    }
    out
}

#[test]
fn public_api_is_exactly_the_allow_list() {
    let got: Vec<String> = SOURCES.iter().flat_map(|(n, s)| api_lines(n, s)).collect();
    let extra: Vec<&String> = got.iter().filter(|g| !ALLOWED.contains(&g.as_str())).collect();
    let missing: Vec<&&str> = ALLOWED.iter().filter(|a| !got.iter().any(|g| g == *a)).collect();
    assert!(
        extra.is_empty() && missing.is_empty() && got.len() == ALLOWED.len(),
        "public API changed; review it and update ALLOWED.\n  new or changed: {extra:#?}\n  gone: {missing:#?}"
    );
}

#[test]
fn allow_list_detector_self_test() {
    // the six break-verifier survivors A04-A09 and the three compile-time closures A01-A03
    let added = [
        "    pub const fn from_digest(d: Digest) -> PoolTag { PoolTag(d) }",
        "    pub fn from_bytes(b: &[u8; 32]) -> Option<PoolTag> { None }",
        "pub fn fixed_capacity(cap: &[u64; 4], a: &Digest, b: &Digest) -> Digest { fixed(cap, a, b) }",
        "pub const fn iv_raw(domain: Domain, len: u64, mode: u64) -> [u64; 4] { iv_unchecked(domain, len, mode) }",
        "    pub const fn from_raw(l: [u64; 4]) -> Digest { Digest(l) }",
        "    pub const fn new(id: u64) -> Domain { Domain(id) }",
        "impl From<Digest> for PoolTag { fn from(d: Digest) -> Self { PoolTag(d) } }",
        "#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, Default)]",
        "pub struct PoolTag(pub Digest);",
    ];
    for a in added {
        let l = api_lines("hash.rs", a);
        assert_eq!(l.len(), 1, "{a}");
        assert!(!ALLOWED.contains(&l[0].as_str()), "{a}");
    }
    // comments and crate-private items are not API
    for not_api in ["// pub fn x()", "/* pub fn x() */", "pub(crate) fn fixed(", "    pub(crate) const fn from_canonical("] {
        assert!(api_lines("hash.rs", not_api).is_empty(), "{not_api}");
    }
}
