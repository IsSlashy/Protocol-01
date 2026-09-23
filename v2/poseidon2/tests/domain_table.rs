//! Round 3 (verifier probes p07 and p08, logs/verify-wp2-break-r2/probes.log): the mode/domain
//! table of SPEC.md and the pool-tag capacity of the commitment are enforced by the public API.
//!
//! * `iv()` returns `Some` only for the pairs of the SPEC table: FIXED with NULLIFIER or
//!   MERKLE_NODE and len = 8; SPONGE with POOL_TAG, GENERIC or an application id (>= 256) and
//!   len < p. p07 found `iv(NULLIFIER, 3, SPONGE)`, `iv(MERKLE_NODE, 0, SPONGE)` and
//!   `iv(POOL_TAG, 8, FIXED)` all returning `Some`.
//! * The generic fixed mode with a caller-chosen capacity (`hash_fixed`) is no longer public, so
//!   a sponge IV cannot be fed to the fixed mode (p07: `hash_fixed(iv(GENERIC, 3, SPONGE),
//!   [11, 22, 33, 1], 0) == hash_elements(GENERIC, [11, 22, 33])`). The compile-time half of this
//!   is the `compile_fail` doctests in `src/hash.rs`.
//! * `commitment()` takes a `PoolTag`, which only `pool_tag()` constructs, so a fixed-mode IV
//!   cannot be passed as the pool tag (p08: `commitment(IV_NULLIFIER limbs, s, rho) ==
//!   nullifier(s, rho)`).
#![allow(clippy::needless_range_loop, clippy::manual_is_multiple_of, clippy::manual_repeat_n, clippy::assertions_on_constants, clippy::doc_lazy_continuation)] // test code

use p01_poseidon2::field::P;
use p01_poseidon2::hash::{
    commitment, hash_elements, iv, nullifier, pool_tag, Digest, Domain, PoolTag, DOMAIN_TAG, MODE_FIXED, MODE_SPONGE,
};
use p01_poseidon2::permutation::permute;
use p01_poseidon2::tree::compress;

fn d(a: u64) -> Digest {
    Digest::from_limbs([a, a + 1, a + 2, a + 3]).unwrap()
}

/// The SPEC.md table, written out literally (not derived from the crate).
fn spec_allows(domain_id: u64, len: u64, mode: u64) -> bool {
    match mode {
        0 => (domain_id == 1 || domain_id == 2) && len == 8,
        1 => (domain_id == 3 || domain_id == 4 || (256..P).contains(&domain_id)) && len < P,
        _ => false,
    }
}

fn fixed_layout(cap: [u64; 4], a: &Digest, b: &Digest) -> [u64; 4] {
    let mut s = [0u64; 12];
    s[0..4].copy_from_slice(&a.limbs());
    s[4..8].copy_from_slice(&b.limbs());
    s[8..12].copy_from_slice(&cap);
    permute(&mut s);
    [s[0], s[1], s[2], s[3]]
}

#[test]
fn iv_refuses_the_verifier_p07_pairs() {
    assert_eq!(iv(Domain::NULLIFIER, 3, MODE_SPONGE), None);
    assert_eq!(iv(Domain::MERKLE_NODE, 0, MODE_SPONGE), None);
    assert_eq!(iv(Domain::POOL_TAG, 8, MODE_FIXED), None);
    // and the other cross-mode pairs
    assert_eq!(iv(Domain::GENERIC, 8, MODE_FIXED), None);
    assert_eq!(iv(Domain::sponge(256).unwrap(), 8, MODE_FIXED), None);
    assert_eq!(iv(Domain::NULLIFIER, 8, MODE_SPONGE), None);
    assert_eq!(iv(Domain::MERKLE_NODE, 8, MODE_SPONGE), None);
    // fixed mode takes exactly 8 felts
    assert_eq!(iv(Domain::NULLIFIER, 7, MODE_FIXED), None);
    assert_eq!(iv(Domain::MERKLE_NODE, 9, MODE_FIXED), None);
    assert_eq!(iv(Domain::NULLIFIER, 0, MODE_FIXED), None);
    // the table's own entries
    assert_eq!(iv(Domain::NULLIFIER, 8, MODE_FIXED), Some([DOMAIN_TAG, 1, 8, 0]));
    assert_eq!(iv(Domain::MERKLE_NODE, 8, MODE_FIXED), Some([DOMAIN_TAG, 2, 8, 0]));
    assert_eq!(iv(Domain::POOL_TAG, 8, MODE_SPONGE), Some([DOMAIN_TAG, 3, 8, 1]));
    assert_eq!(iv(Domain::GENERIC, 3, MODE_SPONGE), Some([DOMAIN_TAG, 4, 3, 1]));
}

#[test]
fn iv_is_some_exactly_on_the_spec_table() {
    let domains = [
        Domain::NULLIFIER,
        Domain::MERKLE_NODE,
        Domain::POOL_TAG,
        Domain::GENERIC,
        Domain::sponge(256).unwrap(),
        Domain::sponge(1000).unwrap(),
        Domain::sponge(P - 1).unwrap(),
    ];
    let modes = [0u64, 1, 2, 3, P, u64::MAX];
    let lens = [0u64, 1, 3, 7, 8, 9, 16, 1 << 32, P - 1, P, P + 1, u64::MAX];
    let (mut some, mut none) = (0, 0);
    for dm in domains {
        for &mode in &modes {
            for &len in &lens {
                let want = spec_allows(dm.id(), len, mode);
                let got = iv(dm, len, mode);
                assert_eq!(got.is_some(), want, "iv(domain {}, len {len:#x}, mode {mode:#x}) = {got:?}", dm.id());
                if let Some(v) = got {
                    assert_eq!(v, [DOMAIN_TAG, dm.id(), len, mode]);
                    some += 1;
                } else {
                    none += 1;
                }
            }
        }
    }
    // 2 fixed entries (len 8) + 5 sponge domains x 9 canonical lengths
    assert_eq!((some, none), (2 + 5 * 9, 7 * 6 * 12 - (2 + 5 * 9)));
}

#[test]
fn the_table_ivs_are_the_ones_the_constructions_use() {
    let (a, b) = (d(10), d(20));
    // fixed mode: nullifier and node
    let niv = iv(Domain::NULLIFIER, 8, MODE_FIXED).unwrap();
    assert_eq!(nullifier(&a, &b).limbs(), fixed_layout(niv, &a, &b));
    let miv = iv(Domain::MERKLE_NODE, 8, MODE_FIXED).unwrap();
    assert_eq!(compress(&a, &b).limbs(), fixed_layout(miv, &a, &b));
    // sponge: [11, 22, 33] is one padded block [11, 22, 33, 1, 0, 0, 0, 0] under IV(GENERIC, 3, SPONGE)
    let siv = iv(Domain::GENERIC, 3, MODE_SPONGE).unwrap();
    let mut s = [11u64, 22, 33, 1, 0, 0, 0, 0, 0, 0, 0, 0];
    s[8..12].copy_from_slice(&siv);
    permute(&mut s);
    assert_eq!(hash_elements(Domain::GENERIC, &[11, 22, 33]).unwrap().limbs(), [s[0], s[1], s[2], s[3]]);
}

#[test]
fn commitment_takes_a_pool_tag_built_only_by_pool_tag() {
    let (n, r) = (d(1), d(2));
    let iv_n = iv(Domain::NULLIFIER, 8, MODE_FIXED).unwrap();
    let iv_m = iv(Domain::MERKLE_NODE, 8, MODE_FIXED).unwrap();
    for k in 0u8..64 {
        let mut id = [0u8; 32];
        id[0] = k;
        id[31] = k.wrapping_mul(37);
        let tag: PoolTag = pool_tag(&id);
        // the tag is the POOL_TAG sponge over the 8 u32 limbs of the id
        let limbs: Vec<u64> = (0..8).map(|i| u32::from_le_bytes(id[4 * i..4 * i + 4].try_into().unwrap()) as u64).collect();
        assert_eq!(tag.digest(), hash_elements(Domain::POOL_TAG, &limbs).unwrap());
        assert_eq!(tag.limbs(), tag.digest().limbs());
        // the capacity of the commitment is the tag
        assert_eq!(commitment(&tag, &n, &r).limbs(), fixed_layout(tag.limbs(), &n, &r));
        // a real tag is not a fixed-mode IV (their limb 0 would be DOMAIN_TAG)
        assert_ne!(tag.limbs(), iv_n);
        assert_ne!(tag.limbs(), iv_m);
        assert_ne!(commitment(&tag, &n, &r), nullifier(&n, &r));
        assert_ne!(commitment(&tag, &n, &r), compress(&n, &r));
    }
    // different pools give different commitments for the same note
    assert_ne!(commitment(&pool_tag(&[1; 32]), &n, &r), commitment(&pool_tag(&[2; 32]), &n, &r));
}
