//! Digest encoding, domain separation, padding and tree behaviour (SPEC.md).
#![allow(clippy::needless_range_loop, clippy::manual_is_multiple_of, clippy::manual_repeat_n, clippy::assertions_on_constants, clippy::doc_lazy_continuation)] // test code: index-heavy linear algebra

use p01_poseidon2::field::P;
use p01_poseidon2::hash::{
    commitment, hash_elements, iv, nullifier, pool_tag, Digest, Domain, HashError, DOMAIN_TAG, MODE_FIXED, MODE_SPONGE,
};
use p01_poseidon2::permutation::permute;
use p01_poseidon2::tree::{compress, root_from_path, DEPTH, ZEROS_V2};

fn d(a: u64) -> Digest {
    Digest::from_limbs([a, a + 1, a + 2, a + 3]).unwrap()
}

#[test]
fn domain_tag_is_the_ascii_string_and_canonical() {
    assert_eq!(DOMAIN_TAG, u64::from_le_bytes(*b"p01v2-P2"));
    assert!(DOMAIN_TAG < P);
    assert_eq!(iv(Domain::NULLIFIER, 8, MODE_FIXED), Some([DOMAIN_TAG, 1, 8, 0]));
    assert_eq!(iv(Domain::GENERIC, 5, MODE_SPONGE), Some([DOMAIN_TAG, 4, 5, 1]));
}

#[test]
fn digest_bytes_round_trip_and_reject_non_canonical_limbs() {
    let x = Digest::from_limbs([1, P - 1, 0, 0x0123_4567_89ab_cdef]).unwrap();
    let b = x.to_bytes();
    assert_eq!(&b[0..8], &1u64.to_le_bytes());
    assert_eq!(Digest::from_bytes(&b), Some(x));
    let mut bad = b;
    bad[8..16].copy_from_slice(&P.to_le_bytes()); // limb 1 = p: non-canonical
    assert_eq!(Digest::from_bytes(&bad), None);
    assert_eq!(Digest::from_limbs([0, 0, 0, u64::MAX]), None);
    assert_eq!(Digest::ZERO.limbs(), [0; 4]);
}

#[test]
fn fixed_mode_is_one_permutation_of_rate_then_capacity() {
    let (a, b) = (d(10), d(20));
    let cap = iv(Domain::MERKLE_NODE, 8, MODE_FIXED).unwrap();
    let mut s = [0u64; 12];
    s[0..4].copy_from_slice(&a.limbs());
    s[4..8].copy_from_slice(&b.limbs());
    s[8..12].copy_from_slice(&cap);
    permute(&mut s);
    assert_eq!(compress(&a, &b).limbs(), [s[0], s[1], s[2], s[3]]);
}

#[test]
fn domains_separate_the_same_inputs() {
    let (a, b) = (d(1), d(2));
    let n = nullifier(&a, &b);
    let node = compress(&a, &b);
    let tag = pool_tag(&[7u8; 32]);
    let c = commitment(&tag, &a, &b);
    assert_ne!(n, node);
    assert_ne!(n, c);
    assert_ne!(node, c);
    // order matters
    assert_ne!(compress(&a, &b), compress(&b, &a));
    // sponge domains
    let m = [1u64, 2, 3];
    assert_ne!(hash_elements(Domain::GENERIC, &m).unwrap(), hash_elements(Domain::POOL_TAG, &m).unwrap());
    assert_ne!(
        hash_elements(Domain::sponge(1000).unwrap(), &m).unwrap(),
        hash_elements(Domain::sponge(1001).unwrap(), &m).unwrap()
    );
}

#[test]
fn sponge_padding_and_length_binding() {
    let g = Domain::GENERIC;
    // m and m||0 differ (length is bound in the IV and by 10* padding)
    let a = hash_elements(g, &[5, 6, 7]).unwrap();
    let b = hash_elements(g, &[5, 6, 7, 0]).unwrap();
    assert_ne!(a, b);
    // m||1 vs m (the pad felt itself)
    assert_ne!(hash_elements(g, &[5, 6, 7, 1]).unwrap(), a);
    // empty input is well defined and differs from [0]
    assert_ne!(hash_elements(g, &[]).unwrap(), hash_elements(g, &[0]).unwrap());
    // 8 and 16 felts (full blocks) still get a padding block
    let eight: Vec<u64> = (1..=8).collect();
    let mut nine = eight.clone();
    nine.push(1);
    assert_ne!(hash_elements(g, &eight).unwrap(), hash_elements(g, &nine).unwrap());
    // non-canonical input is rejected, not reduced
    assert_eq!(hash_elements(g, &[P]), Err(HashError::NonCanonical { index: 0 }));
}

#[test]
fn reserved_domain_ids_are_refused() {
    assert!(Domain::sponge(0).is_none());
    assert!(Domain::sponge(1).is_none()); // NULLIFIER is fixed-mode only
    assert!(Domain::sponge(2).is_none()); // MERKLE_NODE is fixed-mode only
    assert!(Domain::sponge(5).is_none());
    assert!(Domain::sponge(255).is_none());
    assert!(Domain::sponge(P).is_none());
    assert_eq!(Domain::sponge(3), Some(Domain::POOL_TAG));
    assert_eq!(Domain::sponge(4), Some(Domain::GENERIC));
    assert!(Domain::sponge(256).is_some());
}

#[test]
fn zeros_chain_and_empty_root() {
    assert_eq!(DEPTH, 22);
    assert_eq!(ZEROS_V2.len(), 23);
    assert_eq!(ZEROS_V2[0], Digest::ZERO);
    for i in 0..DEPTH {
        assert_eq!(ZEROS_V2[i + 1], compress(&ZEROS_V2[i], &ZEROS_V2[i]), "level {i}");
    }
    // the empty tree: any index, zero leaf, zero siblings -> ZEROS_V2[22]
    let sib: [Digest; 22] = core::array::from_fn(|i| ZEROS_V2[i]);
    assert_eq!(root_from_path(&Digest::ZERO, 0, &sib), Some(ZEROS_V2[22]));
    assert_eq!(root_from_path(&Digest::ZERO, (1 << 22) - 1, &sib), Some(ZEROS_V2[22]));
    assert_eq!(root_from_path(&Digest::ZERO, 1 << 22, &sib), None); // index out of range
}

#[test]
fn root_from_path_orders_children_by_index_bits() {
    let leaf = d(100);
    let sib: [Digest; 22] = core::array::from_fn(|i| d(1000 + 10 * i as u64));
    let idx: u32 = 0b10_1100_0011_0101_0110_1001;
    let mut cur = leaf;
    for i in 0..22 {
        cur = if (idx >> i) & 1 == 0 { compress(&cur, &sib[i]) } else { compress(&sib[i], &cur) };
    }
    assert_eq!(root_from_path(&leaf, idx, &sib), Some(cur));
}
