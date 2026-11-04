//! [WP10 2026-10-04] The treasury fee on v2 deposits (founder points 30 and 34):
//! deposit_fee_bps written at init_era (100 at launch), the fee taken at deposit to
//! TREASURY_AUTHORITY, the note minted for door - fee and spent with a real proof,
//! the hard bound, the no-loss floor and the propose-then-apply delay.

use super::*;

fn treasury() -> Address {
    Address::from_str(TREASURY).unwrap()
}

fn propose_fee_ix(pl: &Pool, pp: [u64; 32], share: u64, bps: u64) -> Instruction {
    let mut a = vec![];
    for v in pp {
        a.extend_from_slice(&v.to_le_bytes());
    }
    a.extend_from_slice(&share.to_le_bytes());
    a.extend_from_slice(&bps.to_le_bytes());
    vp_ix("vp_config_propose", &pl.payer.pubkey(), vec![AccountMeta::new(pl.config(), false)], &a)
}

#[test]
fn value_pool_deposit_fee() {
    // bound: 501 bps refused at init
    let mut pl = Pool::new();
    let params = vp::launch_params();
    assert_eq!(pl.init_era_fee(params, vp::DEPOSIT_FEE_BPS_MAX + 1).err().unwrap().code(), Some(code::CONFIG), "init at 501 bps");
    // no-loss floor: V_min 4,330,000 puts F + V_min + 5,469 at 4,985,469 below the 0.005 door;
    // 100 bps mints 4,950,000 (refused), 29 bps mints 4,985,500 (accepted)
    let mut tight = params;
    tight[vp::P_VMIN] = 4_330_000;
    let (d, n) = vp::doors_for(tight[vp::P_F], tight[vp::P_VMIN]);
    tight[vp::P_NDOORS] = n as u64;
    tight[vp::P_DOORS..vp::P_DOORS + 10].copy_from_slice(&d);
    assert_eq!(tight[vp::P_DOORS], 5_000_000);
    assert_eq!(pl.init_era_fee(tight, 100).err().unwrap().code(), Some(code::CONFIG), "a door minting below the floor");
    let mut pl2 = Pool::new();
    pl2.init_era_fee(tight, 29).expect("29 bps keeps every door above the floor");

    // launch: 100 bps at init, no wait
    let s = pl.init_era_fee(params, 100).expect("init at 100 bps");
    measure(&format!("vp_init_era with deposit_fee_bps 100 cu={}", s.cu));
    assert_eq!(rd(&pl.data(&pl.config()), vp::C_DFEE), 100);
    pl.open_tree(0).unwrap();
    pl.open_tree(1).unwrap();
    let alice = Keypair::new();
    pl.svm.airdrop(&alice.pubkey(), 50_000_000_000).unwrap();
    pl.svm.airdrop(&treasury(), 1_000_000_000).unwrap();
    let (sk, _) = vjs::key("wp10-fee-alice");

    // the treasury account is required and pinned
    let mut ix = pl.deposit_ix(&alice.pubkey(), DOOR_1SOL, [1, 2, 3, 4]);
    ix.accounts.pop();
    pl.refused(&[ix], &[&alice], code::ACCOUNT, "deposit without the treasury");
    let mut ix = pl.deposit_ix(&alice.pubkey(), DOOR_1SOL, [1, 2, 3, 4]);
    let n = ix.accounts.len();
    ix.accounts[n - 1] = AccountMeta::new(alice.pubkey(), false);
    pl.refused(&[ix], &[&alice], code::ACCOUNT, "deposit naming another account as the treasury");

    // a 1 SOL deposit: 10,000,000 to the treasury, 990,000,000 into the vault, total_in and the leaf
    let fee = 10_000_000u64;
    let minted = DOOR_1SOL - fee;
    let seq = pl.qtail();
    let mut note = deposit_note("wp10-fee-1sol", &sk, minted, seq);
    let (t0, v0, a0, p0, tin0) = (pl.bal(&treasury()), pl.bal(&pl.vault()), pl.bal(&alice.pubkey()), pl.bal(&pl.pot()), pl.tin());
    let (sd, _, g) = pl.deposit(&alice, DOOR_1SOL, x_of(&note, &sk)).unwrap();
    measure(&format!("vp_deposit with the 1% treasury fee cu={} size={} accounts={}", sd.cu, sd.size, sd.accounts));
    assert_eq!(pl.bal(&treasury()) - t0, fee, "treasury fee");
    assert_eq!(pl.bal(&pl.vault()) - v0, minted, "vault gets door - fee");
    assert_eq!(pl.tin() - tin0, minted as u128, "total_in counts door - fee");
    assert_eq!(pl.bal(&pl.pot()) - p0, vp::KAPPA, "pot gets kappa");
    assert_eq!(a0 - pl.bal(&alice.pubkey()), DOOR_1SOL + vp::KAPPA, "the depositor pays the door and kappa (the payer signs)");
    note.idx = (pl.leaves[g as usize].len() - 1) as u32;
    // the smallest door: 50,000 to the treasury
    let t1 = pl.bal(&treasury());
    let small = deposit_note("wp10-fee-small", &sk, 5_000_000 - 50_000, pl.qtail());
    pl.deposit(&alice, 5_000_000, x_of(&small, &sk)).unwrap();
    assert_eq!(pl.bal(&treasury()) - t1, 50_000, "0.005 SOL door fee");
    assert_eq!(pl.monitor(), (0, 0), "monitor after fee deposits");

    // the minted note spends with a real proof at its minted value (a leaf at the door value would not match the root)
    pl.flush_all();
    pl.warp(pl.slot + 760);
    let (_, row) = pl.checkpoint();
    pl.warp(pl.row(row).2 + 5);
    let f_ = params[vp::P_F];
    let (o1, _) = owned_output("wp10-fee-a", &sk, minted / 2);
    let (o2, _) = owned_output("wp10-fee-b", &sk, minted - minted / 2 - f_);
    let w = Witness { sk, inputs: [note, vjs::dummy_input("wp10-fee-d")], outputs: [o1, o2], delta: 0 };
    let fl = pl.prove("wp10-fee-spend", w, row, 0, Address::default());
    pl.land(&fl, "the fee-minted note spent in v2");
    pl.flush_all();
    assert_eq!(pl.monitor(), (0, 0), "monitor after the spend");

    // propose above the bound: refused; propose 50 bps: applies only after the delay
    pl.set_time(T2026);
    let ix = propose_fee_ix(&pl, params, 0, vp::DEPOSIT_FEE_BPS_MAX + 1);
    pl.refused(&[ix], &[], code::CONFIG, "propose 501 bps");
    let ix = propose_fee_ix(&pl, params, 0, 50);
    pl.must(&[ix], &[], "propose 50 bps");
    let apply = vp_ix("vp_config_apply", &pl.payer.pubkey(), vec![AccountMeta::new(pl.config(), false)], &[]);
    pl.refused(&[apply.clone()], &[], code::CONFIG_DELAY, "apply before the delay");
    let t2 = pl.bal(&treasury());
    pl.deposit(&alice, DOOR_1SOL, [9, 9, 9, 9]).unwrap();
    assert_eq!(pl.bal(&treasury()) - t2, fee, "still 100 bps before apply");
    pl.after_delay(params[vp::P_DELAY]);
    pl.must(&[apply], &[], "apply after the delay");
    assert_eq!(rd(&pl.data(&pl.config()), vp::C_DFEE), 50);
    let t3 = pl.bal(&treasury());
    pl.deposit(&alice, DOOR_1SOL, [9, 9, 9, 8]).unwrap();
    assert_eq!(pl.bal(&treasury()) - t3, 5_000_000, "50 bps after apply");
    assert_eq!(pl.monitor(), (0, 0), "monitor at the end");
}
