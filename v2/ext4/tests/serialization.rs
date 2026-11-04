//! Canonical serialization: 4 limbs, u64 little-endian, each < p. Every other
//! encoding is refused (audit F28: a non-canonical 32-byte value accepted by
//! the pool blocked it permanently).

mod common;
use common::*;
use p01_ext4::{DecodeError, Ext4, Felt, EXT4_BYTES, FELT_BYTES, MODULUS};
use proptest::prelude::*;

proptest! {
    #![proptest_config(ProptestConfig { cases: 4096, ..ProptestConfig::default() })]

    #[test]
    fn ext_round_trip(a in ext()) {
        let b = a.to_bytes();
        prop_assert_eq!(b.len(), EXT4_BYTES);
        prop_assert_eq!(Ext4::from_bytes(&b), Ok(a));
        prop_assert_eq!(Ext4::from_slice(&b), Ok(a));
        // limb k sits at bytes 8k..8k+8, little-endian
        let c = a.to_u64s();
        for k in 0..4 {
            prop_assert_eq!(&b[8 * k..8 * k + 8], &c[k].to_le_bytes()[..]);
        }
    }

    #[test]
    fn felt_round_trip(a in felt()) {
        let b = a.to_le_bytes();
        prop_assert_eq!(b.len(), FELT_BYTES);
        prop_assert_eq!(Felt::from_le_bytes(&b), Ok(a));
    }

    #[test]
    fn non_canonical_limbs_are_refused(a in ext(), pos in 0usize..4, v in MODULUS..=u64::MAX) {
        let mut b = a.to_bytes();
        b[8 * pos..8 * pos + 8].copy_from_slice(&v.to_le_bytes());
        prop_assert_eq!(Ext4::from_bytes(&b), Err(DecodeError::NonCanonical { limb: pos as u8 }));
        prop_assert_eq!(Ext4::from_slice(&b), Err(DecodeError::NonCanonical { limb: pos as u8 }));
    }

    #[test]
    fn encoding_is_injective(a in ext(), b in ext()) {
        prop_assert_eq!(a == b, a.to_bytes() == b.to_bytes());
    }
}

#[test]
fn non_canonical_edges_are_refused() {
    for v in [MODULUS, MODULUS + 1, MODULUS + 0xFFFF_FFFE, u64::MAX] {
        for pos in 0..4 {
            let mut b = [0u8; 32];
            b[8 * pos..8 * pos + 8].copy_from_slice(&v.to_le_bytes());
            assert_eq!(Ext4::from_bytes(&b), Err(DecodeError::NonCanonical { limb: pos as u8 }), "v={v} pos={pos}");
        }
        // The same value mod p IS accepted when written canonically.
        let mut b = [0u8; 32];
        b[..8].copy_from_slice(&(v - MODULUS).to_le_bytes());
        assert!(Ext4::from_bytes(&b).is_ok());
    }
    // p - 1 is the largest canonical limb.
    let mut b = [0u8; 32];
    for pos in 0..4 {
        b[8 * pos..8 * pos + 8].copy_from_slice(&(MODULUS - 1).to_le_bytes());
    }
    assert_eq!(Ext4::from_bytes(&b).map(|e| e.to_u64s()), Ok([MODULUS - 1; 4]));
    // The first bad limb is the one reported.
    let mut b = [0u8; 32];
    b[8..16].copy_from_slice(&MODULUS.to_le_bytes());
    b[24..32].copy_from_slice(&u64::MAX.to_le_bytes());
    assert_eq!(Ext4::from_bytes(&b), Err(DecodeError::NonCanonical { limb: 1 }));
}

#[test]
fn wrong_length_is_refused() {
    for len in [0usize, 1, 24, 31, 33, 64] {
        let v = vec![0u8; len];
        assert_eq!(Ext4::from_slice(&v), Err(DecodeError::WrongLength { expected: 32, got: len }));
    }
}

#[test]
fn from_canonical_u64s_refuses_out_of_range() {
    for pos in 0..4 {
        let mut c = [0u64; 4];
        c[pos] = MODULUS;
        assert!(Ext4::from_canonical_u64s(c).is_none(), "limb {pos}");
        c[pos] = MODULUS - 1;
        assert_eq!(Ext4::from_canonical_u64s(c).map(|e| e.to_u64s()), Some(c));
    }
}
