//! close_operator_buffer against the real .so in litesvm (WP10c): only the
//! operator closes its own operator buffer, only while its lease is free, and
//! only an operator buffer; the honest close gives the rent of the buffer and
//! of its lease record back to the operator. Every refusal leaves every
//! account as it was. (From D:/Protocol-01-circuits commit 70da8ef2; the
//! shape is the rig's, V61 since lane ext4.)

mod common;

use common::*;
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ix_init_operator_buffer(operator: &Address, buffer: &Address) -> solana_instruction::Instruction {
    let mut ix = ix_init_pool_buffer(operator, buffer);
    ix.data = disc("init_operator_buffer").to_vec();
    ix
}

/// Same accounts as release_lease, no receipts.
fn ix_close_operator_buffer(signer: &Address, buffer: &Address, record: &Address) -> solana_instruction::Instruction {
    let accounts = vec![
        solana_instruction::AccountMeta::new(*signer, true),
        solana_instruction::AccountMeta::new(*buffer, false),
        solana_instruction::AccountMeta::new(*record, false),
    ];
    solana_instruction::Instruction { program_id: verifier_id(), accounts, data: disc("close_operator_buffer").to_vec() }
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

fn operator_buffer(rig: &mut Rig, op: &Keypair) -> Address {
    let bk = Keypair::new();
    let buf = bk.pubkey();
    let rent = rig.svm.minimum_balance_for_rent_exemption(BUFFER_BYTES);
    rig.must(
        &[ix_create_account(&op.pubkey(), &buf, rent, BUFFER_BYTES as u64, &verifier_id()), ix_init_operator_buffer(&op.pubkey(), &buf)],
        &[op, &bk],
        "create operator buffer",
    );
    buf
}

#[test]
fn only_the_operator_closes_its_free_operator_buffer_and_gets_all_rent_back() {
    let mut rig = Rig::new();
    let op = Keypair::new();
    rig.fund(&op, 10_000_000_000);
    let buf = operator_buffer(&mut rig, &op);
    let rec = lease_record(&buf);
    let other = Keypair::new();
    rig.fund(&other, 10_000_000_000);
    let other_buf = operator_buffer(&mut rig, &other);
    let pool = rig.create_pool_buffer(&op);
    let (per_flow, _) = rig.create_per_flow(&op);
    let watched = [buf, rec, other_buf, lease_record(&other_buf), pool, lease_record(&pool), per_flow.pubkey()];
    let before = snapshot(&rig, &watched);
    let (op_before, other_before) = (rig.balance(&op.pubkey()), rig.balance(&other.pubkey()));

    let unchanged = |rig: &Rig, what: &str| {
        assert_eq!(snapshot(rig, &watched), before, "{what}: every account unchanged");
        assert_eq!(rig.balance(&op.pubkey()), op_before, "{what}: nothing to the operator");
        assert_eq!(rig.balance(&other.pubkey()), other_before, "{what}: nothing to the other signer");
    };

    // Not the operator: another operator signs for this buffer.
    rig.refused(&[ix_close_operator_buffer(&other.pubkey(), &buf, &rec)], &[&other], code::NOT_AUTHORITY, "another operator");
    unchanged(&rig, "another operator");
    // Not an operator buffer: a pool buffer and a per-flow buffer, by their authority.
    rig.refused(&[ix_close_operator_buffer(&op.pubkey(), &pool, &lease_record(&pool))], &[&op], code::WRONG_BUFFER, "a pool buffer");
    unchanged(&rig, "a pool buffer");
    rig.refused(&[ix_close_operator_buffer(&op.pubkey(), &per_flow.pubkey(), &rec)], &[&op], code::WRONG_BUFFER, "a per-flow buffer");
    unchanged(&rig, "a per-flow buffer");
    // Another buffer's lease record next to this buffer.
    rig.refused(
        &[ix_close_operator_buffer(&op.pubkey(), &buf, &lease_record(&other_buf))],
        &[&op],
        code::BAD_ACCOUNT,
        "another buffer's lease record",
    );
    unchanged(&rig, "another buffer's lease record");

    // Leased: refused until the lease is released.
    let (n, _) = rig.lease(&op, &buf);
    let receipts = leased_receipts(&buf, n);
    let leased = snapshot(&rig, &[buf, rec]);
    let op_leased = rig.balance(&op.pubkey());
    rig.refused(&[ix_close_operator_buffer(&op.pubkey(), &buf, &rec)], &[&op], code::NOT_FREE, "a leased operator buffer");
    assert_eq!(snapshot(&rig, &[buf, rec]), leased, "a leased operator buffer: unchanged");
    assert_eq!(rig.balance(&op.pubkey()), op_leased, "a leased operator buffer: nothing to the operator");
    rig.must(&[ix_release_lease(&op.pubkey(), &buf, &receipts)], &[&op], "release");
    assert_eq!(rig.lease_state(&buf), 0);

    // Control: the operator closes it; both accounts go, all their rent to the operator.
    let (buf_rent, rec_rent, op_free) = (rig.balance(&buf), rig.balance(&rec), rig.balance(&op.pubkey()));
    rig.must(&[ix_close_operator_buffer(&op.pubkey(), &buf, &rec)], &[&op], "close own operator buffer");
    assert_eq!(rig.owner(&buf), None, "buffer closed");
    assert_eq!(rig.owner(&rec), None, "lease record closed");
    assert_eq!(rig.balance(&op.pubkey()), op_free + buf_rent + rec_rent, "all rent back to the operator");
    // The other accounts did not move.
    let rest = &watched[2..];
    assert_eq!(snapshot(&rig, rest), before[2..].to_vec(), "other buffers unchanged");
}
