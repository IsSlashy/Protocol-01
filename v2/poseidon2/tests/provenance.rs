//! (4) Constant provenance: every constant regenerates from the published generator
//! (Horizen Labs `poseidon2_rust_params.sage`, Grain LFSR, commit 055bde3f), ported to Rust
//! in `tests/common`, and equals both the crate's `constants.rs` and the vendored Horizen Labs
//! instance file text (`tests/data/hl_goldilocks_t12_055bde3f.rs.txt`).
#![allow(clippy::needless_range_loop, clippy::manual_is_multiple_of, clippy::manual_repeat_n, clippy::assertions_on_constants, clippy::doc_lazy_continuation)] // test code: index-heavy linear algebra

mod common;

use p01_poseidon2::constants::{DIAG_M_1, EXT_FINAL, EXT_INIT, INTERNAL};

fn hl_block(text: &str, name: &str) -> Vec<u64> {
    let start = text.find(&format!("pub static ref {name}:")).expect(name);
    let rest = &text[start..];
    let end = rest.find("\n    ];").expect("end of block");
    rest[..end]
        .split("from_hex(\"0x")
        .skip(1)
        .map(|s| u64::from_str_radix(&s[..16], 16).unwrap())
        .collect()
}

#[test]
fn crate_constants_equal_the_vendored_horizen_labs_file() {
    let text = include_str!("data/hl_goldilocks_t12_055bde3f.rs.txt");
    let diag = hl_block(text, "MAT_DIAG12_M_1");
    let rc = hl_block(text, "RC12");
    let internal = hl_block(text, "MAT_INTERNAL12");
    assert_eq!(diag.len(), 12);
    assert_eq!(rc.len(), 30 * 12);
    assert_eq!(internal.len(), 144);
    assert_eq!(diag.as_slice(), DIAG_M_1.as_slice());
    for r in 0..4 {
        assert_eq!(&rc[12 * r..12 * r + 12], EXT_INIT[r].as_slice(), "initial full round {r}");
        assert_eq!(&rc[12 * (26 + r)..12 * (26 + r) + 12], EXT_FINAL[r].as_slice(), "final full round {r}");
    }
    for r in 0..22 {
        let row = &rc[12 * (4 + r)..12 * (4 + r) + 12];
        assert_eq!(row[0], INTERNAL[r], "partial round {r}");
        assert!(row[1..].iter().all(|&x| x == 0), "partial round {r} has constants off lane 0");
    }
    // MAT_INTERNAL12 = J - I + diag(mu) with mu = DIAG_M_1 + 1.
    for i in 0..12 {
        for j in 0..12 {
            let want = if i == j { common::ad(DIAG_M_1[i], 1) } else { 1 };
            assert_eq!(internal[12 * i + j], want);
        }
    }
}

#[test]
fn constants_regenerate_from_the_grain_lfsr() {
    let (rows, diag_m_1, draw) = common::regenerate(8, 22);
    assert_eq!(rows.len(), 30);
    for r in 0..4 {
        assert_eq!(rows[r], EXT_INIT[r]);
        assert_eq!(rows[26 + r], EXT_FINAL[r]);
    }
    for r in 0..22 {
        assert_eq!(rows[4 + r][0], INTERNAL[r]);
    }
    assert_eq!(diag_m_1, DIAG_M_1);
    // Measured with the Python port too (logs/wp2/py-constants-provenance.log): draws 1-8 fail
    // the minimal-polynomial condition at k = 1, draw 9 is accepted.
    assert_eq!(draw, 9);
}

#[test]
fn grain_seed_depends_on_the_round_numbers() {
    // Sanity for the R_P = 23 alternative discussed in the cryptanalysis memo: a different
    // R_P reseeds Grain, so every constant changes (Python: RC[0][0] = 0x149f4cdb629a43ad).
    let mut g = common::Grain::new(1, 0, 64, 12, 8, 23);
    let mut v = g.bits64();
    while v >= common::P {
        v = g.bits64();
    }
    assert_eq!(v, 0x149f4cdb629a43ad);
    assert_ne!(v, EXT_INIT[0][0]);
}
