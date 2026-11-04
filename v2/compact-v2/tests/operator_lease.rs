//! WP10c (founder point 45, 2026-10-05): the operator buffer, a protocol-owned
//! buffer that only its authority (our relayer key) may lease, reused flow
//! after flow. Its bond and the receipts' rent come back to the operator on a
//! clean finish (the pool transaction, unchanged) AND on a clean abort
//! (`release_operator`, live or past its expiry), so no failure strands the
//! operator's SOL; nobody else can lease it, and `expire_lease` (bond to the
//! fee pot) is refused on it. A reused buffer never lets the previous flow's
//! chunks or receipts pass: every lease empties the bitmap and takes a fresh
//! nonce.

use p01_compact_v2::envelope::*;
use p01_compact_v2::lease::*;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::Shape;
use p01_transcript_v2::Sha2Backend as H;

type S = ProfileV61;
const PROGRAM: [u8; 32] = [0x71; 32];
const OPERATOR: [u8; 32] = [0x0B; 32];
const OTHER: [u8; 32] = [0x07; 32];
const BUFFER: [u8; 32] = [0xB0; 32];
const T0: u64 = 1_000;

fn fresh() -> (BufferHeader, Lease) {
    (BufferHeader::operator(OPERATOR), Lease::new(BUFFER))
}

#[test]
fn the_operator_flag_round_trips_and_is_protocol_owned() {
    let h = BufferHeader::operator(OPERATOR);
    assert!(h.is_protocol_owned() && h.is_operator());
    assert_eq!(h.flags, FLAG_INITIALISED | FLAG_PROTOCOL_OWNED | FLAG_OPERATOR);
    assert_eq!(FLAG_OPERATOR, 0x04);
    assert_eq!(BufferHeader::from_bytes(&h.to_bytes()), Ok(h));
    assert!(!BufferHeader::protocol_owned(OPERATOR).is_operator());
    // the operator bit alone (without protocol-owned) is not a valid header
    let mut b = h.to_bytes();
    b[BUF_FLAGS] = FLAG_INITIALISED | FLAG_OPERATOR;
    assert_eq!(BufferHeader::from_bytes(&b), Err(LeaseError::Layout));
}

#[test]
fn only_the_operator_leases_an_operator_buffer() {
    let (mut h, mut l) = fresh();
    let before = (h, l);
    assert_eq!(l.lease(&mut h, &OTHER, T0, LEASE_BOND_LAMPORTS, 10), Err(LeaseError::NotAuthority));
    assert_eq!((h, l), before, "a refused lease changes nothing");
    assert_eq!(l.lease(&mut h, &OPERATOR, T0, LEASE_BOND_LAMPORTS, 10), Ok(1));
}

#[test]
fn an_operator_lease_may_span_the_proof_window_but_no_more() {
    let (mut h, mut l) = fresh();
    assert_eq!(
        l.lease(&mut h, &OPERATOR, T0, LEASE_BOND_LAMPORTS, OPERATOR_LEASE_MAX_SLOTS + 1),
        Err(LeaseError::Duration { slots: OPERATOR_LEASE_MAX_SLOTS + 1 })
    );
    assert_eq!(OPERATOR_LEASE_MAX_SLOTS, 2_250, "the launch proof window W = 3E");
    assert_eq!(l.lease(&mut h, &OPERATOR, T0, LEASE_BOND_LAMPORTS, OPERATOR_LEASE_MAX_SLOTS), Ok(1));
    assert_eq!(l.expiry_slot, T0 + OPERATOR_LEASE_MAX_SLOTS);
    // a public pool buffer keeps its 150-slot maximum
    let mut hp = BufferHeader::protocol_owned(OPERATOR);
    let mut lp = Lease::new(BUFFER);
    assert_eq!(
        lp.lease(&mut hp, &OPERATOR, T0, LEASE_BOND_LAMPORTS, LEASE_MAX_SLOTS + 1),
        Err(LeaseError::Duration { slots: LEASE_MAX_SLOTS + 1 })
    );
}

#[test]
fn a_clean_abort_returns_the_bond_to_the_operator_live_or_expired() {
    for at in [T0 + 5, T0 + 10_000] {
        let (mut h, mut l) = fresh();
        l.lease(&mut h, &OPERATOR, T0, LEASE_BOND_LAMPORTS, 100).unwrap();
        assert_eq!(l.release_operator(&h, &OTHER), Err(LeaseError::NotLessee), "only the operator aborts");
        let s = l.release_operator(&h, &OPERATOR).expect("clean abort");
        assert_eq!(s, Settlement { bond: LEASE_BOND_LAMPORTS, to: Payee::Lessee(OPERATOR), receipts_of_nonce: 1 }, "at {at}");
        assert!(!l.leased && l.bond == 0 && l.lessee == [0u8; 32]);
        assert_eq!(l.release_operator(&h, &OPERATOR), Err(LeaseError::NotLeased), "twice is refused");
    }
}

#[test]
fn a_public_buffer_has_no_clean_abort_and_an_operator_buffer_never_expires_to_the_pot() {
    let mut hp = BufferHeader::protocol_owned(OPERATOR);
    let mut lp = Lease::new(BUFFER);
    lp.lease(&mut hp, &OPERATOR, T0, LEASE_BOND_LAMPORTS, 10).unwrap();
    assert_eq!(lp.release_operator(&hp, &OPERATOR), Err(LeaseError::WrongBuffer));
    let (mut h, mut l) = fresh();
    l.lease(&mut h, &OPERATOR, T0, LEASE_BOND_LAMPORTS, 10).unwrap();
    assert_eq!(l.expire_checked(&h, T0 + 11), Err(LeaseError::WrongBuffer));
    assert!(l.leased, "the refused expiry leaves the lease");
    assert_eq!(lp.expire_checked(&hp, T0 + 11).map(|s| s.to), Ok(Payee::FeePot));
}

#[test]
fn a_reused_operator_buffer_never_lets_the_previous_flow_pass() {
    let (mut h, mut l) = fresh();
    l.lease(&mut h, &OPERATOR, T0, LEASE_BOND_LAMPORTS, 100).unwrap();
    for c in 0..S::NUM_CHUNKS {
        write_chunk::<S>(&mut h, Some(&l), &BUFFER, &OPERATOR, T0 + 1, c).unwrap();
    }
    assert_eq!(h.chunk_bitmap, S::CHUNKS_FULL);
    let old: Vec<_> = (0..S::NUM_FRAGMENTS)
        .map(|f| fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &h, Some(&l), T0 + 1, f).unwrap())
        .collect();
    // flow 1 aborts cleanly; flow 2 leases the same buffer
    l.release_operator(&h, &OPERATOR).unwrap();
    assert_eq!(l.lease(&mut h, &OPERATOR, T0 + 2, LEASE_BOND_LAMPORTS, 100), Ok(2));
    assert_eq!(h.chunk_bitmap, 0, "the old chunks count for nothing");
    for c in 0..S::NUM_CHUNKS - 1 {
        write_chunk::<S>(&mut h, Some(&l), &BUFFER, &OPERATOR, T0 + 3, c).unwrap();
    }
    assert_ne!(h.chunk_bitmap, S::CHUNKS_FULL, "one chunk not rewritten: the pool transaction is refused (Chunks)");
    for f in 0..S::NUM_FRAGMENTS {
        let k = fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &h, Some(&l), T0 + 3, f).unwrap();
        assert_ne!(k, old[f], "fragment {f}: a receipt of flow 1 cannot stand for flow 2");
    }
}

#[test]
fn the_operator_writes_its_buffer_without_the_lease_record_and_no_one_else_does() {
    // a chunk transaction of 3,840 bytes has no room for the lease record (v1 limit 4,096 bytes): the operator
    // buffer's writer is its authority, read from the header alone; the lease nonce and the emptied bitmap still
    // decide what the pool transaction accepts
    let (mut h, mut l) = fresh();
    l.lease(&mut h, &OPERATOR, T0, LEASE_BOND_LAMPORTS, 100).unwrap();
    assert_eq!(write_chunk::<S>(&mut h, None, &BUFFER, &OPERATOR, T0 + 1, 0), Ok(()));
    assert_eq!(write_chunk::<S>(&mut h, None, &BUFFER, &OTHER, T0 + 1, 1), Err(LeaseError::NotAuthority));
    assert_eq!(h.chunk_bitmap, 1);
    // a public pool buffer still needs its live lease record
    let mut hp = BufferHeader::protocol_owned(OPERATOR);
    assert_eq!(write_chunk::<S>(&mut hp, None, &BUFFER, &OPERATOR, T0 + 1, 0), Err(LeaseError::NotLeased));
}
