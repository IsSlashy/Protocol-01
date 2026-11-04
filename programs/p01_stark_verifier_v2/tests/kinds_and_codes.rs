//! Account kinds and the codes of a wrong buffer kind, against the real .so
//! in litesvm:
//!
//! - every receipt carries its kind's discriminator (per-flow "P1V2RCP\0",
//!   leased "P1V2LRC\0"), and the two differ: a receipt of one kind never
//!   reads as the other even before its address is checked;
//! - a lease call on the wrong kind of buffer is refused with WRONG_BUFFER:
//!   release_lease on a pool buffer (only an operator buffer is released by its
//!   lessee), expire_lease on an operator buffer (its operator releases it).
//!   Each refusal leaves the buffer, its lease record and its receipts as they were.
//!
//! From D:/Protocol-01-circuits commit 70da8ef2; the shape is the rig's, V61
//! since lane ext4. D12 (lane ext4-2): the aggregate receipts' discriminators.

mod common;

use common::*;
use p01_compact_v2::envelope::{RCPT_DISCRIMINATOR, RECEIPT_DISCRIMINATOR};
use p01_compact_v2::lease::LEASED_RECEIPT_DISCRIMINATOR;
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ix_init_operator_buffer(operator: &Address, buffer: &Address) -> solana_instruction::Instruction {
    let mut ix = ix_init_pool_buffer(operator, buffer);
    ix.data = disc("init_operator_buffer").to_vec();
    ix
}

fn ix_release_lease(operator: &Address, buffer: &Address, receipts: &[Address]) -> solana_instruction::Instruction {
    let mut accounts = vec![
        solana_instruction::AccountMeta::new(*operator, true),
        solana_instruction::AccountMeta::new(*buffer, false),
        solana_instruction::AccountMeta::new(lease_record(buffer), false),
    ];
    accounts.extend(receipts_meta(receipts));
    solana_instruction::Instruction { program_id: verifier_id(), accounts, data: disc("release_lease").to_vec() }
}

fn snapshot(rig: &Rig, addrs: &[Address]) -> Vec<(u64, Option<Vec<u8>>)> {
    addrs.iter().map(|a| (rig.balance(a), rig.data(a))).collect()
}

fn discriminator(rig: &Rig, receipt: &Address) -> [u8; 8] {
    let d = rig.data(receipt).expect("receipt account");
    d[RCPT_DISCRIMINATOR..RCPT_DISCRIMINATOR + 8].try_into().unwrap()
}

#[test]
fn every_receipt_carries_its_kinds_discriminator() {
    assert_eq!(&RECEIPT_DISCRIMINATOR, b"P1V2RCP\0");
    assert_eq!(&LEASED_RECEIPT_DISCRIMINATOR, b"P1V2LRC\0");
    let mut rig = Rig::new();
    let owner = Keypair::new();
    rig.fund(&owner, 10_000_000_000);
    let (pf, _) = rig.create_per_flow(&owner);
    for r in per_flow_receipts(&pf.pubkey()) {
        assert_eq!(discriminator(&rig, &r), RECEIPT_DISCRIMINATOR, "per-flow receipt {r}");
    }
    let pool = rig.create_pool_buffer(&owner);
    let (n, _) = rig.lease(&owner, &pool);
    for r in leased_receipts(&pool, n) {
        assert_eq!(discriminator(&rig, &r), LEASED_RECEIPT_DISCRIMINATOR, "leased receipt {r}");
    }
}

/// D12: every aggregate receipt carries its kind's discriminator (per-flow
/// "P1V2AGG\0", leased "P1V2LAG\0"), both differ from the receipts', and its
/// size (105 bytes) is neither receipt size.
#[test]
fn every_aggregate_carries_its_kinds_discriminator() {
    let fl = flow("payment");
    let mut rig = Rig::new();
    let sub = submitter();
    let (pf, _) = rig.create_per_flow(&sub);
    let pf = pf.pubkey();
    rig.write_all(&sub, &pf, false, &fl.payload);
    let rs = per_flow_receipts(&pf);
    rig.verify_all(&pf, &rs, false, &fl);
    let a = rig.aggregate(&pf, &rs, None);
    let owner = Keypair::new();
    rig.fund(&owner, 10_000_000_000);
    let pool = rig.create_pool_buffer(&owner);
    let (n, _) = rig.lease(&sub, &pool);
    rig.write_all(&sub, &pool, true, &fl.payload);
    let lrs = leased_receipts(&pool, n);
    rig.verify_all(&pool, &lrs, true, &fl);
    let la = rig.aggregate(&pool, &lrs, Some((n, &lease_record(&pool))));
    for (acc, want) in [(a, b"P1V2AGG\0"), (la, b"P1V2LAG\0")] {
        let d = rig.data(&acc).expect("aggregate");
        assert_eq!(d.len(), AGGREGATE_BYTES);
        assert_eq!(&d[..8], want);
        assert_ne!(&d[..8], &RECEIPT_DISCRIMINATOR);
        assert_ne!(&d[..8], &LEASED_RECEIPT_DISCRIMINATOR);
    }
    assert!(AGGREGATE_BYTES != receipt_len(0) && AGGREGATE_BYTES != receipt_len(NUM_FRAGMENTS));
}

#[test]
fn a_lease_call_on_the_wrong_kind_of_buffer_is_refused_with_wrong_buffer() {
    let mut rig = Rig::new();
    let owner = Keypair::new();
    rig.fund(&owner, 10_000_000_000);
    let lessee = Keypair::new();
    rig.fund(&lessee, 10_000_000_000);

    // A pool buffer under a live lease: its lessee cannot release it as an operator would.
    let pool = rig.create_pool_buffer(&owner);
    let (n, _) = rig.lease(&lessee, &pool);
    let own = leased_receipts(&pool, n);
    let mut watched = vec![pool, lease_record(&pool)];
    watched.extend(own.iter().copied());
    let before = snapshot(&rig, &watched);
    let lessee_before = rig.balance(&lessee.pubkey());
    rig.refused(&[ix_release_lease(&lessee.pubkey(), &pool, &own)], &[&lessee], code::WRONG_BUFFER, "release_lease on a pool buffer");
    assert_eq!(snapshot(&rig, &watched), before, "release_lease on a pool buffer: unchanged");
    assert_eq!(rig.balance(&lessee.pubkey()), lessee_before, "release_lease on a pool buffer: nothing to the lessee");
    assert_eq!(rig.lease_state(&pool), 1);

    // An operator buffer whose lease is past its end: expire_lease is not for it.
    let op = Keypair::new();
    rig.fund(&op, 10_000_000_000);
    let bk = Keypair::new();
    let buf = bk.pubkey();
    let rent = rig.svm.minimum_balance_for_rent_exemption(BUFFER_BYTES);
    rig.must(
        &[ix_create_account(&op.pubkey(), &buf, rent, BUFFER_BYTES as u64, &verifier_id()), ix_init_operator_buffer(&op.pubkey(), &buf)],
        &[&op, &bk],
        "create operator buffer",
    );
    let (m, _) = rig.lease(&op, &buf);
    let op_receipts = leased_receipts(&buf, m);
    let s = rig.slot();
    rig.warp(s + 151);
    let pot = Keypair::new().pubkey();
    let mut watched = vec![buf, lease_record(&buf)];
    watched.extend(op_receipts.iter().copied());
    let before = snapshot(&rig, &watched);
    rig.refused(
        &[ix_via_pool(0, expire_accounts(&buf, &pot, &op_receipts), &disc("expire_lease"))],
        &[],
        code::WRONG_BUFFER,
        "expire_lease on an operator buffer",
    );
    assert_eq!(snapshot(&rig, &watched), before, "expire_lease on an operator buffer: unchanged");
    assert_eq!(rig.balance(&pot), 0, "expire_lease on an operator buffer: nothing to the pot");
    // Control: its operator releases it.
    rig.must(&[ix_release_lease(&op.pubkey(), &buf, &op_receipts)], &[&op], "release by the operator");
    assert_eq!(rig.lease_state(&buf), 0);
}
