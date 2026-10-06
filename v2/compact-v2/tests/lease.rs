//! The leased protocol-owned buffers of founder decision D-V10 (SPEC.md
//! §10.1; SPEC-DELTA-V2-VALUE §6.9 and the "Leases" cases of §12.4), on the
//! reference model of `lease.rs`, for each proof shape where the chunk and
//! fragment counts matter. Each rule has a negative test, with a positive
//! control that the same flow without the defect is accepted:
//!
//! 1. lessee-only writes: another key's WriteChunk is refused, a live lease
//!    cannot be taken over, a write after the expiry slot is refused, and every
//!    lease starts from an empty chunk bitmap (the flow rewrites the payload);
//! 2. receipts per lease: the lease nonce is in the receipt seeds, and a
//!    receipt of an earlier lease neither satisfies the current lease's pool
//!    transaction nor blocks the creation of its receipts;
//! 3. a bond and a maximum duration: a lease without its bond, or longer than
//!    the maximum, is refused; a pool transaction or a receipt after the
//!    expiry slot is refused; `expire_lease` is refused before the expiry and
//!    afterwards frees the buffer and forfeits the bond to the fee pot; the
//!    pool transaction refunds the bond to the lessee;
//! 4. the per-flow buffer is accepted while every leased buffer is held, and
//!    a leased buffer cannot pass as a per-flow one.
//!
//! Round 1 of the WP4b verification (2026-09-27) found checks of `lease.rs`
//! that could be removed with every test green; each now has a test that
//! fails without it: a fragment receipt under another buffer's lease record
//! or under a freed lease, a lease record passed with a per-flow write, one
//! receipt more than the fragments, the expiry slot of a short lease, the
//! lessee and the bond of a freed record, and every refusal of the two
//! account decoders.
//!
//! Round 1 of the WP4b gate (2026-09-28) found more that could change with
//! every test green; each now has a test that fails with it: the per-flow
//! receipt key without the program id, a per-flow write past the payload, the
//! byte order of the chunk bitmap, the value of the protocol-owned flag and of
//! the lease state byte, a lease nonce that wraps at u64::MAX, and a refused
//! lease that empties the live flow's chunk bitmap.

#[macro_use]
mod each_shape;

use std::collections::BTreeSet;

use each_shape::Expect;
use p01_compact_v2::envelope::*;
use p01_compact_v2::lease::*;
use p01_compact_v2::params::{ProfileR, ProfileV36, ProfileV48};
use p01_compact_v2::Shape;
use p01_transcript_v2::Sha2Backend as H;

const PROGRAM: [u8; 32] = [0x71; 32];
const POOL_AUTHORITY: [u8; 32] = [0xAA; 32];
const BUFFER: [u8; 32] = [0xB0; 32];
const LESSEE: [u8; 32] = [0x1E; 32];
const OTHER: [u8; 32] = [0x07; 32];
const T0: u64 = 1_000;

/// A protocol-owned buffer leased by `lessee` at slot T0 for the maximum
/// duration, and its lease record.
fn leased(lessee: &[u8; 32]) -> (BufferHeader, Lease) {
    let mut header = BufferHeader::protocol_owned(POOL_AUTHORITY);
    let mut lease = Lease::new(BUFFER);
    let nonce = lease.lease(&mut header, lessee, T0, LEASE_BOND_LAMPORTS, LEASE_MAX_SLOTS).expect("a free buffer leases");
    assert_eq!(nonce, 1);
    (header, lease)
}

/// Every chunk of the payload written by `signer` at slot `now`.
fn write_all<S: Shape>(header: &mut BufferHeader, lease: Option<&Lease>, signer: &[u8; 32], now: u64) {
    for c in 0..S::NUM_CHUNKS {
        write_chunk::<S>(header, lease, &BUFFER, signer, now, c).unwrap_or_else(|e| panic!("chunk {c}: {e:?}"));
    }
}

/// The receipts every fragment writes at slot `now`, in fragment order.
fn receipts<S: Shape>(header: &BufferHeader, lease: Option<&Lease>, now: u64) -> Vec<[u8; 32]> {
    (0..S::NUM_FRAGMENTS)
        .map(|f| fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, header, lease, now, f).expect("fragment receipt"))
        .collect()
}

/// A lease record after `release` or `expire` (rule 3): free, no lessee left
/// (`LEASE_LESSEE` is zero when the buffer is free), no bond left (it is held
/// only while leased), the nonce kept; the same in its 104 bytes, which
/// decode back to it.
fn assert_freed(lease: &Lease, nonce: u64) {
    assert!(!lease.leased);
    assert_eq!((lease.lessee, lease.bond, lease.nonce), ([0u8; 32], 0, nonce), "the freed record");
    let b = lease.to_bytes(254);
    assert_eq!(b[LEASE_STATE], LEASE_STATE_FREE);
    assert_eq!(b[96], 0, "SPEC.md 10.1: byte 96 of a free record is 0");
    assert_eq!(&b[LEASE_LESSEE..LEASE_LESSEE + 32], &[0u8; 32], "no lessee in the freed record's bytes");
    assert_eq!(&b[LEASE_BOND..LEASE_BOND + 8], &[0u8; 8], "no bond in the freed record's bytes");
    assert_eq!(&b[LEASE_NONCE..LEASE_NONCE + 8], &nonce.to_le_bytes());
    assert_eq!(Lease::from_bytes(&b), Ok(*lease));
}

shape_tests!(
    rule_1_only_the_live_lessee_writes_a_leased_buffer,
    rule_1_every_lease_starts_with_an_empty_chunk_bitmap_so_every_flow_rewrites_the_payload,
    rule_2_a_receipt_of_an_earlier_lease_neither_satisfies_nor_blocks_the_next_lease,
    rule_3_a_pool_transaction_or_a_receipt_after_the_expiry_slot_is_refused,
    rule_3_a_short_lease_ends_at_its_own_expiry_slot,
    rule_3_the_pool_transaction_names_the_lessee_and_refunds_the_bond,
    rule_4_a_per_flow_buffer_is_accepted_while_every_leased_buffer_is_held,
    a_leased_buffer_cannot_pass_as_a_per_flow_buffer,
    a_fragment_index_past_the_last_fragment_has_no_receipt,
    a_chunk_index_past_the_payload_is_refused_on_both_kinds_of_buffer,
    a_refused_lease_changes_neither_the_buffer_header_nor_the_lease_record,
    a_receipt_of_another_program_is_refused_on_both_kinds_of_buffer,
);

fn rule_1_only_the_live_lessee_writes_a_leased_buffer<S: Expect>() {
    let (mut header, lease) = leased(&LESSEE);
    // Control: the lessee writes, up to the expiry slot.
    assert_eq!(write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &LESSEE, T0, 0), Ok(()));
    assert_eq!(write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &LESSEE, T0 + LEASE_MAX_SLOTS, 1), Ok(()));
    assert_eq!(header.chunk_bitmap, 0b11);
    // Another key, the pool's own authority, a write after the expiry slot,
    // a write with no lease record or with another buffer's: refused, and the
    // bitmap does not move.
    let last = S::NUM_CHUNKS - 1;
    assert_eq!(write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &OTHER, T0, last), Err(LeaseError::NotLessee));
    assert_eq!(write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &POOL_AUTHORITY, T0, last), Err(LeaseError::NotLessee));
    assert_eq!(
        write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &LESSEE, T0 + LEASE_MAX_SLOTS + 1, last),
        Err(LeaseError::Expired)
    );
    assert_eq!(write_chunk::<S>(&mut header, None, &BUFFER, &LESSEE, T0, last), Err(LeaseError::NotLeased));
    let mut elsewhere = lease;
    elsewhere.buffer = [0xB1; 32];
    assert_eq!(write_chunk::<S>(&mut header, Some(&elsewhere), &BUFFER, &LESSEE, T0, last), Err(LeaseError::WrongBuffer));
    assert_eq!(header.chunk_bitmap, 0b11, "a refused write sets no bit");
    // A chunk past the payload.
    assert_eq!(
        write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &LESSEE, T0, S::NUM_CHUNKS),
        Err(LeaseError::ChunkIndex { chunk: S::NUM_CHUNKS })
    );

    // A live lease cannot be taken over: another lease of the same buffer is
    // refused while it is live, and after its expiry slot until expire_lease
    // frees it.
    let mut lease = lease;
    for now in [T0, T0 + LEASE_MAX_SLOTS, T0 + LEASE_MAX_SLOTS + 1] {
        assert_eq!(lease.lease(&mut header, &OTHER, now, LEASE_BOND_LAMPORTS, 10), Err(LeaseError::NotFree), "slot {now}");
        assert_eq!(lease.lessee, LESSEE);
    }
    let late = T0 + LEASE_MAX_SLOTS + 1;
    assert!(lease.expire(late).is_ok());
    assert_eq!(lease.lease(&mut header, &OTHER, late, LEASE_BOND_LAMPORTS, 10), Ok(2), "free again, a fresh nonce");
    assert_eq!(write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &LESSEE, late, 0), Err(LeaseError::NotLessee));
    assert_eq!(write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &OTHER, late, 0), Ok(()));
    // A per-flow buffer cannot be leased; its writes follow the committed rule.
    let mut per_flow = BufferHeader::per_flow(OTHER);
    assert_eq!(Lease::new(BUFFER).lease(&mut per_flow, &LESSEE, T0, LEASE_BOND_LAMPORTS, 10), Err(LeaseError::WrongBuffer));
    assert_eq!(write_chunk::<S>(&mut per_flow, None, &BUFFER, &OTHER, T0, 0), Ok(()));
    assert_eq!(write_chunk::<S>(&mut per_flow, None, &BUFFER, &LESSEE, T0, 1), Err(LeaseError::NotAuthority));
    // A lease record passed with a per-flow write changes nothing (the flag
    // decides, rule 4): the committed authority rule still applies, so the
    // key that a live lease record names cannot write another creator's
    // per-flow buffer, and the creator can.
    let creator = [0x5B; 32];
    let mut theirs = BufferHeader::per_flow(creator);
    assert!(lease.is_live(late) && lease.lessee == OTHER && lease.buffer == BUFFER);
    assert_eq!(write_chunk::<S>(&mut theirs, Some(&lease), &BUFFER, &OTHER, late, 0), Err(LeaseError::NotAuthority));
    assert_eq!(write_chunk::<S>(&mut theirs, Some(&lease), &BUFFER, &LESSEE, late, 0), Err(LeaseError::NotAuthority));
    assert_eq!(theirs.chunk_bitmap, 0, "a refused write sets no bit");
    assert_eq!(write_chunk::<S>(&mut theirs, Some(&lease), &BUFFER, &creator, late, 0), Ok(()));
    assert_eq!(theirs.chunk_bitmap, 1);
}

fn rule_1_every_lease_starts_with_an_empty_chunk_bitmap_so_every_flow_rewrites_the_payload<S: Expect>() {
    let (mut header, mut lease) = leased(&LESSEE);
    write_all::<S>(&mut header, Some(&lease), &LESSEE, T0);
    assert_eq!(header.chunk_bitmap, S::CHUNKS_FULL);
    assert_eq!(S::CHUNKS_FULL.count_ones() as usize, S::SPEC_NUM_CHUNKS);
    let r = receipts::<S>(&header, Some(&lease), T0);
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &LESSEE, T0, &r), Ok(Consumed::Leased { nonce: 1 }));
    lease.release().expect("the pool transaction releases the lease");
    // The next lease starts from an empty bitmap: the previous flow's chunks
    // do not count.
    assert_eq!(lease.lease(&mut header, &OTHER, T0 + 5, LEASE_BOND_LAMPORTS, 20), Ok(2));
    assert_eq!(header.chunk_bitmap, 0);
    // Every chunk but the last one rewritten: the pool transaction refuses.
    for c in 0..S::NUM_CHUNKS - 1 {
        write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &OTHER, T0 + 6, c).unwrap();
    }
    let r2 = receipts::<S>(&header, Some(&lease), T0 + 6);
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &OTHER, T0 + 6, &r2), Err(LeaseError::Chunks));
    // Control: with the last chunk written, it accepts.
    write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &OTHER, T0 + 7, S::NUM_CHUNKS - 1).unwrap();
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &OTHER, T0 + 7, &r2), Ok(Consumed::Leased { nonce: 2 }));
}

#[test]
fn rule_2_the_lease_nonce_is_in_the_receipt_seeds() {
    // The committed per-flow seeds: [RECEIPT_SEED, buffer, [f]].
    let pf_seeds = per_flow_receipt_seeds(&BUFFER, 3);
    let (pf, n) = pf_seeds.parts();
    assert_eq!(n, 3);
    assert_eq!((pf[0], pf[1], pf[2]), (RECEIPT_SEED, &BUFFER[..], &[3u8][..]));
    // A leased receipt: [LEASED_RECEIPT_SEED, buffer, u64le(nonce), [f]].
    let ls_seeds = leased_receipt_seeds(&BUFFER, 7, 3);
    let (ls, n) = ls_seeds.parts();
    assert_eq!(n, 4);
    assert_eq!((ls[0], ls[1], ls[2], ls[3]), (LEASED_RECEIPT_SEED, &BUFFER[..], &7u64.to_le_bytes()[..], &[3u8][..]));
    assert_ne!(LEASED_RECEIPT_SEED, RECEIPT_SEED);
    // Distinct (nonce, fragment) pairs, and the per-flow receipts, give
    // distinct keys.
    let mut keys = BTreeSet::new();
    for nonce in 1..=4u64 {
        for f in 0..9u8 {
            assert!(keys.insert(seed_key::<H>(&PROGRAM, &leased_receipt_seeds(&BUFFER, nonce, f))), "nonce {nonce}, fragment {f}");
        }
    }
    for f in 0..9u8 {
        assert!(keys.insert(seed_key::<H>(&PROGRAM, &per_flow_receipt_seeds(&BUFFER, f))), "per-flow fragment {f}");
    }
    // Another buffer or another program: other keys.
    assert_ne!(
        seed_key::<H>(&PROGRAM, &leased_receipt_seeds(&BUFFER, 1, 0)),
        seed_key::<H>(&PROGRAM, &leased_receipt_seeds(&[0xB1; 32], 1, 0))
    );
    assert_ne!(
        seed_key::<H>(&PROGRAM, &leased_receipt_seeds(&BUFFER, 1, 0)),
        seed_key::<H>(&[0x72; 32], &leased_receipt_seeds(&BUFFER, 1, 0))
    );
    // The same for the committed per-flow receipts, at every fragment index:
    // another buffer or another program, another key.
    for f in 0..9u8 {
        let key = seed_key::<H>(&PROGRAM, &per_flow_receipt_seeds(&BUFFER, f));
        assert_ne!(key, seed_key::<H>(&PROGRAM, &per_flow_receipt_seeds(&[0xB1; 32], f)), "per-flow fragment {f}, another buffer");
        assert_ne!(key, seed_key::<H>(&[0x72; 32], &per_flow_receipt_seeds(&BUFFER, f)), "per-flow fragment {f}, another program");
    }
}

fn rule_2_a_receipt_of_an_earlier_lease_neither_satisfies_nor_blocks_the_next_lease<S: Expect>() {
    // The accounts that exist: an account can be created once (the model of
    // an address that is already taken).
    let mut accounts: BTreeSet<[u8; 32]> = BTreeSet::new();
    // Lease 1: the chunks and every fragment receipt land, then the flow is
    // abandoned (no pool transaction).
    let (mut header, mut lease) = leased(&LESSEE);
    write_all::<S>(&mut header, Some(&lease), &LESSEE, T0);
    let stale = receipts::<S>(&header, Some(&lease), T0);
    for k in &stale {
        assert!(accounts.insert(*k), "lease 1 creates its receipts");
    }
    // expire_lease after the expiry slot; the stale receipts are left in place
    // here, to show that they are harmless even if nobody closes them.
    let late = T0 + LEASE_MAX_SLOTS + 1;
    let forfeit = lease.expire(late).expect("expired");
    assert_eq!(forfeit.receipts_of_nonce, 1);
    // Lease 2 by another relayer.
    assert_eq!(lease.lease(&mut header, &OTHER, late, LEASE_BOND_LAMPORTS, 30), Ok(2));
    write_all::<S>(&mut header, Some(&lease), &OTHER, late);
    let fresh = receipts::<S>(&header, Some(&lease), late);
    // Not blocked: every receipt of lease 2 is a new account.
    for (f, k) in fresh.iter().enumerate() {
        assert!(!stale.contains(k), "fragment {f}: lease 2's receipt is not lease 1's");
        assert!(accounts.insert(*k), "fragment {f}: lease 2's receipt can be created");
    }
    // Not satisfied: the pool transaction of lease 2 refuses lease 1's
    // receipts, all of them or one of them.
    assert_eq!(
        authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &OTHER, late, &stale),
        Err(LeaseError::Receipt { fragment: 0 })
    );
    let last = S::NUM_FRAGMENTS - 1;
    let mut mixed = fresh.clone();
    mixed[last] = stale[last];
    assert_eq!(
        authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &OTHER, late, &mixed),
        Err(LeaseError::Receipt { fragment: last })
    );
    // A receipt missing.
    assert!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &OTHER, late, &fresh[..last]).is_err());
    // One receipt too many: the key the fragment index after the last one
    // would have, so that every receipt of the list sits at its own seeds.
    let mut extra = fresh.clone();
    extra.push(seed_key::<H>(&PROGRAM, &leased_receipt_seeds(&BUFFER, 2, S::NUM_FRAGMENTS as u8)));
    assert_eq!(
        authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &OTHER, late, &extra),
        Err(LeaseError::Receipt { fragment: S::NUM_FRAGMENTS })
    );
    // Control: lease 2's own receipts are accepted.
    assert_eq!(
        authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &OTHER, late, &fresh),
        Ok(Consumed::Leased { nonce: 2 })
    );
}

#[test]
fn rule_3_a_lease_without_its_bond_or_longer_than_the_maximum_is_refused() {
    for paid in [0, LEASE_BOND_LAMPORTS - 1, LEASE_BOND_LAMPORTS + 1] {
        let mut header = BufferHeader::protocol_owned(POOL_AUTHORITY);
        let mut lease = Lease::new(BUFFER);
        assert_eq!(lease.lease(&mut header, &LESSEE, T0, paid, 10), Err(LeaseError::Bond { paid }), "bond {paid}");
        assert!(!lease.leased && lease.nonce == 0, "a refused lease leaves the record as it was");
    }
    for slots in [0, LEASE_MAX_SLOTS + 1, u64::MAX] {
        let mut header = BufferHeader::protocol_owned(POOL_AUTHORITY);
        let mut lease = Lease::new(BUFFER);
        assert_eq!(lease.lease(&mut header, &LESSEE, T0, LEASE_BOND_LAMPORTS, slots), Err(LeaseError::Duration { slots }));
        assert!(!lease.leased);
    }
    // Control: the exact bond and the maximum duration lease, and the record
    // holds the lessee, the bond and the expiry slot.
    let mut header = BufferHeader::protocol_owned(POOL_AUTHORITY);
    let mut lease = Lease::new(BUFFER);
    assert_eq!(lease.lease(&mut header, &LESSEE, T0, LEASE_BOND_LAMPORTS, LEASE_MAX_SLOTS), Ok(1));
    assert_eq!((lease.lessee, lease.bond, lease.expiry_slot), (LESSEE, LEASE_BOND_LAMPORTS, T0 + LEASE_MAX_SLOTS));
    assert_eq!((LEASE_BOND_LAMPORTS, LEASE_MAX_SLOTS), (10_000_000, 150), "SPEC-DELTA-V2-VALUE 6.9 [E]");
}

fn rule_3_a_pool_transaction_or_a_receipt_after_the_expiry_slot_is_refused<S: Expect>() {
    let (mut header, lease) = leased(&LESSEE);
    write_all::<S>(&mut header, Some(&lease), &LESSEE, T0);
    let r = receipts::<S>(&header, Some(&lease), T0);
    let expiry = T0 + LEASE_MAX_SLOTS;
    // At the expiry slot: accepted.
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &LESSEE, expiry, &r), Ok(Consumed::Leased { nonce: 1 }));
    // One slot later: refused, and so is a fragment receipt.
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &LESSEE, expiry + 1, &r), Err(LeaseError::Expired));
    assert_eq!(fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), expiry + 1, 0), Err(LeaseError::Expired));
    assert!(fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), expiry, 0).is_ok());
    // expire_lease: refused up to and at the expiry slot, accepted after; the
    // buffer is free, the bond goes to the fee pot with the stale receipts'
    // rent, and a second expire has nothing to expire.
    let mut lease = lease;
    for now in [T0, expiry] {
        assert_eq!(lease.expire(now), Err(LeaseError::NotExpired), "slot {now}");
        assert!(lease.leased);
    }
    assert_eq!(
        lease.expire(expiry + 1),
        Ok(Settlement { bond: LEASE_BOND_LAMPORTS, to: Payee::FeePot, receipts_of_nonce: 1 })
    );
    assert!(!lease.leased && !lease.is_live(expiry + 1));
    assert_freed(&lease, 1);
    assert_eq!(lease.expire(expiry + 2), Err(LeaseError::NotLeased));
    // A freed lease no longer authorizes anything, not even at a slot its
    // expiry slot would still allow: a pool transaction, a write, a receipt.
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &LESSEE, expiry, &r), Err(LeaseError::NotLeased));
    assert_eq!(write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &LESSEE, expiry, 0), Err(LeaseError::NotLeased));
    assert_eq!(fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), expiry, 0), Err(LeaseError::NotLeased));
}

fn rule_3_a_short_lease_ends_at_its_own_expiry_slot<S: Expect>() {
    // A lease of 10 slots at T0 ends at T0 + 10, long before the maximum.
    let slots = 10;
    let mut header = BufferHeader::protocol_owned(POOL_AUTHORITY);
    let mut lease = Lease::new(BUFFER);
    assert_eq!(lease.lease(&mut header, &LESSEE, T0, LEASE_BOND_LAMPORTS, slots), Ok(1));
    let expiry = T0 + slots;
    assert_eq!(lease.expiry_slot, expiry);
    assert_eq!(&lease.to_bytes(254)[LEASE_EXPIRY..LEASE_EXPIRY + 8], &expiry.to_le_bytes());
    // Live up to and at its expiry slot: every chunk, every receipt and the
    // pool transaction are accepted there.
    assert!(lease.is_live(T0) && lease.is_live(expiry));
    write_all::<S>(&mut header, Some(&lease), &LESSEE, expiry);
    let r = receipts::<S>(&header, Some(&lease), expiry);
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &LESSEE, expiry, &r), Ok(Consumed::Leased { nonce: 1 }));
    // One slot later: refused, although the maximum duration is far off.
    let after = expiry + 1;
    assert!(after < T0 + LEASE_MAX_SLOTS);
    assert!(!lease.is_live(after));
    assert_eq!(write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &LESSEE, after, 0), Err(LeaseError::Expired));
    assert_eq!(fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), after, 0), Err(LeaseError::Expired));
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &LESSEE, after, &r), Err(LeaseError::Expired));
    // expire_lease: refused at the expiry slot, accepted one slot after.
    assert_eq!(lease.expire(expiry), Err(LeaseError::NotExpired));
    assert_eq!(lease.expire(after), Ok(Settlement { bond: LEASE_BOND_LAMPORTS, to: Payee::FeePot, receipts_of_nonce: 1 }));
    assert_freed(&lease, 1);
}

fn rule_3_the_pool_transaction_names_the_lessee_and_refunds_the_bond<S: Expect>() {
    let (mut header, mut lease) = leased(&LESSEE);
    write_all::<S>(&mut header, Some(&lease), &LESSEE, T0);
    let r = receipts::<S>(&header, Some(&lease), T0);
    // Signed by another key: refused.
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &OTHER, T0, &r), Err(LeaseError::NotLessee));
    // Without the lease record, or with another buffer's: refused.
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, None, &LESSEE, T0, &r), Err(LeaseError::NotLeased));
    let mut elsewhere = lease;
    elsewhere.buffer = [0xB1; 32];
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&elsewhere), &LESSEE, T0, &r), Err(LeaseError::WrongBuffer));
    // Nor does another buffer's lease record give this buffer's fragment
    // receipts: at the same nonce they would be this lease's live receipts.
    assert_eq!(elsewhere.nonce, lease.nonce);
    assert_eq!(fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, Some(&elsewhere), T0, 0), Err(LeaseError::WrongBuffer));
    // Control: the lessee's pool transaction is accepted, and its release
    // refunds the bond and the receipts' rent to the lessee.
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &LESSEE, T0, &r), Ok(Consumed::Leased { nonce: 1 }));
    assert_eq!(
        lease.release(),
        Ok(Settlement { bond: LEASE_BOND_LAMPORTS, to: Payee::Lessee(LESSEE), receipts_of_nonce: 1 })
    );
    assert!(!lease.leased);
    assert_freed(&lease, 1);
    assert_eq!(lease.release(), Err(LeaseError::NotLeased));
    assert_eq!(lease.nonce, 1, "the nonce stays, so the next lease takes a fresh one");
    // A released lease gives no more fragment receipts, at a slot where the
    // lease would still have been live.
    assert_eq!(fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), T0, 0), Err(LeaseError::NotLeased));
}

fn rule_4_a_per_flow_buffer_is_accepted_while_every_leased_buffer_is_held<S: Expect>() {
    // Every one of 32 leased buffers is held by a live lease.
    let pool: Vec<(BufferHeader, Lease)> = (0..32u8)
        .map(|i| {
            let mut h = BufferHeader::protocol_owned(POOL_AUTHORITY);
            let mut l = Lease::new([0xC0 ^ i; 32]);
            l.lease(&mut h, &[i; 32], T0, LEASE_BOND_LAMPORTS, LEASE_MAX_SLOTS).expect("lease");
            (h, l)
        })
        .collect();
    assert!(pool.iter().all(|(_, l)| l.is_live(T0)));
    let mut spare = pool[0];
    assert_eq!(spare.1.lease(&mut spare.0, &OTHER, T0, LEASE_BOND_LAMPORTS, 10), Err(LeaseError::NotFree), "no leased buffer is free");
    // A per-flow buffer (the committed envelope): its creator writes it, the
    // fragments write the committed receipts, and the pool transaction
    // accepts it, with its rent back to its authority.
    let creator = [0x5B; 32];
    let mut header = BufferHeader::per_flow(creator);
    write_all::<S>(&mut header, None, &creator, T0);
    let r = receipts::<S>(&header, None, T0);
    for (f, k) in r.iter().enumerate() {
        assert_eq!(*k, seed_key::<H>(&PROGRAM, &per_flow_receipt_seeds(&BUFFER, f as u8)), "fragment {f}");
    }
    let submitter = [0x5C; 32];
    for now in [T0, T0 + 10 * LEASE_MAX_SLOTS] {
        assert_eq!(
            authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, None, &submitter, now, &r),
            Ok(Consumed::PerFlow { rent_to: creator })
        );
    }
    // Its receipts are still the committed ones: a leased receipt is refused.
    let mut wrong = r.clone();
    wrong[0] = seed_key::<H>(&PROGRAM, &leased_receipt_seeds(&BUFFER, 1, 0));
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, None, &submitter, T0, &wrong), Err(LeaseError::Receipt { fragment: 0 }));
    // One receipt too many, at the per-flow seeds of the fragment index
    // after the last one: refused.
    let mut extra = r.clone();
    extra.push(seed_key::<H>(&PROGRAM, &per_flow_receipt_seeds(&BUFFER, S::NUM_FRAGMENTS as u8)));
    assert_eq!(
        authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, None, &submitter, T0, &extra),
        Err(LeaseError::Receipt { fragment: S::NUM_FRAGMENTS })
    );
    // Every receipt is held at its own index: a leased receipt of this
    // buffer, a per-flow receipt of another buffer, or this buffer's receipt
    // of another fragment, at index f with every other receipt right, is
    // refused at f, the middle and the last index among them.
    for f in 0..S::NUM_FRAGMENTS {
        let others = [
            seed_key::<H>(&PROGRAM, &leased_receipt_seeds(&BUFFER, 1, f as u8)),
            seed_key::<H>(&PROGRAM, &per_flow_receipt_seeds(&[0xB1; 32], f as u8)),
            r[(f + 1) % S::NUM_FRAGMENTS],
        ];
        for (kind, key) in ["a leased", "another buffer's", "another fragment's"].iter().zip(others) {
            let mut wrong = r.clone();
            wrong[f] = key;
            assert_eq!(
                authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, None, &submitter, T0, &wrong),
                Err(LeaseError::Receipt { fragment: f }),
                "{kind} receipt at fragment {f}"
            );
        }
    }
    // A lease record passed with the per-flow buffer changes nothing (rule 4
    // reads none): with a lease of this very address held by another key,
    // live at T0 and expired later, the fragments still write the committed
    // receipts, and the pool transaction still takes the buffer on the
    // committed rules, whoever submits it.
    let (_, lease) = leased(&LESSEE);
    assert!(lease.buffer == BUFFER && lease.lessee != creator);
    assert!(lease.is_live(T0) && !lease.is_live(T0 + 10 * LEASE_MAX_SLOTS));
    for now in [T0, T0 + 10 * LEASE_MAX_SLOTS] {
        for (f, key) in r.iter().enumerate() {
            assert_eq!(
                fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), now, f),
                Ok(*key),
                "slot {now}, fragment {f}"
            );
        }
        for (who, signer) in [("a third key", submitter), ("the lease's lessee", LESSEE)] {
            assert_eq!(
                authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &signer, now, &r),
                Ok(Consumed::PerFlow { rent_to: creator }),
                "slot {now}, submitted by {who}"
            );
        }
    }
}

fn a_leased_buffer_cannot_pass_as_a_per_flow_buffer<S: Expect>() {
    let (mut header, lease) = leased(&LESSEE);
    write_all::<S>(&mut header, Some(&lease), &LESSEE, T0);
    // The committed per-flow receipts of this buffer, with no lease record:
    // the flag decides, so the leased rules apply and refuse.
    let per_flow: Vec<[u8; 32]> =
        (0..S::NUM_FRAGMENTS).map(|f| seed_key::<H>(&PROGRAM, &per_flow_receipt_seeds(&BUFFER, f as u8))).collect();
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, None, &POOL_AUTHORITY, T0, &per_flow), Err(LeaseError::NotLeased));
    // With the lease record, the per-flow receipts are not the lease's.
    assert_eq!(
        authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &LESSEE, T0, &per_flow),
        Err(LeaseError::Receipt { fragment: 0 })
    );
    // A fragment of a leased buffer writes the lease's receipt, never the per-flow one.
    assert_ne!(fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), T0, 0), Ok(per_flow[0]));
    assert_eq!(fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, None, T0, 0), Err(LeaseError::NotLeased));
}

fn a_fragment_index_past_the_last_fragment_has_no_receipt<S: Expect>() {
    // A per-flow buffer and a leased buffer: the last fragment has its
    // receipt; index NUM_FRAGMENTS and index 256 (fragment 0 again in the
    // one-byte seed) have none.
    let per_flow = BufferHeader::per_flow([0x5B; 32]);
    let (leased_header, lease) = leased(&LESSEE);
    let last = S::NUM_FRAGMENTS - 1;
    for (kind, header, record) in [("per-flow", per_flow, None), ("leased", leased_header, Some(&lease))] {
        assert!(
            fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, record, T0, last).is_ok(),
            "{kind} buffer, the last fragment"
        );
        for f in [S::NUM_FRAGMENTS, 256] {
            assert_eq!(
                fragment_receipt_key::<S, H>(&PROGRAM, &BUFFER, &header, record, T0, f),
                Err(LeaseError::Receipt { fragment: f }),
                "{kind} buffer, fragment {f}"
            );
        }
    }
}

fn a_chunk_index_past_the_payload_is_refused_on_both_kinds_of_buffer<S: Expect>() {
    // Chunk c of the payload lands at c x 3,840 for c < NUM_CHUNKS (SPEC.md
    // §10); the WriteChunk index is a u8. Every index from NUM_CHUNKS on is
    // refused, on a per-flow buffer written by its authority as on a leased
    // buffer written by the live lessee, and the refused write leaves the
    // header as it was: no bit past the payload is ever set.
    let creator = [0x5B; 32];
    let (leased_header, lease) = leased(&LESSEE);
    for (kind, start, record, signer) in
        [("per-flow", BufferHeader::per_flow(creator), None, creator), ("leased", leased_header, Some(&lease), LESSEE)]
    {
        let mut header = start;
        // Control: the last chunk of the payload is taken.
        assert_eq!(write_chunk::<S>(&mut header, record, &BUFFER, &signer, T0, S::NUM_CHUNKS - 1), Ok(()), "{kind} buffer, the last chunk");
        assert_eq!(header.chunk_bitmap, 1u64 << (S::SPEC_NUM_CHUNKS - 1), "{kind} buffer, the last chunk's bit");
        let before = header;
        for chunk in [S::NUM_CHUNKS, S::NUM_CHUNKS + 1, 63, 64, usize::from(u8::MAX)] {
            assert_eq!(
                write_chunk::<S>(&mut header, record, &BUFFER, &signer, T0, chunk),
                Err(LeaseError::ChunkIndex { chunk }),
                "{kind} buffer, chunk {chunk}"
            );
            assert_eq!(header, before, "{kind} buffer, chunk {chunk}: the header is unchanged");
        }
        assert_eq!(header.chunk_bitmap & !S::CHUNKS_FULL, 0, "{kind} buffer: no bit past the payload");
    }
}

/// The buffer header and the lease record, as their account bytes, are what
/// they were.
fn assert_unchanged(header: &BufferHeader, lease: &Lease, header_before: &BufferHeader, lease_before: &Lease, what: &str) {
    assert_eq!(header.to_bytes(), header_before.to_bytes(), "{what}: the buffer header's bytes");
    assert_eq!(lease.to_bytes(254), lease_before.to_bytes(254), "{what}: the lease record's bytes");
}

fn a_refused_lease_changes_neither_the_buffer_header_nor_the_lease_record<S: Expect>() {
    // A live flow: lease 1, every chunk but the last written by the lessee.
    let (mut header, mut lease) = leased(&LESSEE);
    for c in 0..S::NUM_CHUNKS - 1 {
        write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &LESSEE, T0, c).unwrap();
    }
    // NotFree: neither another key nor the lessee itself leases the buffer
    // again, with the right bond and duration, while the lease is live or
    // after its expiry slot until expire_lease; the live flow keeps its
    // chunks, and the record its lessee, nonce, bond and expiry slot.
    let (h0, l0) = (header, lease);
    let expiry = T0 + LEASE_MAX_SLOTS;
    for (who, key) in [("another key", OTHER), ("the lessee", LESSEE)] {
        for now in [T0, expiry, expiry + 1] {
            assert_eq!(lease.lease(&mut header, &key, now, LEASE_BOND_LAMPORTS, 10), Err(LeaseError::NotFree), "{who} at slot {now}");
            assert_unchanged(&header, &lease, &h0, &l0, &format!("NotFree, {who} at slot {now}"));
        }
    }
    assert_eq!(header.chunk_bitmap.count_ones() as usize, S::SPEC_NUM_CHUNKS - 1);
    // The flow completes and its pool transaction releases the lease: the
    // buffer is free, its bitmap still full. A lease with a wrong bond, a
    // wrong duration, or an expiry slot past u64::MAX is refused and changes
    // nothing.
    write_chunk::<S>(&mut header, Some(&lease), &BUFFER, &LESSEE, T0, S::NUM_CHUNKS - 1).unwrap();
    let r = receipts::<S>(&header, Some(&lease), T0);
    assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, Some(&lease), &LESSEE, T0, &r), Ok(Consumed::Leased { nonce: 1 }));
    lease.release().expect("the pool transaction releases the lease");
    assert_eq!(header.chunk_bitmap, S::CHUNKS_FULL);
    let (h1, l1) = (header, lease);
    let refusals = [
        (0, 10, T0 + 1, LeaseError::Bond { paid: 0 }),
        (LEASE_BOND_LAMPORTS - 1, 10, T0 + 1, LeaseError::Bond { paid: LEASE_BOND_LAMPORTS - 1 }),
        (LEASE_BOND_LAMPORTS + 1, 10, T0 + 1, LeaseError::Bond { paid: LEASE_BOND_LAMPORTS + 1 }),
        (LEASE_BOND_LAMPORTS, 0, T0 + 1, LeaseError::Duration { slots: 0 }),
        (LEASE_BOND_LAMPORTS, LEASE_MAX_SLOTS + 1, T0 + 1, LeaseError::Duration { slots: LEASE_MAX_SLOTS + 1 }),
        (LEASE_BOND_LAMPORTS, 10, u64::MAX - 5, LeaseError::Duration { slots: 10 }),
    ];
    for (paid, slots, now, refused) in refusals {
        assert_eq!(lease.lease(&mut header, &OTHER, now, paid, slots), Err(refused), "bond {paid}, {slots} slots, at slot {now}");
        assert_unchanged(&header, &lease, &h1, &l1, &format!("{refused:?}"));
    }
    // WrongBuffer: a per-flow buffer is never leased, and its header does
    // not move either.
    let mut per_flow = BufferHeader::per_flow(OTHER);
    write_chunk::<S>(&mut per_flow, None, &BUFFER, &OTHER, T0, 0).unwrap();
    let (p0, never) = (per_flow, Lease::new(BUFFER));
    let mut record = never;
    assert_eq!(record.lease(&mut per_flow, &LESSEE, T0, LEASE_BOND_LAMPORTS, 10), Err(LeaseError::WrongBuffer));
    assert_unchanged(&per_flow, &record, &p0, &never, "WrongBuffer");
    // Control: the right lease takes a fresh nonce and empties the bitmap.
    assert_eq!(lease.lease(&mut header, &OTHER, T0 + 1, LEASE_BOND_LAMPORTS, 10), Ok(2));
    assert_eq!(header.chunk_bitmap, 0);
}

fn a_receipt_of_another_program_is_refused_on_both_kinds_of_buffer<S: Expect>() {
    // A receipt key depends on the program id, for both kinds of buffer: the
    // receipts a fragment writes under another program id (another
    // deployment of the verifier) are not this program's, and this
    // program's pool transaction refuses them, all of them or the last one.
    let other_program = [0x72; 32];
    let creator = [0x5B; 32];
    let submitter = [0x5C; 32];
    let mut per_flow = BufferHeader::per_flow(creator);
    write_all::<S>(&mut per_flow, None, &creator, T0);
    let (mut leased_header, lease) = leased(&LESSEE);
    write_all::<S>(&mut leased_header, Some(&lease), &LESSEE, T0);
    for (kind, header, record, signer, accepted) in [
        ("per-flow", per_flow, None, submitter, Consumed::PerFlow { rent_to: creator }),
        ("leased", leased_header, Some(&lease), LESSEE, Consumed::Leased { nonce: 1 }),
    ] {
        let ours = receipts::<S>(&header, record, T0);
        let theirs: Vec<[u8; 32]> = (0..S::NUM_FRAGMENTS)
            .map(|f| fragment_receipt_key::<S, H>(&other_program, &BUFFER, &header, record, T0, f).expect("fragment receipt"))
            .collect();
        for (f, (a, b)) in ours.iter().zip(&theirs).enumerate() {
            assert_ne!(a, b, "{kind} buffer, fragment {f}");
        }
        assert_eq!(
            authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, record, &signer, T0, &theirs),
            Err(LeaseError::Receipt { fragment: 0 }),
            "{kind} buffer, every receipt of the other program"
        );
        let last = S::NUM_FRAGMENTS - 1;
        let mut mixed = ours.clone();
        mixed[last] = theirs[last];
        assert_eq!(
            authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, record, &signer, T0, &mixed),
            Err(LeaseError::Receipt { fragment: last }),
            "{kind} buffer, the other program's receipt at the last fragment"
        );
        // Control: this program's receipts.
        assert_eq!(authorize_pool_buffer::<S, H>(&PROGRAM, &BUFFER, &header, record, &signer, T0, &ours), Ok(accepted), "{kind} buffer");
    }
}

/// Chunks 0, 9 and the last one, then every chunk, written to a per-flow and
/// to a leased buffer of shape `S` (`chunks` chunks): the header's bytes at
/// offset 40 are `partial`, then `full`, and those literal bytes decode back
/// to the bitmap written.
fn the_bitmap_bytes<S: Shape>(chunks: usize, partial: [u8; 8], full: [u8; 8]) {
    assert_eq!(S::NUM_CHUNKS, chunks, "{}", S::LABEL);
    let creator = [0x5B; 32];
    let (leased_header, lease) = leased(&LESSEE);
    for (kind, start, record, signer) in
        [("per-flow", BufferHeader::per_flow(creator), None, creator), ("leased", leased_header, Some(&lease), LESSEE)]
    {
        let what = format!("{}, {kind} buffer", S::LABEL);
        let mut header = start;
        for c in [0, 9, chunks - 1] {
            write_chunk::<S>(&mut header, record, &BUFFER, &signer, T0, c).unwrap_or_else(|e| panic!("{what}, chunk {c}: {e:?}"));
        }
        assert_eq!(&header.to_bytes()[40..48], &partial, "{what}: chunks 0, 9 and {}", chunks - 1);
        let mut raw = start.to_bytes();
        raw[40..48].copy_from_slice(&partial);
        assert_eq!(BufferHeader::from_bytes(&raw), Ok(header), "{what}: the partial bitmap's bytes decoded");
        write_all::<S>(&mut header, record, &signer, T0);
        assert_eq!(header.chunk_bitmap, S::CHUNKS_FULL, "{what}");
        assert_eq!(&header.to_bytes()[40..48], &full, "{what}: every chunk");
        raw[40..48].copy_from_slice(&full);
        assert_eq!(BufferHeader::from_bytes(&raw), Ok(header), "{what}: the full bitmap's bytes decoded");
    }
}

#[test]
fn the_chunk_bitmap_is_stored_as_a_u64_le() {
    // SPEC.md §10 and envelope.rs: at BUF_CHUNK_BITMAP = 40, a u64 LE, bit c
    // set once chunk c has been written; the pool transaction compares it
    // with every chunk of the payload. R: 26 chunks (bits 0 to 25), V48: 46
    // (0 to 45), V36: 36 (0 to 35).
    assert_eq!(BUF_CHUNK_BITMAP, 40);
    the_bitmap_bytes::<ProfileR>(26, [0x01, 0x02, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00], [0xFF, 0xFF, 0xFF, 0x03, 0x00, 0x00, 0x00, 0x00]);
    the_bitmap_bytes::<ProfileV48>(46, [0x01, 0x02, 0x00, 0x00, 0x00, 0x20, 0x00, 0x00], [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x3F, 0x00, 0x00]);
    the_bitmap_bytes::<ProfileV36>(36, [0x01, 0x02, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00], [0xFF, 0xFF, 0xFF, 0xFF, 0x0F, 0x00, 0x00, 0x00]);
}

#[test]
fn a_record_at_the_last_nonce_is_never_leased_again() {
    // Every lease takes a fresh nonce, the previous one plus one (SPEC.md
    // §10.1, rule 2). A record whose nonce is u64::MAX has none left: the
    // model refuses the lease (LeaseError::Layout) and changes nothing, so
    // no lease ever takes nonce 0 again, nor then the receipt seeds of the
    // leases after it.
    let free_at = |nonce: u64| -> Lease {
        let mut b = Lease::new(BUFFER).to_bytes(254);
        b[LEASE_NONCE..LEASE_NONCE + 8].copy_from_slice(&nonce.to_le_bytes());
        Lease::from_bytes(&b).expect("a free record")
    };
    // Control: one below, the lease takes the last nonce, u64::MAX.
    let mut header = BufferHeader::protocol_owned(POOL_AUTHORITY);
    header.chunk_bitmap = 0b1011;
    let mut lease = free_at(u64::MAX - 1);
    assert_eq!(lease.lease(&mut header, &LESSEE, T0, LEASE_BOND_LAMPORTS, 10), Ok(u64::MAX));
    assert_eq!((header.chunk_bitmap, lease.leased), (0, true));
    lease.release().expect("released");
    assert_freed(&lease, u64::MAX);
    // At u64::MAX, released or decoded from its bytes: refused, whoever asks,
    // the record and the header byte-identical.
    header.chunk_bitmap = 0b1011;
    for (how, record) in [("released", lease), ("decoded", free_at(u64::MAX))] {
        let (h0, l0) = (header, record);
        let mut record = record;
        for key in [LESSEE, OTHER] {
            assert_eq!(record.lease(&mut header, &key, T0 + 20, LEASE_BOND_LAMPORTS, 10), Err(LeaseError::Layout), "{how}");
            assert_unchanged(&header, &record, &h0, &l0, how);
        }
    }
}

#[test]
fn the_account_layouts_are_the_documented_bytes() {
    // The per-flow header is the committed layout, byte for byte.
    let h = BufferHeader::per_flow([0x5B; 32]);
    let b = h.to_bytes();
    assert_eq!(b.len(), BUF_PROOF);
    assert_eq!(&b[BUF_DISCRIMINATOR..8], b"P1V2BUF\0");
    assert_eq!(&b[BUF_AUTHORITY..BUF_AUTHORITY + 32], &[0x5B; 32]);
    assert_eq!(&b[BUF_CHUNK_BITMAP..BUF_CHUNK_BITMAP + 8], &[0u8; 8]);
    assert_eq!(b[BUF_FLAGS], FLAG_INITIALISED);
    assert!(b[BUF_FLAGS + 1..].iter().all(|&x| x == 0), "15 reserved bytes, zero");
    assert_eq!((BUF_AUTHORITY, BUF_CHUNK_BITMAP, BUF_FLAGS, BUF_PROOF), (8, 40, 48, 64));
    assert_eq!(BufferHeader::from_bytes(&b), Ok(h));
    // The protocol-owned header differs in its flags only.
    let p = BufferHeader::protocol_owned(POOL_AUTHORITY).to_bytes();
    assert_eq!(p[BUF_FLAGS], FLAG_INITIALISED | FLAG_PROTOCOL_OWNED);
    // The flags as SPEC.md §10.1 states them, literal bytes: bit 0 =
    // initialised, bit 1 = protocol-owned, so a per-flow buffer's flags byte
    // is 0x01 and a protocol-owned one's 0x03, and the byte decides the kind.
    // Every other bit is refused.
    assert_eq!((FLAG_INITIALISED, FLAG_PROTOCOL_OWNED), (0x01, 0x02));
    assert_eq!((b[48], p[48]), (0x01, 0x03));
    let mut raw = b;
    for (flags, protocol_owned) in [(0x01u8, false), (0x03, true)] {
        raw[48] = flags;
        assert_eq!(BufferHeader::from_bytes(&raw).map(|x| x.is_protocol_owned()), Ok(protocol_owned), "flags {flags:#04x}");
    }
    // WP10c: bit 2 is the operator flag, valid only on a protocol-owned buffer (0x07); every higher bit is refused.
    raw[48] = 0x07;
    assert_eq!(BufferHeader::from_bytes(&raw).map(|x| (x.is_protocol_owned(), x.is_operator())), Ok((true, true)));
    raw[48] = 0x05;
    assert_eq!(BufferHeader::from_bytes(&raw), Err(LeaseError::Layout), "the operator bit on a per-flow buffer");
    for bit in 3..8 {
        for kind in [0x01u8, 0x03, 0x07] {
            raw[48] = kind | (1 << bit);
            assert_eq!(BufferHeader::from_bytes(&raw), Err(LeaseError::Layout), "flags {:#04x}", raw[48]);
        }
    }
    // A wrong discriminator, an unknown flag, a non-zero reserved byte: refused.
    let mut bad = b;
    bad[0] ^= 1;
    assert_eq!(BufferHeader::from_bytes(&bad), Err(LeaseError::Layout));
    let mut bad = b;
    bad[BUF_FLAGS] |= 0x04;
    assert_eq!(BufferHeader::from_bytes(&bad), Err(LeaseError::Layout));
    let mut bad = b;
    bad[BUF_FLAGS + 3] = 1;
    assert_eq!(BufferHeader::from_bytes(&bad), Err(LeaseError::Layout));
    // Every one of the 15 reserved bytes; a flags byte without
    // FLAG_INITIALISED, with or without the protocol-owned bit; a header
    // shorter than BUF_PROOF: refused.
    for i in BUF_FLAGS + 1..BUF_PROOF {
        let mut bad = b;
        bad[i] = 0x80;
        assert_eq!(BufferHeader::from_bytes(&bad), Err(LeaseError::Layout), "reserved byte {i}");
    }
    for flags in [0, FLAG_PROTOCOL_OWNED] {
        let mut bad = b;
        bad[BUF_FLAGS] = flags;
        assert_eq!(BufferHeader::from_bytes(&bad), Err(LeaseError::Layout), "flags {flags:#04x}");
    }
    assert_eq!(BufferHeader::from_bytes(&b[..BUF_PROOF - 1]), Err(LeaseError::Layout));
    // Controls: the protocol-owned header decodes, and so does a header
    // followed by its payload (the decoder reads the head of the account).
    assert_eq!(BufferHeader::from_bytes(&p), Ok(BufferHeader::protocol_owned(POOL_AUTHORITY)));
    let mut account = b.to_vec();
    account.extend_from_slice(&[0xEE; 100]);
    assert_eq!(BufferHeader::from_bytes(&account), Ok(h));
    // The lease record round-trips through its 104 bytes.
    let (_, lease) = leased(&LESSEE);
    let lb = lease.to_bytes(254);
    assert_eq!(lb.len(), LEASE_ACCOUNT_BYTES);
    assert_eq!(&lb[..8], b"P1V2LSE\0");
    assert_eq!((lb[LEASE_STATE], lb[LEASE_BUMP]), (LEASE_STATE_LEASED, 254));
    assert_eq!(Lease::from_bytes(&lb), Ok(lease));
    // Its fields in their documented bytes: the buffer, the lessee, then the
    // nonce, the bond and the expiry slot as u64 LE.
    assert_eq!(&lb[LEASE_BUFFER..LEASE_BUFFER + 32], &BUFFER);
    assert_eq!(&lb[LEASE_LESSEE..LEASE_LESSEE + 32], &LESSEE);
    assert_eq!(&lb[LEASE_NONCE..LEASE_NONCE + 8], &1u64.to_le_bytes());
    assert_eq!(&lb[LEASE_BOND..LEASE_BOND + 8], &LEASE_BOND_LAMPORTS.to_le_bytes());
    assert_eq!(&lb[LEASE_EXPIRY..LEASE_EXPIRY + 8], &(T0 + LEASE_MAX_SLOTS).to_le_bytes());
    // The offsets and the state byte as SPEC.md §10.1 states them, literal
    // numbers: discriminator 0, buffer 8, lessee 40, nonce 72, bond 80,
    // expiry slot 88, state 96 (0 free, 1 leased), bump 97, 104 bytes. A live
    // record holds 1 at byte 96, a record never leased 0, and the byte
    // decodes to the state.
    assert_eq!(
        (LEASE_DISC, LEASE_BUFFER, LEASE_LESSEE, LEASE_NONCE, LEASE_BOND, LEASE_EXPIRY, LEASE_STATE, LEASE_BUMP, LEASE_ACCOUNT_BYTES),
        (0, 8, 40, 72, 80, 88, 96, 97, 104)
    );
    assert_eq!((LEASE_STATE_FREE, LEASE_STATE_LEASED), (0, 1));
    assert_eq!((lb[96], Lease::new(BUFFER).to_bytes(254)[96]), (1, 0));
    let mut raw = lb;
    for (state, leased) in [(0u8, false), (1, true)] {
        raw[96] = state;
        assert_eq!(Lease::from_bytes(&raw).map(|l| l.leased), Ok(leased), "state byte {state}");
    }
    let mut bad = lb;
    bad[LEASE_STATE] = 2;
    assert_eq!(Lease::from_bytes(&bad), Err(LeaseError::Layout));
    // A wrong discriminator (each of its 8 bytes), a non-zero reserved byte
    // (each of the 6), a record one byte short or one byte long: refused.
    for i in LEASE_DISC..LEASE_DISC + 8 {
        let mut bad = lb;
        bad[i] ^= 0x01;
        assert_eq!(Lease::from_bytes(&bad), Err(LeaseError::Layout), "discriminator byte {i}");
    }
    for i in LEASE_BUMP + 1..LEASE_ACCOUNT_BYTES {
        let mut bad = lb;
        bad[i] = 0x80;
        assert_eq!(Lease::from_bytes(&bad), Err(LeaseError::Layout), "reserved byte {i}");
    }
    assert_eq!(Lease::from_bytes(&lb[..LEASE_ACCOUNT_BYTES - 1]), Err(LeaseError::Layout));
    let mut long = lb.to_vec();
    long.push(0);
    assert_eq!(Lease::from_bytes(&long), Err(LeaseError::Layout));
    // The per-flow receipt keeps its committed layout (80 bytes); a leased
    // receipt has the same layout under its own discriminator.
    assert_eq!(RECEIPT_ACCOUNT_BYTES, 80);
    assert_ne!(LEASED_RECEIPT_DISCRIMINATOR, RECEIPT_DISCRIMINATOR);
    // The lease record's seed, and the leased receipt's seed and
    // discriminator, that the verifier-v2 program and the value pool
    // reproduce: literal bytes.
    assert_eq!(LEASE_SEED, b"p01v2-lease");
    assert_eq!(LEASED_RECEIPT_SEED, b"p01v2-lrcpt");
    assert_eq!(&LEASED_RECEIPT_DISCRIMINATOR, b"P1V2LRC\0");
}
