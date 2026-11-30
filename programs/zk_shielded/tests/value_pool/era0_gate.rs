//! S1/N1 (2026-11-30): era 0 opens only under the program's upgrade authority (value_pool/ix.rs init_era,
//! chk_upgrade_authority); a later era stays behind the previous era's authority, whoever holds the upgrade
//! authority. packages/pool-core/test/litesvm/era0Gate.test.ts covers the same gate through the client builder,
//! with the ProgramData account edited case by case.

use super::*;

/// vp_init_era of `era`, signed by `signer`, the eighth remaining account `last` (None: left out).
fn era_ix(pl: &Pool, signer: &Address, era: u64, q: &Address, c: &Address, last: Option<Address>) -> Instruction {
    let mut args = era.to_le_bytes().to_vec();
    for v in vp::launch_params() {
        args.extend_from_slice(&v.to_le_bytes());
    }
    args.extend_from_slice(&vp::pause_commit(&pl.pause_chain[0], &pl.brake_chain[0]));
    args.extend_from_slice(&ROWS.to_le_bytes());
    args.extend_from_slice(&0u64.to_le_bytes());
    let e = |seed: &[u8]| pda(&[seed, &era.to_le_bytes()]);
    let mut rem = vec![
        AccountMeta::new(cfg_pda(era), false),
        AccountMeta::new(e(b"p01v2-vault"), false),
        AccountMeta::new(e(b"p01v2-pot"), false),
        AccountMeta::new(e(b"p01v2-acc"), false),
        AccountMeta::new(*q, false),
        AccountMeta::new(*c, false),
        AccountMeta::new_readonly(system_id(), false),
    ];
    if let Some(a) = last {
        rem.push(AccountMeta::new(a, false));
    }
    vp_ix("vp_init_era", signer, rem, &args)
}

/// A zero queue and checkpoint table owned by the pool.
fn tables(pl: &mut Pool) -> (Address, Address) {
    let (q, c) = (Keypair::new(), Keypair::new());
    let p = pl.payer.pubkey();
    let ixs = vec![
        ix_create(&p, &q.pubkey(), pl.rent(vp::Q_SIZE), vp::Q_SIZE as u64, &pool_id()),
        ix_create(&p, &c.pubkey(), pl.rent(vp::ck_size(ROWS as usize)), vp::ck_size(ROWS as usize) as u64, &pool_id()),
    ];
    pl.must(&ixs, &[&q, &c], "create queue and checkpoint table");
    (q.pubkey(), c.pubkey())
}

#[test]
fn value_pool_era0_opens_only_under_the_upgrade_authority() {
    // Pool::new names the payer as the upgrade authority
    let mut pl = Pool::new();
    let stranger = depositor(&mut pl);
    let (q, c) = tables(&mut pl);
    let me = pl.payer.pubkey();
    let pd = programdata_id();

    // a stranger naming the ProgramData account
    let ix = era_ix(&pl, &stranger.pubkey(), 0, &q, &c, Some(pd));
    pl.refused(&[ix], &[&stranger], code::AUTHORITY, "era 0 by a stranger");
    // the upgrade authority with no ProgramData account, or another account in its place
    let ix = era_ix(&pl, &me, 0, &q, &c, None);
    pl.refused(&[ix], &[], code::ACCOUNT, "era 0 with no ProgramData account");
    let ix = era_ix(&pl, &me, 0, &q, &c, Some(system_id()));
    pl.refused(&[ix], &[], code::ACCOUNT, "era 0 naming the system program");
    // an immutable program: no one
    set_upgrade_authority(&mut pl.svm, None);
    let ix = era_ix(&pl, &me, 0, &q, &c, Some(pd));
    pl.refused(&[ix], &[], code::AUTHORITY, "era 0 of an immutable program");
    assert!(pl.data(&cfg_pda(0)).is_empty(), "no era 0 config yet");

    // the upgrade authority opens era 0 and becomes its config authority
    set_upgrade_authority(&mut pl.svm, Some(&me));
    let ix = era_ix(&pl, &me, 0, &q, &c, Some(pd));
    let s = pl.must(&[ix], &[], "era 0 by the upgrade authority");
    measure(&format!("vp_init_era(0) with the upgrade authority check cu={}", s.cu));
    assert_eq!(&pl.data(&cfg_pda(0))[vp::C_AUTH..vp::C_AUTH + 32], me.as_ref());

    // era 1: holding the upgrade authority is not enough, era 0's authority still is
    set_upgrade_authority(&mut pl.svm, Some(&stranger.pubkey()));
    let (q1, c1) = tables(&mut pl);
    let ix = era_ix(&pl, &stranger.pubkey(), 1, &q1, &c1, Some(cfg_pda(0)));
    pl.refused(&[ix], &[&stranger], code::AUTHORITY, "era 1 by the upgrade authority");
    let ix = era_ix(&pl, &stranger.pubkey(), 1, &q1, &c1, Some(pd));
    pl.refused(&[ix], &[&stranger], code::ACCOUNT, "era 1 naming the ProgramData account");
    assert_eq!(rd(&pl.data(&cfg_pda(0)), vp::C_CLOSED), 0, "era 0 stays open");
    let ix = era_ix(&pl, &me, 1, &q1, &c1, Some(cfg_pda(0)));
    pl.must(&[ix], &[], "era 1 by era 0's authority");
    assert_eq!(rd(&pl.data(&cfg_pda(0)), vp::C_CLOSED), 1, "era 0 closed by era 1");
}
