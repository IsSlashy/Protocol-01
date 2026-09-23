//! Every hashing / decoding entry point that takes raw u64 values refuses a value >= p instead
//! of reducing it (verifier finding F28, round 1): Digest decoding (all 4 limbs, both decoders),
//! the sponge input (any index, any length) and the IV length (`iv`). Round 3: the scope is
//! exactly these; the raw `permute` and the field helpers are not hashing entry points (SPEC.md,
//! "Canonical inputs only", and `tests/field.rs`), and the public `hash_fixed` of round 2 was
//! removed (`tests/domain_table.rs`).
#![allow(clippy::needless_range_loop, clippy::manual_is_multiple_of, clippy::manual_repeat_n, clippy::assertions_on_constants, clippy::doc_lazy_continuation)] // test code

use p01_poseidon2::field::P;
use p01_poseidon2::hash::{hash_elements, iv, Digest, Domain, HashError, DOMAIN_TAG, MODE_FIXED, MODE_SPONGE};

/// The two smallest non-canonical values and the largest u64.
const BAD: [u64; 3] = [P, P + 1, u64::MAX];

#[test]
fn digest_rejects_p_p_plus_1_and_max_in_every_limb_through_both_decoders() {
    let good = [1u64, P - 1, 0, 0x0123_4567_89ab_cdef];
    assert!(Digest::from_limbs(good).is_some());
    for pos in 0..4 {
        for &bad in &BAD {
            let mut l = good;
            l[pos] = bad;
            assert_eq!(Digest::from_limbs(l), None, "from_limbs limb {pos} = {bad:#x}");
            let mut b = Digest::from_limbs(good).unwrap().to_bytes();
            b[8 * pos..8 * pos + 8].copy_from_slice(&bad.to_le_bytes());
            assert_eq!(Digest::from_bytes(&b), None, "from_bytes limb {pos} = {bad:#x}");
        }
        // p - 1 is the largest accepted value in every position
        let mut l = [0u64; 4];
        l[pos] = P - 1;
        assert_eq!(Digest::from_limbs(l).map(|x| x.limbs()), Some(l), "limb {pos} = p - 1");
    }
}

#[test]
fn sponge_rejects_non_canonical_at_any_index_and_reports_that_index() {
    for len in [1usize, 5, 8, 9, 17] {
        let base: Vec<u64> = (0..len as u64).map(|i| i * 0x1_0000_0001 + 7).collect();
        assert!(hash_elements(Domain::GENERIC, &base).is_ok(), "len {len}");
        let mut idxs = vec![0, len / 2, len - 1];
        idxs.dedup();
        for &i in &idxs {
            for &bad in &BAD {
                let mut m = base.clone();
                m[i] = bad;
                assert_eq!(
                    hash_elements(Domain::GENERIC, &m),
                    Err(HashError::NonCanonical { index: i }),
                    "len {len} index {i} value {bad:#x}"
                );
            }
        }
        // two bad values: the lower index is reported
        if len >= 3 {
            let mut m = base.clone();
            m[len - 1] = P;
            m[len / 2] = u64::MAX;
            assert_eq!(hash_elements(Domain::GENERIC, &m), Err(HashError::NonCanonical { index: len / 2 }));
        }
    }
}

#[test]
fn iv_refuses_a_length_ge_p_and_unknown_modes() {
    assert_eq!(iv(Domain::NULLIFIER, 8, MODE_FIXED), Some([DOMAIN_TAG, 1, 8, 0]));
    assert_eq!(iv(Domain::GENERIC, P - 1, MODE_SPONGE), Some([DOMAIN_TAG, 4, P - 1, 1]));
    for &bad in &BAD {
        assert_eq!(iv(Domain::NULLIFIER, bad, MODE_FIXED), None, "len {bad:#x}");
    }
    // the verifier's probe b1: 8 + p used to alias the nullifier IV
    assert_eq!(iv(Domain::NULLIFIER, 8 + P, MODE_FIXED), None);
    for mode in [2u64, P, u64::MAX] {
        assert_eq!(iv(Domain::GENERIC, 5, mode), None, "mode {mode:#x}");
    }
}
