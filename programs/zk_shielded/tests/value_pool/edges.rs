//! [T1 pool pass 2, 2026-11-04] The edges the SBF mutation pass of the value pool showed untested (mutants
//! 141..858 of D\list-value_pool.json that the suite let through). Each test names the guard or effect it pins.
//! Cheap tests first (no proof), then the real-proof flows: the effects of a landed VJS (accumulator, snapshot,
//! limiter, log), a spend from a closed tree, a flow through a leased pool buffer.

use super::*;
use zk_shielded::value_pool::nft::model::Model;

const STALE_ROOT: u32 = 9122;
const NOT_IN_GAP: u32 = 9126;
const NF_FULL: u32 = 9141;
const FLOOR: u32 = 9134;
const CP_EARLY: u32 = 9113;
const TVL_CAP: u32 = 9108;
const VERIFIER: u32 = 9135;
const RESERVATION: u32 = 9148;
/// A probe refused without a program error code (by the runtime before any program runs, or by a fault).
const NOT_CUSTOM: u32 = u32::MAX;

fn stage_write_ix(who: &Address, offset: u32, data: &[u8]) -> Instruction {
    let mut args = offset.to_le_bytes().to_vec();
    args.extend_from_slice(&(data.len() as u32).to_le_bytes());
    args.extend_from_slice(data);
    let rem = vec![AccountMeta::new(stage_pda(who), false), AccountMeta::new_readonly(system_id(), false)];
    vp_ix("vp_stage_write", who, rem, &args)
}

fn digest_bytes(l: [u64; 4]) -> [u8; 32] {
    P2Digest::from_limbs(l).unwrap().to_bytes()
}

/// The 32-byte form of four public-input limbs (the program's canonical4).
fn limbs_bytes(pi: &[u64; 40], k: usize) -> [u8; 32] {
    digest_bytes([pi[k], pi[k + 1], pi[k + 2], pi[k + 3]])
}

/// RFC 4648 base64 (the "Program data:" lines of sol_log_data).
fn b64(s: &str) -> Vec<u8> {
    let t = |c: u8| -> u32 {
        match c {
            b'A'..=b'Z' => (c - b'A') as u32,
            b'a'..=b'z' => (c - b'a') as u32 + 26,
            b'0'..=b'9' => (c - b'0') as u32 + 52,
            b'+' => 62,
            b'/' => 63,
            _ => panic!("not base64: {c}"),
        }
    };
    let (mut out, mut acc, mut bits) = (vec![], 0u32, 0u32);
    for c in s.bytes().filter(|&c| c != b'=') {
        acc = (acc << 6) | t(c);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

/// The sol_log_data payloads of a transaction's logs that start with `tag`.
fn logged(logs: &[String], tag: &[u8]) -> Vec<Vec<u8>> {
    logs.iter()
        .filter_map(|l| l.strip_prefix("Program data: "))
        .flat_map(|l| l.split(' ').map(b64).collect::<Vec<_>>())
        .filter(|d| d.starts_with(tag))
        .collect()
}

impl Pool {
    /// One flush transaction at a time until the queue is empty, at most `max`; returns how many ran.
    fn p2_flush_bounded(&mut self, max: usize, what: &str) -> usize {
        let mut n = 0;
        loop {
            let q = self.data(&self.queue);
            if rd(&q, vp::Q_HEAD) == rd(&q, vp::Q_TAIL) {
                return n;
            }
            assert!(n < max, "{what}: the crank did not drain the queue within {max} flush transactions");
            self.flush_once().unwrap_or_else(|e| panic!("{what}: flush {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(8)..]));
            self.svm.expire_blockhash();
            n += 1;
        }
    }

    fn p2_set_lamports(&mut self, a: &Address, lamports: u64) {
        let mut acc: Account = self.svm.get_account(a).unwrap();
        acc.lamports = lamports;
        self.svm.set_account(*a, acc).unwrap();
    }

    /// vp_init_era of `era` with the given queue, checkpoint table and previous-era account, signed by the payer.
    fn p2_init_era_ix(&self, era: u64, queue: &Address, cpt: &Address, prev: Option<Address>) -> Instruction {
        let mut args = era.to_le_bytes().to_vec();
        for v in vp::launch_params() {
            args.extend_from_slice(&v.to_le_bytes());
        }
        args.extend_from_slice(&self.pause_chain[0]);
        args.extend_from_slice(&ROWS.to_le_bytes());
        args.extend_from_slice(&0u64.to_le_bytes());
        let e = |seed: &[u8]| pda(&[seed, &era.to_le_bytes()]);
        let mut rem = vec![
            AccountMeta::new(cfg_pda(era), false),
            AccountMeta::new(e(b"p01v2-vault"), false),
            AccountMeta::new(e(b"p01v2-pot"), false),
            AccountMeta::new(e(b"p01v2-acc"), false),
            AccountMeta::new(*queue, false),
            AccountMeta::new(*cpt, false),
            AccountMeta::new_readonly(system_id(), false),
        ];
        if let Some(p) = prev {
            rem.push(AccountMeta::new(p, false));
        }
        vp_ix("vp_init_era", &self.payer.pubkey(), rem, &args)
    }

    /// A fresh zero nullifier-tree-sized account owned by the pool (what open_tree expects).
    fn p2_fresh_nft(&mut self) -> Address {
        let n = Keypair::new();
        let p = self.payer.pubkey();
        let r = self.rent(nft::NFT_SIZE);
        self.must(&[ix_create(&p, &n.pubkey(), r, nft::NFT_SIZE as u64, &pool_id())], &[&n], "create nullifier tree");
        n.pubkey()
    }

    fn p2_open_tree_ix(&self, era_arg: u64, g: u32, config: &Address, nft_acc: &Address) -> Instruction {
        let mut args = era_arg.to_le_bytes().to_vec();
        args.extend_from_slice(&g.to_le_bytes());
        let rem = vec![
            AccountMeta::new(*config, false),
            AccountMeta::new(tree_pda(era_arg, g as u64), false),
            AccountMeta::new(*nft_acc, false),
            AccountMeta::new_readonly(system_id(), false),
        ];
        vp_ix("vp_open_tree", &self.payer.pubkey(), rem, &args)
    }

    /// As prove_with, for a note of tree `g` proved against checkpoint row `row` (of a later tree when g is a
    /// closed tree): the Merkle path over the first `count` leaves of g, B = count (K = 0, Delta = 0).
    fn p2_prove_g(&self, tag: &str, mut w: Witness, row: u64, g: u64, count: u64) -> Flow {
        let (_rt, _c, slot, _root) = self.row(row);
        let leaves = &self.leaves[g as usize][..count as usize];
        let (_, sibs) = vjs::tree(&leaves.iter().enumerate().map(|(i, l)| (i as u32, *l)).collect::<Vec<_>>());
        for inp in w.inputs.iter_mut() {
            if !inp.is_dummy() {
                inp.siblings = sibs[inp.idx as usize];
            }
        }
        let recs = records(tag);
        let mut base = launch_public(g, self.era, slot, count, 0);
        base.ext = vp::ix::ext_limbs(&self.config().to_bytes(), &[0u8; 32], &recs[..1344], &recs[1344..], self.era, g).map(f);
        let pub_ = native::derive_public(&w, &base);
        if let Err(v) = native::check(&w, &pub_) {
            panic!("{tag}: witness not in R_VJS: {v:?}");
        }
        let built = build(&w, &pub_, &mut Hooks::default());
        let st = vjs::statement::<S>(&built.public);
        let pool = pool_id().to_bytes();
        let sub = self.relayer.pubkey().to_bytes();
        let input = ProverInput { trace: &built.trace, public_inputs: &st, deployment: &pool, submitter: &sub };
        let proof = prove::<VjsAir<S>, H, _>(&input, &mut vjs::rng(&format!("wp8-{tag}"))).expect("prove");
        let digest = digest_for_proof::<S, H>(&proof, &st, &pool, &sub).unwrap();
        let mut payload = proof;
        payload.extend_from_slice(&recs);
        let pi = pub_.to_limbs();
        let nfs = [vp::ix::nf_value(&pi[4..8]), vp::ix::nf_value(&pi[8..12])];
        Flow { pi, payload, digest, row, recipient: Address::default(), nfs }
    }

    /// As submit, returning the logs of the landed transaction.
    fn p2_submit_logs(&mut self, fl: &Flow, buffer: &Address, recipient: &Address) -> Result<Vec<String>, Failed> {
        let rel = self.relayer.insecure_clone();
        let g = fl.pi[38];
        self.stage(&rel, &fl.pi, fl.row, g, &fl.nfs);
        let ix = self.vjs_ix(&rel.pubkey(), g, recipient, buffer, &rel.pubkey());
        let msg = Message::new(&[ix_cu(CU_LIMIT), ix], Some(&rel.pubkey()));
        self.svm.expire_blockhash();
        let tx = Transaction::new(&[&rel], msg, self.svm.latest_blockhash());
        match self.svm.send_transaction(tx) {
            Ok(m) => {
                self.nfm[g as usize].insert_pair(&fl.nfs[0], &fl.nfs[1]);
                let cur = self.cur_tree() as usize;
                let pi = &fl.pi;
                self.leaves[cur].push([f(pi[12]), f(pi[13]), f(pi[14]), f(pi[15])]);
                self.leaves[cur].push([f(pi[16]), f(pi[17]), f(pi[18]), f(pi[19])]);
                Ok(m.logs)
            }
            Err(e) => Err(Failed { err: e.err, logs: e.meta.logs }),
        }
    }

    fn p2_probe(&mut self, who: &Keypair, pi: &[u64; 40], row_ix: u64, recipient: &Address, buffer: &Address) -> Option<u32> {
        self.p2_probe_with(who, pi, row_ix, recipient, buffer, &[ix_cu(CU_LIMIT)])
    }
    /// The vjs stage of `who` written raw (public inputs, row, R_w and two witnesses of tree g's sentinel), then
    /// `pre` and a vp_vjs naming `buffer`; returns the error code (None: accepted). No reservation is made (vp_vjs
    /// reads them after the CPI).
    fn p2_probe_with(&mut self, who: &Keypair, pi: &[u64; 40], row_ix: u64, recipient: &Address, buffer: &Address, pre: &[Instruction]) -> Option<u32> {
        let g = pi[38];
        let z = nft::zeros();
        let m = &self.nfm[g as usize];
        let w = m.witness(0);
        let mut b = vec![];
        for v in pi {
            b.extend_from_slice(&v.to_le_bytes());
        }
        b.extend_from_slice(&row_ix.to_le_bytes());
        b.extend_from_slice(&m.root());
        b.extend_from_slice(&nft::encode_witness(&w, &z));
        b.extend_from_slice(&nft::encode_witness(&w, &z));
        for (c, chunk) in b.chunks(800).enumerate() {
            let ix = stage_write_ix(&who.pubkey(), (c * 800) as u32, chunk);
            self.must(&[ix], &[who], "stage_write (probe)");
        }
        let mut all = pre.to_vec();
        all.push(self.vjs_ix(&who.pubkey(), g, recipient, buffer, &who.pubkey()));
        match self.send_raw(&all, &[who], who) {
            Ok(_) => None,
            Err(e) => Some(e.code().unwrap_or(NOT_CUSTOM)),
        }
    }
}

// ============================================================================ no proof

/// The crank (SD 7.2, ctree::step and the flush budget): a one-leaf batch takes exactly two flush transactions,
/// the first stopping after FLUSH_PERMS = 13 compressions of the climb; every aligned batch up to 32 leaves
/// completes within ceil(perms / 13) + 1 transactions (a crank that stops advancing fails here instead of
/// looping); an open tree is never final, however many batches complete.
#[test]
fn edges_flush_is_bounded_and_exact() {
    let mut pl = fresh_pool();
    let al = depositor(&mut pl);
    let t0 = tree_pda(0, 0);
    let st = |pl: &Pool| {
        let t = pl.data(&t0);
        (rd(&t, vp::T_PHASE), rd(&t, vp::T_CLIMB), rd(&t, vp::T_LEAVES), rd(&t, vp::T_ROOT_COUNT))
    };
    pl.deposit(&al, 5_000_000, [1, 1, 2, 3]).unwrap();
    pl.flush_once().unwrap();
    assert_eq!(st(&pl), (2, 13, 0, 0), "first flush of a one-leaf batch: phase 2, climbed 13 levels (FLUSH_PERMS)");
    assert_eq!(rd(&pl.data(&pl.queue), vp::Q_HEAD), 0, "the batch is not done: head unchanged");
    pl.svm.expire_blockhash();
    pl.flush_once().unwrap();
    assert_eq!(st(&pl), (0, 0, 1, 1), "second flush: the batch of one leaf is in the tree");
    assert_eq!(rd(&pl.data(&pl.queue), vp::Q_HEAD), 1);
    assert_eq!(rd(&pl.data(&t0), vp::T_FINAL), 0, "an open tree is not final");
    let mut n = 1u64;
    for k in 0..=5u32 {
        let size = 1u64 << k;
        for _ in 0..size {
            n += 1;
            pl.deposit(&al, 5_000_000, [n, 7, 8, 9]).unwrap();
        }
        // position n - size is a multiple of size: one aligned batch, 2^k - 1 + 22 - k compressions
        let perms = size - 1 + 22 - k as u64;
        let max = perms.div_ceil(13) as usize + 1;
        let used = pl.p2_flush_bounded(max, &format!("batch of {size}"));
        assert!(used >= perms.div_ceil(13) as usize, "batch of {size}: {used} transactions for {perms} compressions");
        let t = pl.data(&t0);
        assert_eq!(rd(&t, vp::T_LEAVES), n, "batch of {size}");
        assert_eq!(rd(&t, vp::T_FINAL), 0, "batch of {size}: an open tree is not final");
        assert_eq!(rd(&t, vp::T_FCOUNT), 0);
        assert_eq!(pl.monitor(), (0, 0));
    }
    // the roots equal the host model (flush_all checks every tree's root)
    pl.flush_all();
}

/// create_pda (ix.rs) adopts a PDA someone funded ahead (a stage PDA is derivable by anyone): with less than its
/// rent it is topped up to exactly the rent, with more it keeps its lamports and the payer pays nothing, and with
/// exactly the rent nothing is asked of the payer (a payer that carries data could not send even 0 lamports).
#[test]
fn edges_prefunded_pda_is_adopted_at_its_rent() {
    let mut pl = fresh_pool();
    let rent = pl.rent(vp::STG_SIZE);
    let p = pl.payer.pubkey();
    let check = |pl: &Pool, st: &Address, who: &Address, what: &str| {
        let acc = pl.svm.get_account(st).unwrap();
        assert_eq!(acc.owner, pool_id(), "{what}: owner");
        assert_eq!(acc.data.len(), vp::STG_SIZE, "{what}: size");
        assert_eq!(&acc.data[0..8], vp::M_STG, "{what}: magic");
        assert_eq!(&acc.data[vp::STG_SUB..vp::STG_SUB + 32], who.as_ref(), "{what}: submitter");
    };
    // below the rent: topped up to exactly the rent
    let who = depositor(&mut pl);
    let st = stage_pda(&who.pubkey());
    let have = pl.rent(0);
    pl.must(&[ix_transfer(&p, &st, have)], &[], "fund the stage PDA ahead");
    let before = pl.bal(&who.pubkey());
    pl.must(&[stage_write_ix(&who.pubkey(), 0, &[1u8; 8])], &[&who], "stage write on a pre-funded PDA");
    assert_eq!(pl.bal(&st), rent, "the PDA holds exactly its rent");
    assert_eq!(before - pl.bal(&who.pubkey()), rent - have, "the payer paid the difference only");
    check(&pl, &st, &who.pubkey(), "below the rent");
    // above the rent: kept, nothing paid
    let who2 = depositor(&mut pl);
    let st2 = stage_pda(&who2.pubkey());
    pl.must(&[ix_transfer(&p, &st2, rent + 7)], &[], "fund the stage PDA above its rent");
    let before = pl.bal(&who2.pubkey());
    pl.must(&[stage_write_ix(&who2.pubkey(), 0, &[2u8; 8])], &[&who2], "stage write on an over-funded PDA");
    assert_eq!(pl.bal(&st2), rent + 7);
    assert_eq!(pl.bal(&who2.pubkey()), before, "nothing asked of the payer");
    check(&pl, &st2, &who2.pubkey(), "above the rent");
    // exactly the rent, the payer a system account that carries data: accepted (no transfer at all)
    let who3 = depositor(&mut pl);
    let mut data = 8u32.to_le_bytes().to_vec(); // SystemInstruction::Allocate
    data.extend_from_slice(&8u64.to_le_bytes());
    let alloc = Instruction { program_id: system_id(), accounts: vec![AccountMeta::new(who3.pubkey(), true)], data };
    pl.must(&[alloc], &[&who3], "the payer allocates 8 bytes of data");
    assert_eq!(pl.svm.get_account(&who3.pubkey()).unwrap().data.len(), 8);
    let st3 = stage_pda(&who3.pubkey());
    pl.must(&[ix_transfer(&p, &st3, rent)], &[], "fund the stage PDA at its rent");
    let before = pl.bal(&who3.pubkey());
    pl.must(&[stage_write_ix(&who3.pubkey(), 0, &[3u8; 8])], &[&who3], "stage write, PDA at its rent, payer with data");
    assert_eq!((pl.bal(&st3), pl.bal(&who3.pubkey())), (rent, before));
    check(&pl, &st3, &who3.pubkey(), "at the rent");
}

/// Era-scoped accounts (SD 7.3 step 0, chk / chk_cfg / all_zero): no instruction takes an account of another
/// kind, another era or another address in place of the one it names, and init_era / open_tree take only
/// untouched (all-zero) queue, checkpoint table and nullifier tree accounts. Each refusal leaves every account
/// as it was.
#[test]
fn edges_era_accounts_are_checked() {
    let mut pl = Pool::new();
    pl.init_era(vp::launch_params());
    let al = depositor(&mut pl);
    let cfg = pl.config();
    // a deposit before tree 0 is opened: its tree PDA is no tree state
    let ix = pl.deposit_ix(&al.pubkey(), 5_000_000, [1, 2, 3, 4]);
    pl.refused(&[ix], &[&al], code::ACCOUNT, "deposit before open_tree(0)");
    pl.open_tree(0).unwrap();
    pl.deposit(&al, 5_000_000, [1, 2, 3, 4]).unwrap();
    pl.flush_all();

    // open_tree naming era 1 with era 0's config (chk_cfg)
    let nft_new = pl.p2_fresh_nft();
    let cfg0 = pl.data(&cfg);
    let ix = pl.p2_open_tree_ix(1, 1, &cfg, &nft_new);
    pl.refused(&[ix], &[], code::ACCOUNT, "open_tree of era 1 with era 0's config");
    assert_eq!(pl.data(&cfg), cfg0);
    assert!(pl.svm.get_account(&tree_pda(1, 1)).map_or(true, |a| a.data.is_empty()), "no era-1 tree state");
    // open_tree(1) naming tree 0's nullifier tree (in use, not all zero): refused, tree 0's nullifier set intact
    let nft0 = pl.nfts[0];
    let n0 = pl.data(&nft0);
    let ix = pl.p2_open_tree_ix(0, 1, &cfg, &nft0);
    pl.refused(&[ix], &[], code::OPEN_TREE, "open_tree(1) with tree 0's nullifier tree");
    assert_eq!(pl.data(&nft0), n0, "tree 0's nullifier tree unchanged");
    assert!(pl.svm.get_account(&tree_pda(0, 1)).map_or(true, |a| a.data.is_empty()));
    let ix = pl.p2_open_tree_ix(0, 1, &cfg, &nft_new);
    pl.must(&[ix], &[], "open_tree(1) with a fresh nullifier tree");

    // vp_expire_reservation naming the config, then a tree state, as the reservation (chk): refused, nothing moved
    // (the config read as a reservation is expired, its "payer" the authority, its "bond" F: closable to the
    // authority but for chk)
    let pot = pl.pot();
    let t0 = tree_pda(0, 0);
    let fee_payer = pl.payer.pubkey();
    for (res, what) in [(cfg, "the config"), (t0, "tree 0's state")] {
        let d = pl.data(&res);
        let payer = Address::from(<[u8; 32]>::try_from(&d[vp::R_PAYER..vp::R_PAYER + 32]).unwrap());
        // the fee payer pays the transaction fee: its data only
        let snap: Vec<(Address, u64, Vec<u8>)> =
            [res, pot, payer].iter().map(|a| (*a, if *a == fee_payer { 0 } else { pl.bal(a) }, pl.data(a))).collect();
        let rem = vec![
            AccountMeta::new_readonly(cfg, false),
            AccountMeta::new(pot, false),
            AccountMeta::new(res, false),
            AccountMeta::new(payer, false),
        ];
        let ix = vp_ix("vp_expire_reservation", &fee_payer, rem, &[]);
        pl.refused(&[ix], &[], code::ACCOUNT, &format!("expire_reservation of {what}"));
        for (a, l, d) in snap {
            let l2 = if a == fee_payer { 0 } else { pl.bal(&a) };
            assert_eq!((l2, pl.data(&a)), (l, d), "expire_reservation of {what}: {a} unchanged");
        }
    }

    // vp_reserve with a config copy at another address (chk_cfg): refused, no reservation made
    let copy = Address::new_unique();
    let mut acc = pl.svm.get_account(&cfg).unwrap();
    let w = vp::C_P + 8 * vp::P_W;
    acc.data[w..w + 8].copy_from_slice(&(u64::MAX / 2).to_le_bytes()); // a reservation that would never expire
    pl.svm.set_account(copy, acc).unwrap();
    let (n1, n2) = ([11u64, 0, 0, 0], [12u64, 0, 0, 0]);
    let mut args = 0u64.to_le_bytes().to_vec();
    for v in n1.iter().chain(n2.iter()) {
        args.extend_from_slice(&v.to_le_bytes());
    }
    let (r1, r2) = (pl.res_pda(&vp::ix::nf_value(&n1)), pl.res_pda(&vp::ix::nf_value(&n2)));
    let rem = vec![
        AccountMeta::new_readonly(copy, false),
        AccountMeta::new(pot, false),
        AccountMeta::new_readonly(system_id(), false),
        AccountMeta::new(r1, false),
        AccountMeta::new(r2, false),
        AccountMeta::new(al.pubkey(), false),
        AccountMeta::new(al.pubkey(), false),
    ];
    let ix = vp_ix("vp_reserve", &al.pubkey(), rem.clone(), &args);
    pl.refused(&[ix], &[&al], code::ACCOUNT, "reserve with a copy of the config");
    assert!(pl.svm.get_account(&r1).is_none() && pl.svm.get_account(&r2).is_none(), "no reservation");
    // the same with the real config: accepted
    let mut rem_ok = rem;
    rem_ok[0] = AccountMeta::new_readonly(cfg, false);
    pl.svm.expire_blockhash();
    let ix = vp_ix("vp_reserve", &al.pubkey(), rem_ok, &args);
    pl.must(&[ix], &[&al], "reserve with the config");

    // init_era(1) by era 0's authority naming era 0's queue (not all zero): refused, era 0 open
    let c = Keypair::new();
    let p = pl.payer.pubkey();
    let ck = vp::ck_size(ROWS as usize);
    let ix = ix_create(&p, &c.pubkey(), pl.rent(ck), ck as u64, &pool_id());
    pl.must(&[ix], &[&c], "create a checkpoint table");
    let q0 = pl.queue;
    let qd = pl.data(&q0);
    let ix = pl.p2_init_era_ix(1, &q0, &c.pubkey(), Some(cfg));
    pl.refused(&[ix], &[], code::ACCOUNT, "init_era(1) with era 0's queue");
    assert_eq!(pl.data(&q0), qd);
    assert_eq!(rd(&pl.data(&cfg), vp::C_CLOSED), 0, "era 0 still open");
    // init_era(1) naming the authority's own stage as the previous era's config: refused, era 0 open
    let q = Keypair::new();
    let ix = ix_create(&p, &q.pubkey(), pl.rent(vp::Q_SIZE), vp::Q_SIZE as u64, &pool_id());
    pl.must(&[ix], &[&q], "create a queue");
    let payer = pl.payer.insecure_clone();
    pl.must(&[stage_write_ix(&p, 0, &[5u8; 8])], &[&payer], "the authority's stage");
    let st = stage_pda(&p);
    let std = pl.data(&st);
    let ix = pl.p2_init_era_ix(1, &q.pubkey(), &c.pubkey(), Some(st));
    pl.refused(&[ix], &[], code::ACCOUNT, "init_era(1) with a stage as era 0's config");
    assert_eq!(pl.data(&st), std);
    assert!(pl.svm.get_account(&cfg_pda(1)).map_or(true, |a| a.data.is_empty()), "no era 1");
    // with era 0's config: accepted, era 0 closed
    let ix = pl.p2_init_era_ix(1, &q.pubkey(), &c.pubkey(), Some(cfg));
    pl.must(&[ix], &[], "init_era(1)");
    assert_eq!(rd(&pl.data(&cfg), vp::C_CLOSED), 1);
}

/// The deposit's TVL check (SD 7.5 stage cap) counts the value the note is minted for, door - fee: with a 100 bps
/// deposit fee, a deposit that brings total_in exactly to the cap is accepted, the next one refused.
#[test]
fn edges_deposit_tvl_cap_counts_the_minted_value() {
    let mut pl = Pool::new();
    let mut params = vp::launch_params();
    let door = 5_000_000u64;
    let fee = vp::deposit_fee(door, 100);
    assert_eq!(fee, 50_000);
    params[vp::P_TVL] = door - fee;
    pl.init_era_fee(params, 100).unwrap();
    pl.open_tree(0).unwrap();
    pl.open_tree(1).unwrap();
    pl.svm.airdrop(&Address::from_str(TREASURY).unwrap(), 1_000_000_000).unwrap();
    let al = depositor(&mut pl);
    pl.deposit(&al, door, [1, 2, 3, 4]).expect("a deposit that fills the cap exactly");
    assert_eq!(rd128(&pl.data(&pl.config()), vp::C_TOTAL_IN), (door - fee) as u128);
    let ix = pl.deposit_ix(&al.pubkey(), door, [1, 2, 3, 5]);
    pl.refused(&[ix], &[&al], TVL_CAP, "a deposit above the cap");
}

/// one_deposit (SD 7.3, one deposit per transaction) counts the pool's deposit-creating instructions only: a
/// stage write (any other pool instruction) next to a deposit is accepted.
#[test]
fn edges_one_deposit_counts_only_deposits() {
    let mut pl = fresh_pool();
    let al = depositor(&mut pl);
    let st = stage_write_ix(&al.pubkey(), 0, &[9u8; 16]);
    let dep = pl.deposit_ix(&al.pubkey(), 5_000_000, [5, 5, 5, 5]);
    pl.must(&[st, dep], &[&al], "a stage write and a deposit in one transaction");
    assert_eq!(rd(&pl.data(&pl.queue), vp::Q_TAIL), 1);
}

/// The fee pot's floor at the end of a flushed batch (flush, SD 7.2): rent + kappa for every leaf still queued.
/// With one lamport missing (a state only a patch reaches) the batch end is refused; restored, it lands.
#[test]
fn edges_pot_floor_holds_at_the_batch_end() {
    let mut pl = fresh_pool();
    let al = depositor(&mut pl);
    for i in 0..3u64 {
        pl.deposit(&al, 5_000_000, [i + 1, 0, 0, 0]).unwrap();
    }
    let pot = pl.pot();
    let rent = pl.rent(vp::POT_SIZE);
    assert_eq!(pl.bal(&pot), rent + 3 * vp::KAPPA);
    // batch of 2 (positions 0 and 1; 22 compressions: two transactions), one leaf left queued
    pl.p2_set_lamports(&pot, rent + 3 * vp::KAPPA - 1);
    pl.flush_once().unwrap();
    pl.svm.expire_blockhash();
    let e = pl.flush_once().err().expect("the batch end below the floor");
    assert_eq!(e.code(), Some(FLOOR), "{:?}", e.err);
    assert_eq!(rd(&pl.data(&pl.queue), vp::Q_HEAD), 0);
    pl.p2_set_lamports(&pot, rent + 3 * vp::KAPPA);
    pl.svm.expire_blockhash();
    pl.flush_once().unwrap();
    assert_eq!(rd(&pl.data(&pl.queue), vp::Q_HEAD), 2);
    assert_eq!(pl.bal(&pot), rent + vp::KAPPA);
}

/// The checkpoint cadence (SD 7.2): the first checkpoint of an era waits for nothing (here at slot 10,000 with
/// E = 20,000); the next one only E slots after it.
#[test]
fn edges_first_checkpoint_waits_for_nothing() {
    let mut pl = Pool::new();
    let mut params = vp::launch_params();
    params[vp::P_E] = 20_000;
    params[vp::P_W] = 60_000;
    pl.init_era(params);
    pl.open_tree(0).unwrap();
    pl.open_tree(1).unwrap();
    assert!(pl.slot < params[vp::P_E]);
    pl.checkpoint();
    let ix = pl.checkpoint_ix();
    pl.refused(&[ix], &[], CP_EARLY, "second checkpoint within E");
    let s = pl.slot;
    pl.warp(s + 20_000);
    pl.checkpoint();
    assert_eq!(rd(&pl.data(&pl.config()), vp::C_CP_COUNT), 2);
}

/// vp_stage_write at offsets (ix.rs stage_write): each write lands at STG_PAYLOAD + offset, the length is the
/// largest end written.
#[test]
fn edges_stage_write_at_an_offset() {
    let mut pl = fresh_pool();
    let who = depositor(&mut pl);
    for (off, b) in [(0u32, [1u8; 8]), (100, [2u8; 8]), (20, [3u8; 8]), (40, [4u8; 8])] {
        pl.must(&[stage_write_ix(&who.pubkey(), off, &b)], &[&who], "stage write");
    }
    let s = pl.data(&stage_pda(&who.pubkey()));
    assert_eq!(rd(&s, vp::STG_LEN), 108);
    let p = &s[vp::STG_PAYLOAD..];
    let mut want = vec![0u8; 108];
    for (off, v) in [(0usize, 1u8), (100, 2), (20, 3), (40, 4)] {
        want[off..off + 8].fill(v);
    }
    assert_eq!(&p[..108], &want[..]);
    assert!(p[108..].iter().all(|&b| b == 0));
}

/// ext (SD 7.3 step 7): the leading 252 bits of the SHA-256 digest as 4 limbs of 63 bits, MSB first, recomputed
/// here from the digest's bit string, for several inputs.
#[test]
fn edges_ext_limbs_known_answer() {
    for i in 0..8u8 {
        let config = [i.wrapping_mul(37); 32];
        let recipient = if i % 2 == 0 { [0u8; 32] } else { [0xA5 ^ i; 32] };
        let r1: Vec<u8> = (0..1344).map(|j| (j as u8).wrapping_mul(i + 1)).collect();
        let r2: Vec<u8> = (0..1344).map(|j| (j as u8) ^ (i * 3)).collect();
        let (era, g) = (i as u64 * 1_000_003, i as u64 * 7 + 1);
        let mut pre = b"P01/v2/vjs-ext".to_vec();
        pre.extend_from_slice(&config);
        pre.extend_from_slice(&recipient);
        pre.extend_from_slice(&sha(&r1));
        pre.extend_from_slice(&sha(&r2));
        pre.extend_from_slice(&era.to_le_bytes());
        pre.extend_from_slice(&(g as u32).to_le_bytes());
        let h = sha(&pre);
        let bits: String = h.iter().map(|b| format!("{b:08b}")).collect();
        let want: [u64; 4] = core::array::from_fn(|k| u64::from_str_radix(&bits[63 * k..63 * k + 63], 2).unwrap());
        assert_eq!(vp::ix::ext_limbs(&config, &recipient, &r1, &r2, era, g), want, "input {i}");
        assert!(want.iter().all(|&l| l < 1 << 63));
    }
}

/// Bound (SD 7.2) and the pins of check_row, probed through vp_vjs without a proof on a planted checkpoint
/// history (K = 3, Delta_dep = 600 s, Delta_exit = 1,200 s, claims on; tree 1 current, tree 0 closed and final
/// with 350 leaves): with B_dep and B_exit as the host formula gives them the statement passes every pin and the
/// probe ends at the verifier check (9135, the buffer is no verifier buffer); one off, it is refused as Bound.
/// The probes on tree 0 are spends from a closed tree (g below the current tree).
#[test]
fn edges_bound_pins_on_a_planted_history() {
    let mut pl = Pool::new();
    let mut params = vp::launch_params();
    let (k, ddep, dexit) = (3u64, 600u64, 1_200u64);
    params[vp::P_K] = k;
    params[vp::P_DDEP] = ddep;
    params[vp::P_DEXIT] = dexit;
    params[vp::P_CLAIMS] = 1;
    pl.init_era(params);
    pl.open_tree(0).unwrap();
    pl.open_tree(1).unwrap();
    let cfg = pl.config();
    pl.patch(&cfg, |d| vp::wr(d, vp::C_CUR_TREE, 1));
    let froot = [21u64, 22, 23, 24];
    pl.patch(&tree_pda(0, 0), |d| {
        vp::wr(d, vp::T_CLOSED, 1);
        vp::wr(d, vp::T_FINAL, 1);
        vp::wr(d, vp::T_FCOUNT, 350);
        vp::wr32(d, vp::T_FROOT, &digest_bytes(froot));
    });
    // (tree, count, slot, unix timestamp, number, root limbs)
    let ts0 = 1_700_000_000i64;
    let hist: [(u64, u64, u64, i64, u64, [u64; 4]); 4] = [
        (0, 100, 20_000, ts0, 1, [1, 2, 3, 4]),
        (0, 300, 20_750, ts0 + 700, 2, [5, 6, 7, 8]),
        (1, 50, 21_500, ts0 + 1_300, 3, [9, 10, 11, 12]),
        (1, 400, 22_250, ts0 + 2_000, 4, [13, 14, 15, 16]),
    ];
    let cpt = pl.cpt;
    pl.patch(&cpt, |d| {
        for h in &hist {
            let o = vp::CK_BASE + vp::CK_ROW * ((h.4 - 1) % ROWS) as usize;
            d[o..o + 4].copy_from_slice(&(h.0 as u32).to_le_bytes());
            d[o + 4..o + 8].copy_from_slice(&(h.1 as u32).to_le_bytes());
            vp::wr(d, o + 8, h.2);
            vp::wr(d, o + 16, h.3 as u64);
            vp::wr(d, o + 24, h.4);
            vp::wr32(d, o + 32, &digest_bytes(h.5));
        }
        vp::wr(d, vp::CK_ROWS, ROWS);
    });
    // B(g, e, Delta) = clamp(min(P(e) - K, P(c)) - g 2^22, 0, count_g), c the newest checkpoint up to e whose
    // timestamp is at most ts(e) - Delta (P(c) = 0 if none)
    let host_b = |e_n: u64, delta: u64, g: u64, count_g: u64| -> u64 {
        let e = hist.iter().find(|h| h.4 == e_n).unwrap();
        let pe = (e.0 << 22) + e.1;
        let pc = hist
            .iter()
            .filter(|h| h.4 <= e_n && h.3 <= e.3 - delta as i64)
            .max_by_key(|h| h.4)
            .map(|h| (h.0 << 22) + h.1)
            .unwrap_or(0);
        pe.saturating_sub(k).min(pc).saturating_sub(g << 22).min(count_g)
    };
    assert_eq!(host_b(1, ddep, 0, 100), 0);
    assert_eq!((host_b(2, ddep, 0, 300), host_b(2, dexit, 0, 300)), (100, 0));
    assert_eq!(host_b(4, ddep, 1, 400), 50);
    assert_eq!((host_b(4, ddep, 0, 350), host_b(4, dexit, 0, 350)), (350, 300));
    let mk = |e_n: u64, g: u64, root: [u64; 4], b_dep: u64, b_exit: u64, v_out: u64, pk: bool| -> [u64; 40] {
        let e = hist.iter().find(|h| h.4 == e_n).unwrap();
        let mut pi = [0u64; 40];
        pi[0..4].copy_from_slice(&root);
        pi[4] = 1;
        pi[8] = 2;
        pi[vp::ix::pi::A] = params[vp::P_ASSET];
        pi[vp::ix::pi::V_OUT] = v_out;
        pi[vp::ix::pi::FEE] = params[vp::P_F];
        pi[vp::ix::pi::C_NOTE] = params[vp::P_CNOTE];
        pi[vp::ix::pi::B_DEP] = b_dep;
        pi[vp::ix::pi::B_EXIT] = b_exit;
        pi[vp::ix::pi::T_LO] = e.2;
        pi[vp::ix::pi::T_HI] = e.2 + params[vp::P_W];
        if pk {
            pi[vp::ix::pi::PK] = 5;
        }
        pi[vp::ix::pi::V_MIN] = params[vp::P_VMIN];
        pi[vp::ix::pi::G] = g;
        pi
    };
    let who = depositor(&mut pl);
    let payee = Keypair::new().pubkey();
    let none = Address::default();
    let vexit = params[vp::P_VEXIT];
    // (what, e number, g, root, B_dep, B_exit, v_out, PK not zero)
    let cases: Vec<(&str, u64, u64, [u64; 4], u64, u64, u64, bool)> = vec![
        ("row 1, tree 0, no checkpoint Delta_dep old", 1, 0, hist[0].5, 0, 100, 0, false),
        ("row 2, tree 0, a claim (PK): B_exit pinned", 2, 0, hist[1].5, 100, 0, 0, true),
        ("row 4, tree 1: c = row 3", 4, 1, hist[3].5, 50, 400, 0, false),
        ("row 4, closed tree 0, an exit: B_exit = row 2's position", 4, 0, froot, 350, 300, vexit, false),
    ];
    for (what, e_n, g, root, bd, be, v_out, pk) in cases {
        let e = hist.iter().find(|h| h.4 == e_n).unwrap();
        pl.warp(e.2 + 5);
        let row_ix = (e_n - 1) % ROWS;
        let rcp = if v_out > 0 { payee } else { none };
        let buf = Address::new_unique();
        let pi = mk(e_n, g, root, bd, be, v_out, pk);
        assert_eq!(pl.p2_probe(&who, &pi, row_ix, &rcp, &buf), Some(VERIFIER), "{what}: every pin holds");
        for (k_, dv) in [(vp::ix::pi::B_DEP, 1i64), (vp::ix::pi::B_DEP, -1), (vp::ix::pi::B_EXIT, 1), (vp::ix::pi::B_EXIT, -1)] {
            let mut bad = pi;
            if bad[k_] == 0 && dv < 0 {
                continue;
            }
            bad[k_] = (bad[k_] as i64 + dv) as u64;
            assert_eq!(pl.p2_probe(&who, &bad, row_ix, &rcp, &buf), Some(code::BOUND), "{what}: pi[{k_}] {dv:+}");
        }
    }
}

// ------------------------------------------------------------------ nullifier tree (host, the program's own code)

fn nf(x: u8, y: u8) -> [u8; 32] {
    let mut h = [0u8; 32];
    h[0] = x;
    h[31] = y;
    h
}
fn fresh_nft() -> Vec<u8> {
    let mut d = vec![0u8; nft::NFT_SIZE];
    nft::init(&mut d, &nft::zeros());
    d
}
fn ecode(r: anchor_lang::Result<u32>) -> u32 {
    match r.expect_err("refused") {
        anchor_lang::error::Error::AnchorError(a) => a.error_code_number,
        e => panic!("{e:?}"),
    }
}
/// insert_pair with the model's witnesses on its current root, then the model; the roots must agree.
fn ins(d: &mut [u8], m: &mut Model, a: &[u8; 32], b: &[u8; 32]) {
    let z = nft::zeros();
    let (lo, hi) = if a < b { (*a, *b) } else { (*b, *a) };
    let (wl, wh) = (m.witness(m.low(&lo)), m.witness(m.low(&hi)));
    nft::insert_pair(d, a, b, &m.root(), &wl, &wh, &z).unwrap();
    m.insert_pair(a, b);
    assert_eq!(&d[nft::N_ROOT..nft::N_ROOT + 32], &m.root());
}

/// Rule 1 (witness_start): a witness built on an older root R_w is fast-forwarded through the entries pushed
/// AFTER R_w only: the low leaf written by the very entry that produced R_w is not a later change (accepted).
#[test]
fn edges_nft_older_root_after_the_low_leafs_last_write() {
    let z = nft::zeros();
    let mut d = fresh_nft();
    let mut m = Model::default();
    ins(&mut d, &mut m, &nf(10, 0), &nf(20, 0));
    let snap = m.clone();
    ins(&mut d, &mut m, &nf(5, 0), &nf(7, 0));
    let w = snap.witness(snap.low(&nf(25, 0)));
    assert_eq!((w.index, w.value), (2, nf(20, 0)), "the leaf of 20, the last one written before the snapshot's root");
    assert_eq!(nft::insert_pair(&mut d, &nf(25, 0), &nf(30, 0), &snap.root(), &w, &w, &z).unwrap(), 3);
    m.insert_pair(&nf(25, 0), &nf(30, 0));
    assert_eq!(&d[nft::N_ROOT..nft::N_ROOT + 32], &m.root());
}

/// in_gap: a nullifier equal to a leaf's value is not in that leaf's gap: the witness of the leaf holding 10
/// cannot insert 10 again (same gap or different gaps).
#[test]
fn edges_nft_equal_leaf_is_not_a_gap() {
    let z = nft::zeros();
    let mut d = fresh_nft();
    let mut m = Model::default();
    ins(&mut d, &mut m, &nf(10, 0), &nf(20, 0));
    let before = d.clone();
    let w10 = m.witness(1);
    assert_eq!(w10.value, nf(10, 0));
    assert_eq!(ecode(nft::insert_pair(&mut d, &nf(10, 0), &nf(15, 0), &m.root(), &w10, &w10, &z)), NOT_IN_GAP, "same gap");
    let w30 = m.witness(m.low(&nf(30, 0)));
    assert_eq!(ecode(nft::insert_pair(&mut d, &nf(10, 0), &nf(30, 0), &m.root(), &w10, &w30, &z)), NOT_IN_GAP, "different gaps");
    assert!(d == before);
}

/// NfFull (the room check of insert_pair): two free slots take one more pair, one does not.
#[test]
fn edges_nft_last_two_slots() {
    let z = nft::zeros();
    let m = Model::default();
    let w = m.witness(0);
    let mut d = fresh_nft();
    vp::wr(&mut d, nft::N_NEXT, nft::NF_MAX - 2);
    assert_eq!(nft::insert_pair(&mut d, &nf(1, 0), &nf(2, 0), &m.root(), &w, &w, &z).unwrap(), 3, "two slots left");
    assert_eq!(rd(&d, nft::N_NEXT), nft::NF_MAX);
    let mut d = fresh_nft();
    vp::wr(&mut d, nft::N_NEXT, nft::NF_MAX - 1);
    assert_eq!(ecode(nft::insert_pair(&mut d, &nf(1, 0), &nf(2, 0), &m.root(), &w, &w, &z)), NF_FULL, "one slot left");
}

/// Rule 1: a root the changelog never held is StaleRoot (an error, not a fault), before and after the changelog
/// wraps.
#[test]
fn edges_nft_unknown_root() {
    let z = nft::zeros();
    let mut d = fresh_nft();
    let mut m = Model::default();
    ins(&mut d, &mut m, &nf(10, 0), &nf(20, 0));
    let w = m.witness(0);
    assert_eq!(ecode(nft::insert_pair(&mut d, &nf(30, 0), &nf(40, 0), &[7u8; 32], &w, &w, &z)), STALE_ROOT);
    for i in 0..90u8 {
        ins(&mut d, &mut m, &nf(100 + i, 1), &nf(100 + i, 2));
    }
    assert_eq!(rd(&d, nft::N_CL_LEN), nft::CL_CAP);
    let w = m.witness(0);
    assert_eq!(ecode(nft::insert_pair(&mut d, &nf(30, 0), &nf(40, 0), &[7u8; 32], &w, &w, &z)), STALE_ROOT);
}

/// The relayer's witness encoding (nft::encode_witness, parse_witness) and its model: a sibling equal to the
/// empty-subtree constant is omitted and flagged in the mask; parse(encode(w)) = w; low(v) is the leaf with the
/// largest value strictly below v.
#[test]
fn edges_nft_witness_encoding() {
    let z = nft::zeros();
    let mut d = fresh_nft();
    let mut m = Model::default();
    for (a, b) in [(10u8, 20u8), (5, 7), (30, 40), (1, 200)] {
        ins(&mut d, &mut m, &nf(a, 0), &nf(b, 0));
    }
    for i in 0..m.leaves.len() as u64 {
        let w = m.witness(i);
        let enc = nft::encode_witness(&w, &z);
        let mask = u32::from_le_bytes(enc[80..84].try_into().unwrap());
        let mut kept = 0;
        for k in 0..nft::NF_DEPTH {
            let omitted = w.sibs[k] == z[k];
            assert_eq!((mask >> k) & 1 == 1, omitted, "leaf {i} level {k}");
            kept += (!omitted) as usize;
        }
        assert_eq!(mask >> nft::NF_DEPTH, 0);
        assert_eq!(enc.len(), 88 + 32 * kept, "leaf {i}");
        let (p, n) = nft::parse_witness(&enc, &z).unwrap();
        assert_eq!(n, enc.len());
        assert_eq!((p.index, p.value, p.next_index, p.next_value, p.sibs), (w.index, w.value, w.next_index, w.next_value, w.sibs));
    }
    // low: the predecessor, never the leaf equal to the value
    let idx = |v: [u8; 32]| m.leaves.iter().position(|l| l.0 == v).unwrap() as u64;
    assert_eq!(m.low(&nf(10, 0)), idx(nf(7, 0)));
    assert_eq!(m.low(&nf(11, 0)), idx(nf(10, 0)));
    assert_eq!(m.low(&nf(1, 0)), 0);
}

// ============================================================================ real proofs

/// The effects of a landed VJS (SD 7.3 steps 8 to 10, vjs_effects): the accumulator chains
/// SHA-256(prev | index | g | cm1 | cm2 | records | nf1 | nf2) and counts the VJS, the limiter and the turnstile
/// totals take F, the P1V2VJS log carries the statement's values; a VJS with v_out = 0 lands whatever account is
/// named as the recipient (ext binds zero there). At index 4,095 (patched) the 4,096th VJS writes the snapshot
/// (count, accumulator) at slot head mod 64 and advances the head; nothing else of the snapshot ring changes.
#[test]
fn edges_vjs_effects_are_exact() {
    let mut pl = fresh_pool();
    let p = vp::launch_params();
    let f_ = p[vp::P_F];
    let al = depositor(&mut pl);
    let (sk, _) = vjs::key("p2-fx");
    let mut n1 = deposit_note("p2-fx-n1", &sk, DOOR_1SOL, 0);
    let (_, q1, _) = pl.deposit(&al, DOOR_1SOL, x_of(&n1, &sk)).unwrap();
    n1.idx = q1 as u32;
    let mut n2 = deposit_note("p2-fx-n2", &sk, DOOR_1SOL, 1);
    let (_, q2, _) = pl.deposit(&al, DOOR_1SOL, x_of(&n2, &sk)).unwrap();
    n2.idx = q2 as u32;
    pl.flush_all();
    pl.warp(pl.slot + 1);
    let (_, row0) = pl.checkpoint();
    pl.warp(pl.row(row0).2 + 5);
    let v = DOOR_1SOL - f_;
    let w1 = Witness { sk, inputs: [n1, vjs::dummy_input("p2-fx-d1")], outputs: [vjs::output("p2-fx-a", v - 300_000_000, 0), vjs::output("p2-fx-b", 300_000_000, 0)], delta: 0 };
    let w2 = Witness { sk, inputs: [vjs::dummy_input("p2-fx-d2"), n2], outputs: [vjs::output("p2-fx-c", v - 100_000_000, 0), vjs::output("p2-fx-d", 100_000_000, 0)], delta: 0 };
    let fl1 = pl.prove("p2-fx-1", w1, row0, 0, Address::default());
    let fl2 = pl.prove("p2-fx-2", w2, row0, 0, Address::default());
    let acc = pl.acc();
    let cfg = pl.config();
    let expect = |pl: &Pool, fl: &Flow, tag: &str| -> ([u8; 32], Vec<u8>, u64) {
        // the accumulator step and the log, from the state before the landing
        let a = pl.data(&acc);
        let (index, prev) = (rd(&a, vp::A_INDEX), a[vp::A_ACC..vp::A_ACC + 32].to_vec());
        let recs = records(tag);
        let rec_hash = sha(&recs);
        let pi = &fl.pi;
        let (nf1, nf2, cm1, cm2) = (limbs_bytes(pi, 4), limbs_bytes(pi, 8), limbs_bytes(pi, 12), limbs_bytes(pi, 16));
        let mut pre = prev.clone();
        pre.extend_from_slice(&index.to_le_bytes());
        pre.extend_from_slice(&0u32.to_le_bytes());
        for x in [&cm1, &cm2, &rec_hash, &nf1, &nf2] {
            pre.extend_from_slice(&x[..]);
        }
        let next = sha(&pre);
        let q = pl.data(&pl.queue);
        let tail = rd(&q, vp::Q_TAIL);
        let assigned = rd(&pl.data(&tree_pda(0, 0)), vp::T_ASSIGNED);
        let nf_before = rd(&pl.data(&pl.nfts[0]), nft::N_NEXT);
        let mut log = b"P1V2VJS".to_vec();
        log.extend_from_slice(&0u32.to_le_bytes());
        for x in [&nf1, &nf2, &cm1, &cm2] {
            log.extend_from_slice(&x[..]);
        }
        log.extend_from_slice(&0u32.to_le_bytes());
        log.extend_from_slice(&(assigned as u32).to_le_bytes());
        log.extend_from_slice(&(assigned as u32 + 1).to_le_bytes());
        log.extend_from_slice(&tail.to_le_bytes());
        log.extend_from_slice(&(tail + 1).to_le_bytes());
        log.extend_from_slice(&rec_hash);
        log.extend_from_slice(&nf_before.to_le_bytes());
        (next, log, index)
    };

    // VJS 1, v_out = 0, an arbitrary account named as the recipient
    let stranger = Keypair::new().pubkey();
    let (acc1, log1, idx1) = expect(&pl, &fl1, "p2-fx-1");
    assert_eq!(idx1, 0);
    let buf1 = pl.upload(&fl1, None);
    // first without its two reservations (the 28 accounts up to the last receipt): the CPI runs (the verifier
    // takes its 11 receipts and nothing more from a per-flow buffer), then the reservations are missing:
    // refused as Reservation, nothing moved
    {
        let rel = pl.relayer.insecure_clone();
        pl.stage(&rel, &fl1.pi, fl1.row, 0, &fl1.nfs);
        let mut ix = pl.vjs_ix(&rel.pubkey(), 0, &stranger, &buf1, &rel.pubkey());
        ix.accounts.truncate(1 + 17 + NUM_RECEIPTS);
        let watch = [buf1, rcpt(&buf1, 0), pl.vault(), pl.pot(), pl.queue, pl.nfts[0], acc, cfg];
        let before: Vec<(u64, Vec<u8>)> = watch.iter().map(|a| (pl.bal(a), pl.data(a))).collect();
        match pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel) {
            Ok(_) => panic!("a vjs without its reservations accepted"),
            Err(e) => assert_eq!(e.code(), Some(RESERVATION), "{:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(8)..]),
        }
        let after: Vec<(u64, Vec<u8>)> = watch.iter().map(|a| (pl.bal(a), pl.data(a))).collect();
        assert!(before == after, "a refused vjs moves nothing");
        // then naming two live reservations of the same submitter for two other nullifiers: refused as
        // Reservation (a reservation is the PDA of its own nullifier), nothing moved
        let (o1, o2) = ([77u64, 0, 0, 0], [78u64, 0, 0, 0]);
        let (ro1, ro2) = (pl.res_pda(&vp::ix::nf_value(&o1)), pl.res_pda(&vp::ix::nf_value(&o2)));
        let mut args = 0u64.to_le_bytes().to_vec();
        for v in o1.iter().chain(o2.iter()) {
            args.extend_from_slice(&v.to_le_bytes());
        }
        let rem = vec![
            AccountMeta::new_readonly(cfg, false),
            AccountMeta::new(pl.pot(), false),
            AccountMeta::new_readonly(system_id(), false),
            AccountMeta::new(ro1, false),
            AccountMeta::new(ro2, false),
            AccountMeta::new(rel.pubkey(), false),
            AccountMeta::new(rel.pubkey(), false),
        ];
        pl.must(&[vp_ix("vp_reserve", &rel.pubkey(), rem, &args)], &[&rel], "reserve two other nullifiers");
        let mut ix = pl.vjs_ix(&rel.pubkey(), 0, &stranger, &buf1, &rel.pubkey());
        let n = ix.accounts.len();
        assert_eq!(n, 1 + 17 + NUM_RECEIPTS + 2);
        ix.accounts[n - 2] = AccountMeta::new(ro1, false);
        ix.accounts[n - 1] = AccountMeta::new(ro2, false);
        let own: Vec<Address> = fl1.nfs.iter().map(|x| pl.res_pda(x)).collect();
        let watch = [buf1, rcpt(&buf1, 0), pl.vault(), pl.pot(), pl.queue, pl.nfts[0], acc, cfg, ro1, ro2, own[0], own[1]];
        let before: Vec<(u64, Vec<u8>)> = watch.iter().map(|a| (pl.bal(a), pl.data(a))).collect();
        match pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel) {
            Ok(_) => panic!("a vjs naming reservations of other nullifiers accepted"),
            Err(e) => assert_eq!(e.code(), Some(RESERVATION), "{:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(8)..]),
        }
        let after: Vec<(u64, Vec<u8>)> = watch.iter().map(|a| (pl.bal(a), pl.data(a))).collect();
        assert!(before == after, "a refused vjs moves nothing");
    }
    let logs = pl.p2_submit_logs(&fl1, &buf1, &stranger).unwrap_or_else(|e| panic!("vjs 1: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(12)..]));
    assert_eq!(pl.bal(&stranger), 0, "v_out = 0 pays nobody");
    for x in &fl1.nfs {
        let r = pl.res_pda(x);
        assert_eq!(pl.bal(&r), 0, "the flow's reservation is closed to its submitter");
        assert!(pl.data(&r).is_empty());
    }
    let a = pl.data(&acc);
    assert_eq!(rd(&a, vp::A_INDEX), 1, "the accumulator counts the VJS");
    assert_eq!(&a[vp::A_ACC..vp::A_ACC + 32], &acc1, "the accumulator step");
    assert_eq!(rd(&a, vp::A_SNAP_HEAD), 0, "no snapshot before the 4,096th VJS");
    assert!(a[vp::A_SNAPS..].iter().all(|&b| b == 0));
    assert_eq!(logged(&logs, b"P1V2VJS"), vec![log1], "the P1V2VJS log");
    let c = pl.data(&cfg);
    let epoch = pl.slot / p[vp::P_E];
    assert_eq!((rd(&c, vp::C_LIM_EPOCH), rd(&c, vp::C_LIM_PAY), rd(&c, vp::C_LIM_FEE)), (epoch, 0, f_), "the limiter after VJS 1");
    assert_eq!(rd128(&c, vp::C_TOTAL_OUT), f_ as u128);
    assert_eq!(pl.monitor(), (0, 0));

    // VJS 2 as the 4,096th of the era, the snapshot head at 66 (patched): the snapshot goes to slot 2
    pl.patch(&acc, |d| {
        vp::wr(d, vp::A_INDEX, 4_095);
        vp::wr(d, vp::A_SNAP_HEAD, 66);
    });
    let (acc2, log2, idx2) = expect(&pl, &fl2, "p2-fx-2");
    assert_eq!(idx2, 4_095);
    let buf2 = pl.upload(&fl2, None);
    let logs = pl.p2_submit_logs(&fl2, &buf2, &Address::default()).unwrap_or_else(|e| panic!("vjs 2: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(12)..]));
    let a = pl.data(&acc);
    assert_eq!(rd(&a, vp::A_INDEX), 4_096);
    assert_eq!(&a[vp::A_ACC..vp::A_ACC + 32], &acc2);
    assert_eq!(rd(&a, vp::A_SNAP_HEAD), 67, "the snapshot head advances");
    let o = vp::A_SNAPS + 40 * 2;
    assert_eq!(rd(&a, o), 4_096, "the snapshot's count");
    assert_eq!(&a[o + 8..o + 40], &acc2, "the snapshot's accumulator");
    assert!(a[vp::A_SNAPS..o].iter().chain(a[o + 40..].iter()).all(|&b| b == 0), "the rest of the ring untouched");
    assert_eq!(logged(&logs, b"P1V2VJS"), vec![log2]);
    let c = pl.data(&cfg);
    assert_eq!((rd(&c, vp::C_LIM_PAY), rd(&c, vp::C_LIM_FEE)), (0, 2 * f_), "the limiter accumulates within the epoch");
    assert_eq!(rd128(&c, vp::C_TOTAL_OUT), 2 * f_ as u128);
    assert_eq!(pl.monitor(), (0, 0));
    pl.flush_all();
}

/// A spend from a closed tree (SD 7.2 close, 7.3 step 2): tree 0 closed with an empty queue is final at once
/// (count, root, slot); after the next checkpoint names tree 1, a note of tree 0 is spent against tree 0's final
/// root while the outputs go to tree 1, the current tree.
#[test]
fn edges_spend_from_a_closed_tree() {
    let mut pl = fresh_pool();
    let p = vp::launch_params();
    let al = depositor(&mut pl);
    let (sk, _) = vjs::key("p2-old");
    let mut n = deposit_note("p2-old-1sol", &sk, DOOR_1SOL, 0);
    let (_, q, _) = pl.deposit(&al, DOOR_1SOL, x_of(&n, &sk)).unwrap();
    n.idx = q as u32;
    pl.flush_all();
    // tree 0 with one free position (assigned patched), its queue empty: the next deposit closes it
    let t0 = tree_pda(0, 0);
    pl.patch(&t0, |d| vp::wr(d, vp::T_ASSIGNED, (1 << 22) - 1));
    let (_, _, g) = pl.deposit(&al, 5_000_000, [7, 7, 7, 7]).unwrap();
    assert_eq!(g, 1, "the deposit went to tree 1");
    let t = pl.data(&t0);
    assert_eq!((rd(&t, vp::T_CLOSED), rd(&t, vp::T_FINAL), rd(&t, vp::T_FCOUNT)), (1, 1, 1), "closed with an empty queue: final at once");
    assert_eq!(&t[vp::T_FROOT..vp::T_FROOT + 32], &t[vp::T_ROOT..vp::T_ROOT + 32]);
    assert_eq!(rd(&t, vp::T_FSLOT), pl.slot);
    pl.flush_all();
    pl.warp(pl.slot + 1);
    let (_, row) = pl.checkpoint();
    assert_eq!(pl.row(row).0, 1, "the row names tree 1");
    pl.warp(pl.row(row).2 + 5);
    let v = DOOR_1SOL - p[vp::P_F];
    let w = Witness { sk, inputs: [n, vjs::dummy_input("p2-old-d")], outputs: [vjs::output("p2-old-a", v - 200_000_000, 0), vjs::output("p2-old-b", 200_000_000, 0)], delta: 0 };
    let fl = pl.p2_prove_g("p2-old", w, row, 0, 1);
    let t1_before = rd(&pl.data(&tree_pda(0, 1)), vp::T_ASSIGNED);
    pl.land(&fl, "spend of a tree-0 note after tree 0 closed");
    assert_eq!(rd(&pl.data(&tree_pda(0, 1)), vp::T_ASSIGNED), t1_before + 2, "the outputs go to tree 1");
    assert_eq!(rd(&pl.data(&t0), vp::T_ASSIGNED), (1 << 22) - 1, "nothing more for tree 0");
    assert_eq!(rd(&pl.data(&pl.nfts[0]), nft::N_NEXT), 3, "the nullifiers in tree 0's nullifier tree");
    assert_eq!(pl.monitor(), (0, 0));
    pl.flush_all();
}

impl Pool {
    /// Upload a flow into a protocol-owned pool buffer leased by the relayer (D-V10): init_pool_buffer, lease
    /// (bond 0.01 SOL, 150 slots), every chunk, fragment and phase-2 part under the lease. Returns (buffer, lease
    /// record, leased receipts).
    fn p2_upload_leased(&mut self, fl: &Flow) -> (Address, Address, Vec<Address>) {
        let buf = Keypair::new();
        let bk = buf.pubkey();
        let auth = self.payer.insecure_clone();
        let rel = self.relayer.insecure_clone();
        let r = self.rent(BUFFER_BYTES);
        let rec = Address::find_program_address(&[b"p01v2-lease", bk.as_ref()], &verifier_id()).0;
        let ixs = vec![
            ix_create(&auth.pubkey(), &bk, r, BUFFER_BYTES as u64, &verifier_id()),
            Instruction {
                program_id: verifier_id(),
                accounts: vec![
                    AccountMeta::new(auth.pubkey(), true),
                    AccountMeta::new(bk, true),
                    AccountMeta::new(rec, false),
                    AccountMeta::new_readonly(system_id(), false),
                ],
                data: disc("init_pool_buffer").to_vec(),
            },
        ];
        self.must(&ixs, &[&buf], "init pool buffer");
        let lrc: Vec<Address> = (0..NUM_RECEIPTS as u8)
            .map(|fr| Address::find_program_address(&[b"p01v2-lrcpt", bk.as_ref(), &1u64.to_le_bytes(), &[fr]], &verifier_id()).0)
            .collect();
        let mut acc = vec![
            AccountMeta::new(rel.pubkey(), true),
            AccountMeta::new(bk, false),
            AccountMeta::new(rec, false),
            AccountMeta::new_readonly(system_id(), false),
        ];
        acc.extend(lrc.iter().map(|a| AccountMeta::new(*a, false)));
        let mut data = disc("lease").to_vec();
        data.extend_from_slice(&10_000_000u64.to_le_bytes());
        data.extend_from_slice(&150u64.to_le_bytes());
        self.must(&[Instruction { program_id: verifier_id(), accounts: acc, data }], &[&rel], "lease");
        for c in 0..NUM_CHUNKS {
            let (a, b) = chunk_range::<S>(c);
            let mut data = disc("write_chunk").to_vec();
            data.push(c as u8);
            data.extend_from_slice(&((b - a) as u32).to_le_bytes());
            data.extend_from_slice(&fl.payload[a..b]);
            let accounts = vec![AccountMeta::new(rel.pubkey(), true), AccountMeta::new(bk, false), AccountMeta::new_readonly(rec, false)];
            self.must(&[Instruction { program_id: verifier_id(), accounts, data }], &[&rel], "write_chunk (leased)");
        }
        for fr in 0..NUM_FRAGMENTS {
            let mut data = disc("verify_fragment").to_vec();
            data.extend_from_slice(&fl.digest);
            data.push(fr as u8);
            let accounts = vec![
                AccountMeta::new(self.payer.pubkey(), true),
                AccountMeta::new_readonly(bk, false),
                AccountMeta::new(lrc[fr], false),
                AccountMeta::new_readonly(rec, false),
            ];
            self.must(&[Instruction { program_id: verifier_id(), accounts, data }], &[], "verify_fragment (leased)");
        }
        for part in 0..NUM_PARTS {
            let mut data = disc("verify_phase2_part").to_vec();
            for v in &fl.pi {
                data.extend_from_slice(&v.to_le_bytes());
            }
            data.extend_from_slice(&rel.pubkey().to_bytes());
            data.push(part as u8);
            let accounts = vec![
                AccountMeta::new(rel.pubkey(), true),
                AccountMeta::new_readonly(bk, false),
                AccountMeta::new(lrc[NUM_FRAGMENTS + part], false),
                AccountMeta::new_readonly(rec, false),
            ];
            self.must(&[Instruction { program_id: verifier_id(), accounts, data }], &[&rel], "verify_phase2_part (leased)");
        }
        (bk, rec, lrc)
    }
}

/// A VJS through a leased pool buffer (D-V10, WP10c): the CPI takes the leased receipts and the lease record, the
/// two reservations follow the lease record; the flow lands, the lease is released (bond back to the lessee) and
/// the buffer stays for the next flow.
#[test]
fn edges_leased_buffer_flow() {
    let mut pl = fresh_pool();
    let p = vp::launch_params();
    let al = depositor(&mut pl);
    let (sk, _) = vjs::key("p2-lease");
    let mut n = deposit_note("p2-lease-1sol", &sk, DOOR_1SOL, 0);
    let (_, q, _) = pl.deposit(&al, DOOR_1SOL, x_of(&n, &sk)).unwrap();
    n.idx = q as u32;
    pl.flush_all();
    pl.warp(pl.slot + 1);
    let (_, row0) = pl.checkpoint();
    pl.warp(pl.row(row0).2 + 5);
    let v = DOOR_1SOL - p[vp::P_F];
    let w = Witness { sk, inputs: [n, vjs::dummy_input("p2-lease-d")], outputs: [vjs::output("p2-lease-a", v - 250_000_000, 0), vjs::output("p2-lease-b", 250_000_000, 0)], delta: 0 };
    let fl = pl.prove("p2-lease", w, row0, 0, Address::default());
    let (bk, rec, lrc) = pl.p2_upload_leased(&fl);
    let rel = pl.relayer.insecure_clone();
    pl.stage(&rel, &fl.pi, fl.row, 0, &fl.nfs);
    let mut ix = pl.vjs_ix(&rel.pubkey(), 0, &Address::default(), &bk, &rel.pubkey());
    // accounts[0] is the signer: remaining account i is accounts[i + 1]; the receipts are the leased ones, the
    // lease record follows them, then the two reservations
    let at = 1 + 17;
    let resv: Vec<AccountMeta> = ix.accounts[at + NUM_RECEIPTS..].to_vec();
    assert_eq!(resv.len(), 2);
    ix.accounts.truncate(at);
    ix.accounts.extend(lrc.iter().map(|a| AccountMeta::new(*a, false)));
    ix.accounts.push(AccountMeta::new(rec, false));
    ix.accounts.extend(resv);
    let rel_before = pl.bal(&rel.pubkey());
    match pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel) {
        Ok(_) => {}
        Err(e) => panic!("leased vjs: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(14)..]),
    }
    pl.nfm[0].insert_pair(&fl.nfs[0], &fl.nfs[1]);
    let cur = pl.cur_tree() as usize;
    pl.leaves[cur].push([f(fl.pi[12]), f(fl.pi[13]), f(fl.pi[14]), f(fl.pi[15])]);
    pl.leaves[cur].push([f(fl.pi[16]), f(fl.pi[17]), f(fl.pi[18]), f(fl.pi[19])]);
    assert!(pl.bal(&rel.pubkey()) > rel_before + 10_000_000 - 10_000, "the lease bond (and the receipts' rent) back to the lessee");
    assert!(lrc.iter().all(|a| pl.bal(a) == 0), "the leased receipts closed");
    assert_eq!(pl.svm.get_account(&bk).unwrap().owner, verifier_id(), "the pool buffer stays");
    assert_eq!(rd(&pl.data(&pl.nfts[0]), nft::N_NEXT), 3);
    assert_eq!(pl.monitor(), (0, 0));
    pl.flush_all();
}

// ============================================================================ no proof (continued)

/// A pool with one 1 SOL deposit flushed and checkpointed (launch parameters, P_CUPRICE = `cu_price`), a
/// verifier-owned account of the buffer's size holding two records, and a statement that passes every check of
/// vp_vjs up to the CPI: (pool, submitter, public inputs, row, buffer).
fn p2_cpi_probe_pool(cu_price: u64) -> (Pool, Keypair, [u64; 40], u64, Address) {
    let mut pl = Pool::new();
    let mut params = vp::launch_params();
    params[vp::P_CUPRICE] = cu_price;
    pl.init_era(params);
    pl.open_tree(0).unwrap();
    pl.open_tree(1).unwrap();
    let who = depositor(&mut pl);
    pl.deposit(&who, DOOR_1SOL, [1, 2, 3, 4]).unwrap();
    pl.flush_all();
    pl.warp(pl.slot + 1);
    let (_, row) = pl.checkpoint();
    let (_, count, slot, root) = pl.row(row);
    pl.warp(slot + 5);
    let recs = records("p2-cpi-probe");
    let buf = Address::new_unique();
    let mut d = vec![0u8; vp::BUF_SIZE];
    d[vp::BUF_REC0..vp::BUF_REC0 + vp::REC_LEN].copy_from_slice(&recs[..vp::REC_LEN]);
    d[vp::BUF_REC1..vp::BUF_REC1 + vp::REC_LEN].copy_from_slice(&recs[vp::REC_LEN..]);
    let acc = Account { lamports: pl.rent(vp::BUF_SIZE), data: d, owner: verifier_id(), executable: false, rent_epoch: 0 };
    pl.svm.set_account(buf, acc).unwrap();
    let mut pi = [0u64; 40];
    pi[0..4].copy_from_slice(&P2Digest::from_bytes(&root).unwrap().limbs());
    pi[vp::ix::pi::NF1] = 1;
    pi[vp::ix::pi::NF2] = 2;
    pi[vp::ix::pi::CM1] = 3;
    pi[vp::ix::pi::CM2] = 4;
    pi[vp::ix::pi::A] = params[vp::P_ASSET];
    pi[vp::ix::pi::FEE] = params[vp::P_F];
    pi[vp::ix::pi::C_NOTE] = params[vp::P_CNOTE];
    pi[vp::ix::pi::B_DEP] = count;
    pi[vp::ix::pi::B_EXIT] = count;
    pi[vp::ix::pi::T_LO] = slot;
    pi[vp::ix::pi::T_HI] = slot + params[vp::P_W];
    let ext = vp::ix::ext_limbs(&pl.config().to_bytes(), &[0u8; 32], &recs[..vp::REC_LEN], &recs[vp::REC_LEN..], 0, 0);
    pi[vp::ix::pi::EXT..vp::ix::pi::EXT + 4].copy_from_slice(&ext);
    pi[vp::ix::pi::V_MIN] = params[vp::P_VMIN];
    (pl, who, pi, row, buf)
}

/// The compute-budget rule of vp_vjs (SD 7.3 step 9, compute_budget): exactly one SetComputeUnitLimit of exactly
/// 5 bytes naming the configured limit and, when the configured price is not 0, exactly one SetComputeUnitPrice of
/// exactly 9 bytes naming it; nothing else from the compute-budget program. Probed without a proof: an accepted
/// compute budget lets the statement through to the verifier's finalize (the buffer is no verified proof, the
/// CPI fails), a refused one stops at ComputeBudget (9133).
#[test]
fn edges_compute_budget_is_exact() {
    const COMPUTE: u32 = 9133;
    let cb = |tag: u8, v: &[u8], extra: &[u8]| {
        let mut d = vec![tag];
        d.extend_from_slice(v);
        d.extend_from_slice(extra);
        Instruction { program_id: cb_id(), accounts: vec![], data: d }
    };
    let limit = |extra: &[u8]| cb(2, &CU_LIMIT.to_le_bytes(), extra);
    let price = |p: u64, extra: &[u8]| cb(3, &p.to_le_bytes(), extra);
    let none = Address::default();

    // price 0 (launch)
    let (mut pl, who, pi, row, buf) = p2_cpi_probe_pool(0);
    let at_cpi = pl.p2_probe_with(&who, &pi, row, &none, &buf, &[limit(&[])]);
    // through the rule, the nullifier insert and the placement, the statement reaches the verifier's finalize, which
    // refuses the account as no proof buffer (BadAccount, 6000): the whole transaction is reverted
    assert_eq!(at_cpi, Some(6000), "the exact limit alone passes the rule");
    let cases: Vec<(&str, Vec<Instruction>, Option<u32>)> = vec![
        ("the limit with a trailing byte (6 bytes)", vec![limit(&[0])], Some(COMPUTE)),
        ("no limit", vec![], Some(COMPUTE)),
        // a second compute-budget instruction of one kind is refused by the runtime itself (DuplicateInstruction)
        ("the limit twice", vec![limit(&[]), limit(&[])], Some(NOT_CUSTOM)),
        ("another limit", vec![cb(2, &1_399_999u32.to_le_bytes(), &[])], Some(COMPUTE)),
        ("a price of 0 when the price is 0", vec![limit(&[]), price(0, &[])], Some(COMPUTE)),
        ("the limit as the exact 5 bytes again", vec![limit(&[])], at_cpi),
    ];
    for (what, pre, want) in cases {
        assert_eq!(pl.p2_probe_with(&who, &pi, row, &none, &buf, &pre), want, "price 0: {what}");
    }

    // price 1,000 micro-lamports per CU
    let (mut pl, who, pi, row, buf) = p2_cpi_probe_pool(1_000);
    let cases: Vec<(&str, Vec<Instruction>, Option<u32>)> = vec![
        ("the limit and the exact price (9 bytes)", vec![limit(&[]), price(1_000, &[])], at_cpi),
        ("the price first", vec![price(1_000, &[]), limit(&[])], at_cpi),
        ("the price with a trailing byte (10 bytes)", vec![limit(&[]), price(1_000, &[0])], Some(COMPUTE)),
        ("no price", vec![limit(&[])], Some(COMPUTE)),
        ("another price", vec![limit(&[]), price(999, &[])], Some(COMPUTE)),
        ("the price twice", vec![limit(&[]), price(1_000, &[]), price(1_000, &[])], Some(NOT_CUSTOM)),
    ];
    for (what, pre, want) in cases {
        assert_eq!(pl.p2_probe_with(&who, &pi, row, &none, &buf, &pre), want, "price 1,000: {what}");
    }
}

/// The migration counters (mig_append and sweep_migrate, SD 7.4): every sweep counts toward the epoch's migration
/// total and the v1 inflow; within an epoch the total accumulates and the cap holds against it; the next epoch
/// starts it again. A sweep that leaves exactly the empty-account rent at the PDA leaves it there (no dust to the
/// pot).
#[test]
fn edges_sweep_counters_and_rent_left() {
    let mut pl = fresh_pool();
    let era = pl.era;
    let p = vp::launch_params();
    let who = depositor(&mut pl);
    let payer = pl.payer.pubkey();
    let cfg = pl.config();
    let unit = 99_500_000u64; // the smallest sweep (the 0.1 SOL v1 payout)
    let fund = |pl: &mut Pool, x: [u64; 4], l: u64| {
        let ix = ix_transfer(&payer, &mig_pda(era, &x), l);
        pl.must(&[ix], &[], "fund a migration PDA");
    };
    let sweep = |pl: &mut Pool, x: [u64; 4]| {
        let seq = pl.qtail();
        let ix = pl.sweep_ix(&who.pubkey(), era, x);
        pl.must(&[ix], &[&who], "sweep");
        pl.take_mig_leaf(seq, unit, x);
    };
    let counters = |pl: &Pool| {
        let c = pl.data(&cfg);
        (rd(&c, vp::C_MIG_EPOCH), rd(&c, vp::C_MIG_IN), rd(&c, vp::C_V1_INFLOW))
    };
    let epoch = pl.slot / p[vp::P_E];
    for k in 1..=3u64 {
        fund(&mut pl, [70 + k, 0, 0, 0], unit);
        sweep(&mut pl, [70 + k, 0, 0, 0]);
        assert_eq!(counters(&pl), (epoch, k * unit, k * unit), "after sweep {k}");
    }
    // the cap against the accumulated total: room for one more unit less one lamport
    let mig_off = vp::C_P + 8 * vp::P_MIGCAP;
    pl.patch(&cfg, |d| d[mig_off..mig_off + 8].copy_from_slice(&(4 * unit - 1).to_le_bytes()));
    let x4 = [74, 0, 0, 0];
    fund(&mut pl, x4, unit);
    let ix = pl.sweep_ix(&who.pubkey(), era, x4);
    pl.refused(&[ix], &[&who], MIG_CAP, "a sweep past the epoch's migration cap");
    // the next epoch starts the total again
    pl.warp((epoch + 1) * p[vp::P_E]);
    sweep(&mut pl, x4);
    assert_eq!(counters(&pl), (epoch + 1, unit, 4 * unit), "the first sweep of the next epoch");
    // exactly the empty-account rent left over: it stays at the PDA, the pot's surplus unchanged
    let x5 = [75, 0, 0, 0];
    fund(&mut pl, x5, unit + vp::RENT_EMPTY);
    let surplus = rd(&pl.data(&pl.pot()), vp::POT_SURPLUS);
    sweep(&mut pl, x5);
    assert_eq!(pl.bal(&mig_pda(era, &x5)), vp::RENT_EMPTY, "the rent stays at the PDA");
    assert_eq!(rd(&pl.data(&pl.pot()), vp::POT_SURPLUS), surplus, "no dust to the pot");
    assert_eq!(counters(&pl), (epoch + 1, 2 * unit, 5 * unit));
    pl.flush_all();
    assert_eq!(pl.monitor(), (0, 0));
}

/// The nullifier reservation's lifecycle (reserve.rs, WP10c): a live reservation refuses another payer (Reserved),
/// up to and at its expiry slot; after it, another payer takes it over (its new rent and bond in, the old bond to
/// the pot's surplus, the old rent back to the old payer, who must be the one named); its own payer renews an
/// expired one in place (a new bond in, the old bond to the pot); vp_expire_reservation refuses up to the expiry
/// slot and any other account than the payer, then sends the bond to the pot, the rest to the payer and closes
/// the account.
#[test]
fn edges_reservation_lifecycle() {
    const RESERVED: u32 = 9147;
    let mut pl = fresh_pool();
    let w = vp::launch_params()[vp::P_W];
    let (al, bo) = (depositor(&mut pl), depositor(&mut pl));
    let (cfg, pot, fp) = (pl.config(), pl.pot(), pl.payer.pubkey());
    let (n1, n2) = ([31u64, 0, 0, 0], [32u64, 0, 0, 0]);
    let (r1, r2) = (pl.res_pda(&vp::ix::nf_value(&n1)), pl.res_pda(&vp::ix::nf_value(&n2)));
    let reserve_ix = |who: &Address, prev: &Address| {
        let mut args = 0u64.to_le_bytes().to_vec();
        for v in n1.iter().chain(n2.iter()) {
            args.extend_from_slice(&v.to_le_bytes());
        }
        let rem = vec![
            AccountMeta::new_readonly(cfg, false),
            AccountMeta::new(pot, false),
            AccountMeta::new_readonly(system_id(), false),
            AccountMeta::new(r1, false),
            AccountMeta::new(r2, false),
            AccountMeta::new(*prev, false),
            AccountMeta::new(*prev, false),
        ];
        vp_ix("vp_reserve", who, rem, &args)
    };
    let expire_ix = |r: &Address, payer: &Address| {
        let rem = vec![AccountMeta::new_readonly(cfg, false), AccountMeta::new(pot, false), AccountMeta::new(*r, false), AccountMeta::new(*payer, false)];
        vp_ix("vp_expire_reservation", &fp, rem, &[])
    };
    let (rent, bond) = (pl.rent(vp::RES_SIZE), vp::RES_BOND_LAMPORTS);
    let surplus = |pl: &Pool| rd(&pl.data(&pot), vp::POT_SURPLUS);
    let state = |pl: &Pool, r: &Address| {
        let d = pl.data(r);
        let payer = Address::from(<[u8; 32]>::try_from(&d[vp::R_PAYER..vp::R_PAYER + 32]).unwrap());
        (pl.bal(r), payer, rd(&d, vp::R_EXPIRY), rd(&d, vp::R_BOND))
    };
    let (a, b) = (al.pubkey(), bo.pubkey());

    // al reserves both nullifiers: rent and bond each
    let a0 = pl.bal(&a);
    pl.must(&[reserve_ix(&a, &a)], &[&al], "al reserves");
    let exp1 = pl.slot + w;
    for r in [r1, r2] {
        assert_eq!(state(&pl, &r), (rent + bond, a, exp1, bond), "al's reservation");
    }
    assert_eq!(a0 - pl.bal(&a), 2 * (rent + bond));
    // live, then at the expiry slot: bo refused (Reserved), expire refused
    pl.refused(&[reserve_ix(&b, &a)], &[&bo], RESERVED, "a live reservation");
    pl.warp(exp1);
    pl.refused(&[reserve_ix(&b, &a)], &[&bo], RESERVED, "a reservation at its expiry slot");
    pl.refused(&[expire_ix(&r1, &a)], &[], RESERVATION, "expire at the expiry slot");
    // after it: bo takes both over, naming al as the previous payer (anyone else: refused)
    pl.warp(exp1 + 1);
    pl.refused(&[reserve_ix(&b, &b)], &[&bo], RESERVATION, "a takeover naming another previous payer");
    let (a1, b1, s1, p1) = (pl.bal(&a), pl.bal(&b), surplus(&pl), pl.bal(&pot));
    pl.must(&[reserve_ix(&b, &a)], &[&bo], "bo takes over");
    let exp2 = exp1 + 1 + w;
    for r in [r1, r2] {
        assert_eq!(state(&pl, &r), (rent + bond, b, exp2, bond), "bo's reservation");
    }
    assert_eq!(b1 - pl.bal(&b), 2 * (rent + bond), "bo pays a rent and a bond each");
    assert_eq!(pl.bal(&a) - a1, 2 * rent, "al's rents back");
    assert_eq!((surplus(&pl) - s1, pl.bal(&pot) - p1), (2 * bond, 2 * bond), "al's bonds to the pot's surplus");
    // bo renews its own expired reservations in place: a new bond each, the old ones to the pot
    pl.warp(exp2 + 1);
    let (b2, s2) = (pl.bal(&b), surplus(&pl));
    pl.must(&[reserve_ix(&b, &b)], &[&bo], "bo renews");
    let exp3 = exp2 + 1 + w;
    for r in [r1, r2] {
        assert_eq!(state(&pl, &r), (rent + bond, b, exp3, bond), "bo's renewed reservation");
    }
    assert_eq!(b2 - pl.bal(&b), 2 * bond, "a new bond only");
    assert_eq!(surplus(&pl) - s2, 2 * bond);
    // expire: refused at the expiry slot and to another account than the payer, then closed
    pl.warp(exp3);
    pl.refused(&[expire_ix(&r1, &b)], &[], RESERVATION, "expire at the expiry slot");
    pl.warp(exp3 + 1);
    pl.refused(&[expire_ix(&r1, &a)], &[], RESERVATION, "expire paying another account than the payer");
    let (b3, s3) = (pl.bal(&b), surplus(&pl));
    pl.must(&[expire_ix(&r1, &b)], &[], "expire");
    assert_eq!(pl.bal(&r1), 0, "the reservation is closed");
    assert!(pl.data(&r1).is_empty());
    assert_eq!(pl.bal(&b) - b3, rent, "its rent to its payer");
    assert_eq!(surplus(&pl) - s3, bond, "its bond to the pot's surplus");
    assert_eq!(state(&pl, &r2), (rent + bond, b, exp3, bond), "the other reservation untouched");
    assert_eq!(pl.monitor(), (0, 0));
}

/// The nullifier tree's account layout (nft.rs) as clients create the account and the deployed trees hold it: a
/// changelog entry of 872 bytes (index, root, 26 path nodes), 256 of them after a 912-byte head, 224,144 bytes in
/// all; open_tree takes an account of exactly that size.
#[test]
fn edges_nullifier_tree_layout_is_frozen() {
    assert_eq!((nft::N_CL, nft::CL_ENTRY, nft::CL_CAP, nft::NFT_SIZE), (912, 8 + 32 + 32 * 26, 256, 224_144));
    let mut pl = Pool::new();
    pl.init_era(vp::launch_params());
    let (p, cfg) = (pl.payer.pubkey(), pl.config());
    for (size, ok) in [(224_136usize, false), (224_152, false), (224_144, true)] {
        let n = Keypair::new();
        let ix = ix_create(&p, &n.pubkey(), pl.rent(size), size as u64, &pool_id());
        pl.must(&[ix], &[&n], "create a nullifier tree account");
        let ix = pl.p2_open_tree_ix(0, 0, &cfg, &n.pubkey());
        if ok {
            pl.must(&[ix], &[], "open_tree on 224,144 bytes");
        } else {
            pl.refused(&[ix], &[], code::OPEN_TREE, &format!("open_tree on {size} bytes"));
        }
    }
}
