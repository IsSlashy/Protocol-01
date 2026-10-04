//! [WP8 repair 2026-10-04] The v1 SOL pools of 0.1, 1 and 10 SOL on the upgraded
//! program: v1 stays alive (founder 2026-09-28) and every v1 note pays into v2
//! through migrate_v1 (founder 2026-10-04 point 4), one litesvm test per pool.
//!
//! Per pool: the REAL init_denominated_pool_v3 and shield_denominated_v3 (three
//! deposits; the C6 buffer is synthesized as verified, as the migration test does
//! for C7); the REAL unshield v4 on its direct and its relayed entry point (the
//! paths the v1 older-note exchange spends the treasury's notes through: the
//! claim-for-payment route checks an unshield v4 to the till); then migrate_v1 of
//! the third note into the value pool (exactly the denomination into the vault and
//! total_in, the leaf S_262 at that value), and a real VJS spending the migrated
//! note (a 10 SOL note at C_note = 10 SOL included).

use super::*;
use zk_shielded::fee::{calculate_fee, RELAYER_REWARD_LAMPORTS, SHIELD_FEE_BPS, UNSHIELD_FEE_BPS};

fn felt8(b: &[u8; 32]) -> u64 {
    u64::from_le_bytes(b[..8].try_into().unwrap())
}

impl Pool {
    fn v1_tree(&self, v: &V1) -> MerkleTreeStateV3 {
        let d = self.data(&v.tree);
        let mut sl: &[u8] = &d[8..];
        MerkleTreeStateV3::deserialize(&mut sl).unwrap()
    }
    /// A verified C6 buffer (circuit 6) over (0, leaf, old subtree root, new subtree root, 11).
    fn c6_buffer(&mut self, authority: &Address, leaf: u64, old_sub: u64, new_sub: u64) -> Address {
        let mut pb = [0u8; 40];
        pb[8..16].copy_from_slice(&leaf.to_le_bytes());
        pb[16..24].copy_from_slice(&old_sub.to_le_bytes());
        pb[24..32].copy_from_slice(&new_sub.to_le_bytes());
        pb[32..40].copy_from_slice(&11u64.to_le_bytes());
        let mut d = vec![0u8; 83];
        d[..8].copy_from_slice(&PROOF_BUF_DISC);
        d[8..40].copy_from_slice(authority.as_ref());
        d[40] = 6;
        d[49] = 1;
        d[50..82].copy_from_slice(&sha(&pb));
        d[82] = 1;
        let buf = Address::new_unique();
        let acc = Account { lamports: self.rent(83), data: d, owner: Address::from_str(V1_VERIFIER).unwrap(), executable: false, rent_epoch: 0 };
        self.svm.set_account(buf, acc).unwrap();
        buf
    }
    /// The REAL shield_denominated_v3 of leaf `leaf` into subtree 0 (old -> new subtree root).
    fn v1_shield(&mut self, who: &Keypair, v: &V1, leaf: u64, old_sub: u64, new_sub: u64) -> Sent {
        let buf = self.c6_buffer(&who.pubkey(), leaf, old_sub, new_sub);
        let escrow = Address::find_program_address(&[b"fee_escrow", v.pool.as_ref()], &pool_id()).0;
        let depth = self.v1_tree(v).depth as usize;
        let mut data = disc("shield_denominated_v3").to_vec();
        data.extend_from_slice(&nf32(leaf));
        data.extend_from_slice(&nf32(old_sub));
        data.extend_from_slice(&nf32(new_sub));
        data.extend_from_slice(&(depth as u32).to_le_bytes());
        for _ in 0..depth {
            data.extend_from_slice(&[0u8; 32]);
        }
        let accounts = vec![
            AccountMeta::new(who.pubkey(), true),
            AccountMeta::new(v.pool, false),
            AccountMeta::new(v.tree, false),
            AccountMeta::new_readonly(buf, false),
            AccountMeta::new_readonly(system_id(), false),
            AccountMeta::new_readonly(pool_id(), false),
            AccountMeta::new_readonly(pool_id(), false),
            AccountMeta::new_readonly(pool_id(), false),
            AccountMeta::new(escrow, false),
        ];
        self.must(&[Instruction { program_id: pool_id(), accounts, data }], &[who], "shield_denominated_v3")
    }
}

fn v1_pool_alive_and_migrate(denom: u64) {
    let mut pl = fresh_pool();
    let v = pl.v1_pool(Address::from([0u8; 32]), denom);
    let user = depositor(&mut pl);
    let depth = pl.v1_state(&v).tree_depth as usize;
    let z11 = felt8(&MerkleTreeStateV3::ZEROS[11]);

    // three real shields into subtree 0
    let (pool_l, escrow) = (pl.bal(&v.pool), Address::find_program_address(&[b"fee_escrow", v.pool.as_ref()], &pool_id()).0);
    let mut sub = z11;
    for i in 0..3u64 {
        let new_sub = 0x0A00_0000 + 16 * i + denom % 7;
        let s = pl.v1_shield(&user, &v, 0x5000 + i, sub, new_sub);
        if i == 0 {
            measure(&format!("v1 shield_denominated_v3 ({denom} lamports) on the upgraded program cu={} size={}", s.cu, s.size));
        }
        sub = new_sub;
    }
    assert_eq!(pl.bal(&v.pool) - pool_l, 3 * denom, "{denom}: the pool holds three notes");
    assert!(pl.bal(&escrow) >= calculate_fee(denom, SHIELD_FEE_BPS).0, "{denom}: the shield fee reached the escrow");
    let st = pl.v1_state(&v);
    assert_eq!((st.note_count, st.total_shielded), (3, 3 * denom), "{denom}: v1 counters");
    assert_eq!(pl.v1_tree(&v).leaf_count, 3);

    // the walk from subtree 0's root against empty right siblings reaches the pool root
    let levels = depth - 11;
    let sibs: Vec<u64> = (0..levels).map(|i| felt8(&MerkleTreeStateV3::ZEROS[11 + i])).collect();
    let dirs = vec![0u8; levels];
    let r = resolve_pool_root(sub, &sibs, &dirs, st.tree_depth).unwrap();
    assert_eq!(nf32(r), pl.v1_tree(&v).root, "{denom}: the subtree walk reaches the pool root");
    let note = |nf: u64| V1Note { nf, sub, sibs: sibs.clone(), dirs: dirs.clone(), root: nf32(r) };
    let (_fee, payee) = calculate_fee(denom, UNSHIELD_FEE_BPS);

    // unshield v4, direct
    let to = Keypair::new().pubkey();
    let n1 = note(0x7100 + denom % 997);
    let b = pl.c7_buffer(&user.pubkey(), n1.nf, n1.sub, &to);
    let ix = pl.unshield_ix(&user.pubkey(), &v, &n1, &b, &to);
    let s = pl.must(&[ix], &[&user], "v1 unshield v4 (direct)");
    measure(&format!("v1 unshield_denominated_stark_v4 ({denom} lamports) on the upgraded program cu={}", s.cu));
    assert_eq!(pl.bal(&to), payee, "{denom}: the direct unshield pays the denomination minus 0.5%");

    // unshield v4, relayed (the relayer signs and pays; the payee gets the same)
    let relayer = depositor(&mut pl);
    let to2 = Keypair::new().pubkey();
    let n2 = note(0x7200 + denom % 997);
    let b2 = pl.c7_buffer(&relayer.pubkey(), n2.nf, n2.sub, &to2);
    let ix = pl.v1_ix("unshield_denominated_stark_v4_relayed", &relayer.pubkey(), &v, &n2, nf32(n2.nf), &b2, &to2, &[], vec![]);
    if calculate_fee(denom, UNSHIELD_FEE_BPS).0 < RELAYER_REWARD_LAMPORTS {
        // v1 as today: the relayer's reward is paid out of the 0.5% fee, which a 0.1 SOL
        // note (500,000 lamports) cannot cover; the note is spent directly instead
        pl.refused(&[ix], &[&relayer], zk_err(ZkShieldedError::RelayerRewardExceedsNote), "relayed unshield of a note whose fee is below the reward");
        let b2 = pl.c7_buffer(&user.pubkey(), n2.nf, n2.sub, &to2);
        let ix = pl.unshield_ix(&user.pubkey(), &v, &n2, &b2, &to2);
        pl.must(&[ix], &[&user], "v1 unshield v4 (direct) of the second note");
    } else {
        let s = pl.must(&[ix], &[&relayer], "v1 unshield v4 (relayed)");
        measure(&format!("v1 unshield_denominated_stark_v4_relayed ({denom} lamports) on the upgraded program cu={}", s.cu));
    }
    assert_eq!(pl.bal(&to2), payee, "{denom}: the second unshield pays the payee the same");

    // migrate_v1 of the third note: X of a note the user can spend
    let (sk, _) = vjs::key(&format!("wp8-v1-{denom}"));
    let seq = pl.qtail();
    let mut v2note = deposit_note(&format!("wp8-v1mig-{denom}"), &sk, denom, seq);
    let x = x_of(&v2note, &sk);
    let era = pl.era;
    let mig = mig_pda(era, &x);
    let n3 = note(0x7300 + denom % 997);
    let b3 = pl.c7_buffer(&user.pubkey(), n3.nf, n3.sub, &mig);
    let (pool_l, vault_l, tin) = (pl.bal(&v.pool), pl.bal(&pl.vault()), pl.tin());
    let ix = pl.migrate_ix(&user.pubkey(), &v, &n3, nf32(n3.nf), &b3, &mig, era, x);
    let s = pl.must(&[ix], &[&user], "migrate_v1");
    measure(&format!("vp_migrate_v1 from the {denom}-lamport v1 pool cu={} size={} accounts={}", s.cu, s.size, s.accounts));
    assert_eq!(pool_l - pl.bal(&v.pool), denom, "{denom}: the v1 pool pays exactly the denomination");
    assert_eq!((pl.bal(&pl.vault()) - vault_l, pl.tin() - tin), (denom, denom as u128), "{denom}: vault and total_in");
    pl.take_mig_leaf(seq, denom, x);
    let st = pl.v1_state(&v);
    assert_eq!((st.note_count, st.total_shielded), (0, 0), "{denom}: the three v1 notes are spent");
    v2note.idx = (pl.leaves[pl.cur_tree() as usize].len() - 1) as u32;

    // the migrated note spends in the value pool (two outputs, both at least V_min)
    pl.flush_all();
    pl.warp(pl.slot + 760);
    let (_, row) = pl.checkpoint();
    pl.warp(pl.row(row).2 + 5);
    let f_ = vp::launch_params()[vp::P_F];
    let half = denom / 2;
    let (o1, _) = owned_output(&format!("v1mig-a-{denom}"), &sk, half);
    let (o2, _) = owned_output(&format!("v1mig-b-{denom}"), &sk, denom - half - f_);
    let w = Witness { sk, inputs: [v2note, vjs::dummy_input("v1mig-d")], outputs: [o1, o2], delta: 0 };
    let fl = pl.prove(&format!("v1mig-spend-{denom}"), w, row, 0, Address::default());
    pl.land(&fl, "the migrated note spent in v2");
    pl.flush_all();
    assert_eq!(pl.monitor(), (0, 0), "{denom}: monitor");
}

#[test]
fn value_pool_v1_pool_0_1_sol() {
    v1_pool_alive_and_migrate(100_000_000);
}

#[test]
fn value_pool_v1_pool_1_sol() {
    v1_pool_alive_and_migrate(1_000_000_000);
}

#[test]
fn value_pool_v1_pool_10_sol() {
    v1_pool_alive_and_migrate(10_000_000_000);
}
