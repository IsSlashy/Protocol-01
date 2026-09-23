//! The SPEC table makes NULLIFIER (1) and MERKLE_NODE (2) fixed-mode-only domains. `iv()` refuses
//! them in sponge mode, and the sponge `hash_elements()` must refuse them too: it builds its IV
//! through the same checked table (gate WP2+WP3, 2026-09-23, item 1; verifier probe p07).
//! Round 3 built the sponge IV with the unchecked builder, so `hash_elements(NULLIFIER, [1, 2, 3])`
//! returned a sponge digest in the nullifier domain.
use p01_poseidon2::field::P;
use p01_poseidon2::hash::{hash_elements, iv, Domain, HashError, MODE_SPONGE};

#[test]
fn hash_elements_refuses_the_fixed_only_domains() {
    for d in [Domain::NULLIFIER, Domain::MERKLE_NODE] {
        for len in [0usize, 1, 3, 7, 8, 9, 16, 17] {
            let m: Vec<u64> = (0..len as u64).collect();
            assert!(iv(d, len as u64, MODE_SPONGE).is_none(), "iv({d:?}, {len}, SPONGE)");
            let r = hash_elements(d, &m);
            assert!(r.is_err(), "sponge digest in the fixed-only domain {d:?}, len {len}: {r:?}");
            assert_eq!(r, Err(HashError::FixedOnlyDomain), "{d:?}, len {len}");
        }
        // the domain refusal does not depend on the input being canonical, and comes first
        assert!(hash_elements(d, &[P]).is_err());
        assert_eq!(hash_elements(d, &[P]), Err(HashError::FixedOnlyDomain));
    }
}

#[test]
fn hash_elements_still_accepts_every_sponge_domain() {
    let m = [1u64, 2, 3];
    for d in [Domain::POOL_TAG, Domain::GENERIC, Domain::sponge(256).unwrap(), Domain::sponge(P - 1).unwrap()] {
        assert!(iv(d, 3, MODE_SPONGE).is_some());
        assert!(hash_elements(d, &m).is_ok(), "{d:?}");
        assert!(hash_elements(d, &[]).is_ok(), "{d:?}");
    }
}
