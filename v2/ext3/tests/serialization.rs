//! Canonical serialization: 3 limbs, u64 little-endian, each < p. Every other
//! encoding is refused (audit F28: a non-canonical 32-byte value accepted by
//! the pool blocked it permanently).

mod common;
use common::*;
use p01_ext3::{DecodeError, Ext3, Felt, EXT3_BYTES, FELT_BYTES, MODULUS};
use proptest::prelude::*;

proptest! {
    #![proptest_config(ProptestConfig { cases: 4096, ..ProptestConfig::default() })]

    #[test]
    fn ext_round_trip(a in ext()) {
        let b = a.to_bytes();
        prop_assert_eq!(b.len(), EXT3_BYTES);
        prop_assert_eq!(Ext3::from_bytes(&b), Ok(a));
        prop_assert_eq!(Ext3::from_slice(&b), Ok(a));
    }

    #[test]
    fn felt_round_trip(a in felt()) {
        let b = a.to_le_bytes();
        prop_assert_eq!(b.len(), FELT_BYTES);
        prop_assert_eq!(Felt::from_le_bytes(&b), Ok(a));
    }

    #[test]
    fn non_canonical_limbs_are_refused(a in ext(), pos in 0usize..3, v in MODULUS..=u64::MAX) {
        let mut b = a.to_bytes();
        b[8 * pos..8 * pos + 8].copy_from_slice(&v.to_le_bytes());
        prop_assert_eq!(Ext3::from_bytes(&b), Err(DecodeError::NonCanonical { limb: pos as u8 }));
        prop_assert_eq!(Felt::from_le_bytes(&v.to_le_bytes()), Err(DecodeError::NonCanonical { limb: 0 }));
        prop_assert!(Felt::from_canonical(v).is_none());
    }

    #[test]
    fn encoding_is_injective(a in ext(), b in ext()) {
        prop_assert_eq!(a == b, a.to_bytes() == b.to_bytes());
    }
}

#[test]
fn non_canonical_edges_are_refused() {
    for v in [MODULUS, MODULUS + 1, MODULUS + 0xFFFF_FFFE, u64::MAX] {
        for pos in 0..3 {
            let mut b = [0u8; 24];
            b[8 * pos..8 * pos + 8].copy_from_slice(&v.to_le_bytes());
            assert_eq!(Ext3::from_bytes(&b), Err(DecodeError::NonCanonical { limb: pos as u8 }), "v={v} pos={pos}");
        }
        // The same value mod p IS accepted when written canonically.
        let mut b = [0u8; 24];
        b[..8].copy_from_slice(&(v - MODULUS).to_le_bytes());
        assert!(Ext3::from_bytes(&b).is_ok());
    }
    // p - 1 is the largest canonical limb.
    let mut b = [0u8; 24];
    for pos in 0..3 {
        b[8 * pos..8 * pos + 8].copy_from_slice(&(MODULUS - 1).to_le_bytes());
    }
    assert!(Ext3::from_bytes(&b).is_ok());
}

#[test]
fn wrong_length_is_refused() {
    for len in [0usize, 1, 23, 25, 48] {
        let v = vec![0u8; len];
        assert_eq!(Ext3::from_slice(&v), Err(DecodeError::WrongLength { expected: 24, got: len }));
    }
}

#[test]
fn from_canonical_u64s_refuses_out_of_range() {
    assert!(Ext3::from_canonical_u64s([0, 0, MODULUS]).is_none());
    assert!(Ext3::from_canonical_u64s([MODULUS - 1, 0, 0]).is_some());
    assert_eq!(Felt::from_u64_reduced(MODULUS).as_u64(), 0);
    assert_eq!(Felt::from_u64_reduced(u64::MAX).as_u64(), u64::MAX - MODULUS);
}
