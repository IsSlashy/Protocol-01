//! [WP8 repair 2026-10-04] The guards the combined verifier's targeted mutants
//! showed untested: V01 and V02 (stage submitter), V03 (canonical public inputs),
//! V04 (asset pin), V06 (verifier key, buffer owner), V09 (g <= the row's tree),
//! V18 (deposit TVL cap), V19 (deposit at top level), V20 (compute-budget count),
//! V24 (init_era authority of the previous era) and V33 (L_out accumulated).

use super::*;

const STAGE: u32 = 9138;
const NON_CANON: u32 = 9107;
const VERIFIER: u32 = 9135;
const TVL: u32 = 9108;

fn cu_price(p: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&p.to_le_bytes());
    Instruction { program_id: cb_id(), accounts: vec![], data }
}

fn era_pda(seed: &[u8], era: u64) -> Address {
    pda(&[seed, &era.to_le_bytes()])
}

#[test]
fn value_pool_guards() {
    let mut pl = fresh_pool();
    let params = vp::launch_params();
    let f_ = params[vp::P_F];
    let alice = depositor(&mut pl);
    let (sk_a, _) = vjs::key("wp8-guard-alice");
    let cfg = pl.config();

    // V24: init_era(1) signed by a key that is not era 0's authority: refused, era 0 open
    {
        let stranger = depositor(&mut pl);
        let (q, c) = (Keypair::new(), Keypair::new());
        let p = pl.payer.pubkey();
        let ixs = vec![
            ix_create(&p, &q.pubkey(), pl.rent(vp::Q_SIZE), vp::Q_SIZE as u64, &pool_id()),
            ix_create(&p, &c.pubkey(), pl.rent(vp::ck_size(ROWS as usize)), vp::ck_size(ROWS as usize) as u64, &pool_id()),
        ];
        pl.must(&ixs, &[&q, &c], "create queue and checkpoint table");
        let mut args = 1u64.to_le_bytes().to_vec();
        for v in params {
            args.extend_from_slice(&v.to_le_bytes());
        }
        args.extend_from_slice(&pl.pause_chain[0]);
        args.extend_from_slice(&ROWS.to_le_bytes());
        args.extend_from_slice(&0u64.to_le_bytes()); // deposit fee bps (point 30)
        let rem = vec![
            AccountMeta::new(cfg_pda(1), false),
            AccountMeta::new(era_pda(b"p01v2-vault", 1), false),
            AccountMeta::new(era_pda(b"p01v2-pot", 1), false),
            AccountMeta::new(era_pda(b"p01v2-acc", 1), false),
            AccountMeta::new(q.pubkey(), false),
            AccountMeta::new(c.pubkey(), false),
            AccountMeta::new_readonly(system_id(), false),
            AccountMeta::new(cfg_pda(0), false),
        ];
        let ix = vp_ix("vp_init_era", &stranger.pubkey(), rem, &args);
        pl.refused(&[ix], &[&stranger], code::AUTHORITY, "init_era(1) by a non-authority");
        assert_eq!(rd(&pl.data(&cfg_pda(0)), vp::C_CLOSED), 0, "era 0 stays open");
    }

    // V18: a deposit above the TVL cap refused; at the cap exactly, accepted
    {
        let off = vp::C_P + 8 * vp::P_TVL;
        let cap = rd(&pl.data(&cfg), off);
        let c = pl.data(&cfg);
        let held = (rd128(&c, vp::C_TOTAL_IN) - rd128(&c, vp::C_TOTAL_OUT)) as u64;
        pl.patch(&cfg, |d| d[off..off + 8].copy_from_slice(&(held + 4_999_999).to_le_bytes()));
        let ix = pl.deposit_ix(&alice.pubkey(), 5_000_000, [1, 2, 3, 4]);
        pl.refused(&[ix], &[&alice], TVL, "deposit above the TVL cap");
        pl.patch(&cfg, |d| d[off..off + 8].copy_from_slice(&(held + 5_000_000).to_le_bytes()));
        pl.deposit(&alice, 5_000_000, [1, 2, 3, 4]).expect("deposit at the TVL cap");
        pl.patch(&cfg, |d| d[off..off + 8].copy_from_slice(&cap.to_le_bytes()));
    }

    // V19: a vp_deposit through a CPI caller program, next to a top-level deposit, and alone
    {
        let so = std::env::var("P01_CPI_CALLER_SO").expect("P01_CPI_CALLER_SO names the cpi_caller .so");
        let caller = Address::new_unique();
        pl.svm.add_program(caller, &std::fs::read(so).unwrap()).unwrap();
        let top = pl.deposit_ix(&alice.pubkey(), 5_000_000, [5, 5, 5, 5]);
        let inner = pl.deposit_ix(&alice.pubkey(), 5_000_000, [6, 6, 6, 6]);
        let mut accounts = vec![AccountMeta::new_readonly(pool_id(), false)];
        accounts.extend(inner.accounts.clone());
        let via = Instruction { program_id: caller, accounts, data: inner.data.clone() };
        pl.refused(&[top, via.clone()], &[&alice], code::ONE_DEPOSIT, "a CPI deposit next to a top-level deposit");
        pl.refused(&[via], &[&alice], code::ONE_DEPOSIT, "a CPI deposit alone");
    }

    // two 1 SOL notes of alice, flushed and checkpointed
    let mut notes = vec![];
    for i in 0..2u64 {
        let seq = pl.qtail();
        let mut n = deposit_note(&format!("wp8-guard-{i}"), &sk_a, DOOR_1SOL, seq);
        let (_, _, g) = pl.deposit(&alice, DOOR_1SOL, x_of(&n, &sk_a)).unwrap();
        n.idx = (pl.leaves[g as usize].len() - 1) as u32;
        notes.push(n);
    }
    pl.flush_all();
    pl.warp(pl.slot + 760);
    let (_, row) = pl.checkpoint();
    pl.warp(pl.row(row).2 + 10);
    let carol = Keypair::new().pubkey();
    let v_out = 500_000_000u64;
    let flows: Vec<Flow> = notes
        .iter()
        .enumerate()
        .map(|(i, n)| {
            let (out_c, _) = owned_output(&format!("guard-change-{i}"), &sk_a, DOOR_1SOL - v_out - f_);
            let w = Witness { sk: sk_a, inputs: [*n, vjs::dummy_input(&format!("gd{i}"))], outputs: [out_c, vjs::output(&format!("gz{i}"), 0, 0)], delta: 0 };
            pl.prove(&format!("guard-exit-{i}"), w, row, v_out, carol)
        })
        .collect();
    let fl = flows[0].clone();
    let buf = pl.upload(&fl, None);
    let rel = pl.relayer.insecure_clone();
    let relk = rel.pubkey();
    let mallory = depositor(&mut pl);

    // V02: mallory writes into the relayer's stage
    pl.stage(&rel, &fl.pi, row, 0, &fl.nfs);
    let mut args = 0u32.to_le_bytes().to_vec();
    args.extend_from_slice(&8u32.to_le_bytes());
    args.extend_from_slice(&[0u8; 8]);
    let rem = vec![AccountMeta::new(stage_pda(&relk), false), AccountMeta::new_readonly(system_id(), false)];
    let ix = vp_ix("vp_stage_write", &mallory.pubkey(), rem, &args);
    pl.refused(&[ix], &[&mallory], STAGE, "stage_write into another submitter's stage");
    // V01: mallory signs a vjs naming the relayer's stage
    let mut ix = pl.vjs_ix(&mallory.pubkey(), 0, &carol, &buf, &relk);
    ix.accounts[11] = AccountMeta::new(stage_pda(&relk), false);
    let e = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&mallory], &mallory).err().expect("vjs on another submitter's stage");
    assert_eq!(e.code(), Some(STAGE), "vjs on another submitter's stage");

    // V03: a public input at or above p (the value it aliases is canonical): v_out + p,
    // a + p, a PK limb + p, the era + p
    for (what, k) in [("a + p", 20usize), ("PK limb + p", 29), ("era + p", 39)] {
        let mut pi = fl.pi;
        assert!(pi[k] < u64::MAX - P_GL, "{what}: the limb has room for + p");
        pi[k] += P_GL;
        let e = pl.submit(&fl, &buf, &pi, &carol).err().expect(what);
        assert_eq!(e.code(), Some(NON_CANON), "{what}");
    }
    // V04: the asset index one above the pool's (a proof of another asset cannot spend
    // this pool's notes: the leaf binds a; the pin refuses the statement first)
    let mut pi = fl.pi;
    pi[20] += 1;
    assert_eq!(pl.submit(&fl, &buf, &pi, &carol).err().unwrap().code(), Some(code::PINNED), "asset index + 1");

    // V06: the verifier account another program; a buffer with the real bytes not owned by verifier v2
    {
        pl.stage(&rel, &fl.pi, row, 0, &fl.nfs);
        let mut ix = pl.vjs_ix(&relk, 0, &carol, &buf, &relk);
        ix.accounts[14] = AccountMeta::new_readonly(system_id(), false);
        let e = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel).err().expect("verifier key");
        assert_eq!(e.code(), Some(VERIFIER), "verifier account not verifier v2");
        let mut acc: Account = pl.svm.get_account(&buf).unwrap();
        acc.owner = system_id();
        let fake = Address::new_unique();
        pl.svm.set_account(fake, acc).unwrap();
        let ix = pl.vjs_ix(&relk, 0, &carol, &fake, &relk);
        let e = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel).err().expect("buffer owner");
        assert_eq!(e.code(), Some(VERIFIER), "buffer not owned by verifier v2");
    }

    // V20: no SetComputeUnitLimit; a SetComputeUnitPrice(0) when the price is not configured
    {
        pl.stage(&rel, &fl.pi, row, 0, &fl.nfs);
        let ix = pl.vjs_ix(&relk, 0, &carol, &buf, &relk);
        let e = pl.send_raw(&[ix.clone()], &[&rel], &rel).err().expect("no compute limit");
        assert_eq!(e.code(), Some(code::COMPUTE), "vjs without SetComputeUnitLimit");
        let e = pl.send_raw(&[ix_cu(CU_LIMIT), cu_price(0), ix], &[&rel], &rel).err().expect("price");
        assert_eq!(e.code(), Some(code::COMPUTE), "vjs with an unconfigured SetComputeUnitPrice");
    }

    // V09: a VJS naming tree 1 (marked final with this row's root and count, and current)
    // under a row whose tree is 0: refused by the row's tree bound
    {
        let t1 = tree_pda(pl.era, 1);
        let (saved_c, saved_t) = (pl.data(&cfg), pl.data(&t1));
        let (_, count, _, root) = pl.row(row);
        pl.patch(&cfg, |d| d[vp::C_CUR_TREE..vp::C_CUR_TREE + 8].copy_from_slice(&1u64.to_le_bytes()));
        pl.patch(&t1, |d| {
            d[vp::T_FINAL..vp::T_FINAL + 8].copy_from_slice(&1u64.to_le_bytes());
            d[vp::T_FROOT..vp::T_FROOT + 32].copy_from_slice(&root);
            d[vp::T_FCOUNT..vp::T_FCOUNT + 8].copy_from_slice(&count.to_le_bytes());
        });
        let mut pi = fl.pi;
        pi[38] = 1;
        let e = pl.submit(&fl, &buf, &pi, &carol).err().expect("g above the row's tree");
        assert_eq!(e.code(), Some(code::ROOT), "g above the row's tree");
        pl.patch(&cfg, |d| d.copy_from_slice(&saved_c));
        pl.patch(&t1, |d| d.copy_from_slice(&saved_t));
    }

    // V33: two exits of 500,000,000 in one epoch under L_out = 900,000,000: the second refused
    let off = vp::C_P + 8 * vp::P_LOUT;
    pl.patch(&cfg, |d| d[off..off + 8].copy_from_slice(&900_000_000u64.to_le_bytes()));
    pl.submit(&fl, &buf, &fl.pi.clone(), &carol).unwrap_or_else(|e| panic!("first exit: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(8)..]));
    assert_eq!(pl.bal(&carol), v_out);
    let fl2 = flows[1].clone();
    let buf2 = pl.upload(&fl2, None);
    assert_eq!(pl.slot / params[vp::P_E], rd(&pl.data(&cfg), vp::C_LIM_EPOCH), "same epoch");
    assert_eq!(pl.submit(&fl2, &buf2, &fl2.pi.clone(), &carol).err().unwrap().code(), Some(code::LIMIT_OUT), "second exit past L_out");
    pl.patch(&cfg, |d| d[off..off + 8].copy_from_slice(&params[vp::P_LOUT].to_le_bytes()));
    pl.submit(&fl2, &buf2, &fl2.pi.clone(), &carol).expect("second exit under the launch L_out");
    pl.flush_all();
    assert_eq!(pl.monitor(), (0, 0), "monitor after the guards");
}

/// WP10c gate r1: the operator lease (verifier v2) must span the launch proof window W, or a flow slowed after its
/// tx A loses its lease (Expired) while its proof is still valid, and with it its fees and reservation bonds.
#[test]
fn an_operator_lease_spans_the_launch_proof_window() {
    let w = vp::launch_params()[vp::P_W];
    assert!(
        p01_compact_v2::lease::OPERATOR_LEASE_MAX_SLOTS >= w,
        "operator lease {} shorter than W {}",
        p01_compact_v2::lease::OPERATOR_LEASE_MAX_SLOTS,
        w
    );
}
