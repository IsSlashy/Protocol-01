//! (2b) Differential against the independent Python reference (`reference/p2_ref.py`,
//! written from the paper, the HL Sage generator and SPEC.md). The fixture
//! `tests/data/py_vectors.txt` covers the permutation (2,004 cases), the sponge, the
//! fixed-mode constructions, the pool tag, commitments through a pool tag and ZEROS_V2.
#![allow(clippy::needless_range_loop, clippy::manual_is_multiple_of, clippy::manual_repeat_n, clippy::assertions_on_constants, clippy::doc_lazy_continuation)] // test code: index-heavy linear algebra

use p01_poseidon2::hash::{commitment, hash_elements, nullifier, pool_tag, Digest, Domain, DOMAIN_TAG};
use p01_poseidon2::permutation::permute;
use p01_poseidon2::tree::{compress, ZEROS_V2};

fn hx(s: &str) -> u64 {
    u64::from_str_radix(s, 16).unwrap()
}

fn d4(v: &[u64]) -> Digest {
    Digest::from_limbs([v[0], v[1], v[2], v[3]]).expect("canonical")
}

fn pool_id(hexs: &str) -> [u8; 32] {
    let mut pk = [0u8; 32];
    for i in 0..32 {
        pk[i] = u8::from_str_radix(&hexs[2 * i..2 * i + 2], 16).unwrap();
    }
    pk
}

/// `P2([a, b, cap])[0..4]` (SPEC.md, "Fixed").
fn fixed_layout(cap: &[u64], a: &[u64], b: &[u64]) -> [u64; 4] {
    let mut s = [0u64; 12];
    s[0..4].copy_from_slice(a);
    s[4..8].copy_from_slice(b);
    s[8..12].copy_from_slice(cap);
    permute(&mut s);
    [s[0], s[1], s[2], s[3]]
}

#[test]
fn every_python_case_matches() {
    let text = include_str!("data/py_vectors.txt");
    let mut counts = std::collections::BTreeMap::<&str, usize>::new();
    for line in text.lines() {
        if let Some(tag) = line.strip_prefix("# domain_tag ") {
            assert_eq!(hx(tag), DOMAIN_TAG);
            continue;
        }
        if line.starts_with('#') || line.is_empty() {
            continue;
        }
        let (lhs, rhs) = line.split_once(" -> ").unwrap();
        let out: Vec<u64> = rhs.split_whitespace().map(hx).collect();
        let mut f = lhs.split_whitespace();
        let kind = f.next().unwrap();
        *counts.entry(kind).or_default() += 1;
        match kind {
            "perm" => {
                let v: Vec<u64> = f.map(hx).collect();
                let mut s: [u64; 12] = v.try_into().unwrap();
                permute(&mut s);
                assert_eq!(s.as_slice(), out.as_slice(), "{line}");
            }
            "sponge" => {
                let dom: u64 = f.next().unwrap().parse().unwrap();
                let len: usize = f.next().unwrap().parse().unwrap();
                let msg: Vec<u64> = f.map(hx).collect();
                assert_eq!(msg.len(), len);
                let d = Domain::sponge(dom).expect("sponge domain");
                let got = hash_elements(d, &msg).expect("canonical");
                assert_eq!(got.limbs().as_slice(), out.as_slice(), "{line}");
            }
            "node" | "nullifier" | "commitment" => {
                let v: Vec<u64> = f.map(hx).collect();
                let got = match kind {
                    "node" => compress(&d4(&v[0..4]), &d4(&v[4..8])).limbs(),
                    "nullifier" => nullifier(&d4(&v[0..4]), &d4(&v[4..8])).limbs(),
                    // Round 3: `commitment()` takes a PoolTag, which only `pool_tag()` builds, so
                    // these cases (random 4-felt capacity c, then N, r) are checked through the
                    // fixed-mode layout P2([N, r, c])[0..4]; `commitment_pool` below checks the
                    // function itself.
                    _ => fixed_layout(&v[0..4], &v[4..8], &v[8..12]),
                };
                assert_eq!(got.as_slice(), out.as_slice(), "{line}");
            }
            "commitment_pool" => {
                let pk = pool_id(f.next().unwrap());
                let v: Vec<u64> = f.map(hx).collect();
                let got = commitment(&pool_tag(&pk), &d4(&v[0..4]), &d4(&v[4..8]));
                assert_eq!(got.limbs().as_slice(), out.as_slice(), "{line}");
            }
            "pool_tag" => {
                let pk = pool_id(f.next().unwrap());
                assert_eq!(pool_tag(&pk).limbs().as_slice(), out.as_slice(), "{line}");
            }
            "zeros" => {
                let i: usize = f.next().unwrap().parse().unwrap();
                assert_eq!(ZEROS_V2[i].limbs().as_slice(), out.as_slice(), "{line}");
            }
            other => panic!("unknown case {other}"),
        }
    }
    eprintln!("python vector counts: {counts:?}");
    assert_eq!(counts["perm"], 2004);
    assert_eq!(counts["zeros"], 23);
    assert!(counts["sponge"] >= 60);
    assert_eq!(counts["node"], 64);
    assert_eq!(counts["pool_tag"], 8);
    assert_eq!(counts["commitment"], 64);
    assert_eq!(counts["commitment_pool"], 8);
}
