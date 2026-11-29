//! The recorded proof bytes of the prover at commit 516b914e (lane prover,
//! frontier run 2026-11-03), and how a new proof is held to them. Included by
//! `v2/vjs/tests/prover_bytes.rs` and `v2/wasm/tests/prover_bytes.rs`.
//!
//! `prover_bytes_v61.txt` holds one line per proof:
//! `label|sha256(proof)|section=prefix,...`, the prefix being the first 16
//! hex digits of the SHA-256 of that section of the proof (the header's salt,
//! trace cap, quotient cap, OOD values, FRI caps, final polynomial and nonce,
//! then all the queries), so a difference is located as well as detected.
#![allow(dead_code)]

use p01_compact_v2::layout::{H_OOD, H_QUOTIENT_CAP, H_SALT, H_TRACE_CAP};
use p01_compact_v2::params::ProfileV61 as S;
use p01_compact_v2::shape::Shape;
use p01_transcript_v2::{Sha256, Sha2Backend as H};

/// The golden lines, recorded on 516b914e before any prover change.
pub const GOLDEN: &str = include_str!("prover_bytes_v61.txt");

/// Randomness sources per scenario.
pub const SEEDS: usize = 2;

/// The label of the wasm fixture's proof under source `k`.
pub fn wasm_label(k: usize) -> String {
    format!("wasm fixture (payment)#{k}")
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `label|sha256(proof)|section=prefix,...` for one proof.
pub fn line(label: &str, proof: &[u8]) -> String {
    assert_eq!(proof.len(), S::PROOF_BYTES, "{label}: proof length");
    let sections: [(&str, usize, usize); 8] = [
        ("salt", H_SALT, H_TRACE_CAP),
        ("trace_cap", H_TRACE_CAP, H_QUOTIENT_CAP),
        ("quot_cap", H_QUOTIENT_CAP, H_OOD),
        ("ood", H_OOD, S::H_FRI_CAPS),
        ("fri_caps", S::H_FRI_CAPS, S::H_FINAL_POLY),
        ("final_poly", S::H_FINAL_POLY, S::H_POW_NONCE),
        ("nonce", S::H_POW_NONCE, S::HEADER_BYTES),
        ("queries", S::HEADER_BYTES, S::PROOF_BYTES),
    ];
    let parts: Vec<String> =
        sections.iter().map(|(n, a, b)| format!("{n}={}", &hex(&H::hashv(&[&proof[*a..*b]]))[..16])).collect();
    format!("{label}|{}|{}", hex(&H::hashv(&[proof])), parts.join(","))
}

/// Compare `got` with the golden line of the same label; on a difference,
/// name the first section that differs.
pub fn check(got: &str) -> Result<(), String> {
    let label = got.split('|').next().unwrap();
    let want = GOLDEN.lines().find(|l| l.split('|').next() == Some(label)).ok_or(format!("{label}: no golden line"))?;
    if want == got {
        return Ok(());
    }
    let ws: Vec<&str> = want.split('|').nth(2).unwrap_or("").split(',').collect();
    let gs: Vec<&str> = got.split('|').nth(2).unwrap_or("").split(',').collect();
    let first = ws.iter().zip(gs.iter()).find(|(a, b)| a != b).map(|(a, _)| a.split('=').next().unwrap_or("?"));
    Err(format!("{label}: proof bytes differ, first differing section: {first:?}\n  want {want}\n  got  {got}"))
}

/// Write `lines` to the file named by P01_PROVER_BYTES_RECORD and return true,
/// or return false when the variable is unset (compare mode).
pub fn record(lines: &[String]) -> bool {
    match std::env::var("P01_PROVER_BYTES_RECORD") {
        Ok(path) => {
            std::fs::write(&path, lines.join("\n") + "\n").expect("write the record");
            eprintln!("recorded {} lines to {path}", lines.len());
            true
        }
        Err(_) => false,
    }
}
