//! [WP8 repair 2026-10-04] Claims with the D-V13 switch on (founder decision
//! 2026-10-04 point 1), SD 12.4 "Claims" with real proofs.

use super::*;

pub const CLAIM_SIG: u32 = 9146;
const ED25519: &str = "Ed25519SigVerify111111111111111111111111111";

/// PK: an Ed25519 key as 5 LE limbs, 4 of 56 bits and a top limb of 32 bits (SD 3).
pub fn pk_felts(a: &Address) -> [Felt; 5] {
    let b = a.to_bytes();
    core::array::from_fn(|i| {
        let n = if i < 4 { 7 } else { 4 };
        let mut w = [0u8; 8];
        w[..n].copy_from_slice(&b[7 * i..7 * i + n]);
        f(u64::from_le_bytes(w))
    })
}

/// The Ed25519 precompile instruction: one signature, its key and message inside it.
pub fn ed_ix(key: &Address, sig: &[u8], msg: &[u8]) -> Instruction {
    let mut d = vec![1u8, 0];
    for v in [48u16, u16::MAX, 16, u16::MAX, 112, msg.len() as u16, u16::MAX] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    d.extend_from_slice(key.as_ref());
    d.extend_from_slice(sig);
    d.extend_from_slice(msg);
    Instruction { program_id: Address::from_str(ED25519).unwrap(), accounts: vec![], data: d }
}
pub fn ed_sign(kp: &Keypair, msg: &[u8]) -> Instruction {
    let sig = kp.sign_message(msg);
    ed_ix(&kp.pubkey(), sig.as_ref(), msg)
}

/// The Ed25519 precompile's check, on the host: litesvm without its "precompiles"
/// feature (openssl, not buildable here) runs no precompile, so the harness verifies
/// every Ed25519 instruction before sending (verify_strict; each offset in the
/// instruction it names, u16::MAX = itself, as the precompile reads them) and a
/// no-op stand-in runs at the precompile's address. Error codes as the
/// precompile's: 0 key, 2 signature, 3 offsets, 4 size.
pub fn host_ed25519(ixs: &[Instruction]) -> Result<(), (u8, u32)> {
    let ed = Address::from_str(ED25519).unwrap();
    for (i, ix) in ixs.iter().enumerate() {
        if ix.program_id != ed {
            continue;
        }
        let (d, e) = (&ix.data, |c: u32| (i as u8, c));
        if d.len() < 2 {
            return Err(e(4));
        }
        for s in 0..d[0] as usize {
            let o = 2 + 14 * s;
            if d.len() < o + 14 {
                return Err(e(4));
            }
            let u = |k: usize| u16::from_le_bytes([d[o + k], d[o + k + 1]]) as usize;
            let at = |ix_k: usize, off: usize, n: usize| -> Option<&[u8]> {
                let src: &[u8] = if ix_k == u16::MAX as usize { d } else { &ixs.get(ix_k)?.data };
                src.get(off..off + n)
            };
            let (sg, k, m) = (at(u(2), u(0), 64), at(u(6), u(4), 32), at(u(12), u(8), u(10)));
            let (Some(sg), Some(k), Some(m)) = (sg, k, m) else {
                return Err(e(3));
            };
            let key = ed25519_dalek::VerifyingKey::from_bytes(k.try_into().unwrap()).map_err(|_| e(0))?;
            let sig = ed25519_dalek::Signature::from_bytes(sg.try_into().unwrap());
            key.verify_strict(m, &sig).map_err(|_| e(2))?;
        }
    }
    Ok(())
}

/// An address-bound claim note (okind 1) of value v for pk, refund owner o_ref,
/// expiry t_exp: the output and the input that spends it by the claim branch.
fn claim_output(tag: &str, v: u64, pk: [Felt; 5], o_ref: D4, t_exp: u64) -> (Output, Input) {
    let mut r = vjs::Felts::new(&format!("claim-{tag}"));
    let psi: [Felt; 8] = r.arr();
    let rr: [Felt; 8] = r.arr();
    let o = native::claim_owner(&pk, &o_ref, f(t_exp));
    let out = Output { v, okind: 1, o, psi, r: rr };
    let inp = Input {
        v,
        kind: 0,
        okind: 1,
        rb: 0,
        d: f(3),
        beta: r.arr(),
        pk,
        o_ref,
        t_exp: f(t_exp),
        rho: [Felt::ZERO; 4],
        psi,
        r: rr,
        s: rr,
        idx: 0,
        siblings: [[Felt::ZERO; 4]; 22],
    };
    (out, inp)
}

const ALT_PROGRAM: &str = "AddressLookupTab1e1111111111111111111111111";

impl Pool {
    /// An active address lookup table with no authority holding `addrs` (56-byte
    /// meta: ProgramState::LookupTable, deactivation slot u64::MAX, extended at 0).
    fn lookup_table(&mut self, addrs: &[Address]) -> Address {
        let mut d = vec![0u8; 56];
        d[0] = 1;
        d[4..12].copy_from_slice(&u64::MAX.to_le_bytes());
        for a in addrs {
            d.extend_from_slice(a.as_ref());
        }
        let key = Address::new_unique();
        let acc = Account { lamports: self.rent(d.len()), data: d, owner: Address::from_str(ALT_PROGRAM).unwrap(), executable: false, rent_epoch: 0 };
        self.svm.set_account(key, acc).unwrap();
        key
    }
    /// The pool's static accounts of a vjs on tree g (the relayer's lookup table).
    fn static_accounts(&self, g: u64) -> Vec<Address> {
        let cur = self.cur_tree();
        vec![
            self.config(),
            self.vault(),
            self.pot(),
            self.queue,
            self.cpt,
            self.acc(),
            tree_pda(self.era, g),
            self.nfts[g as usize],
            tree_pda(self.era, cur + 1),
            sysvar_ixs(),
            verifier_id(),
            consumer(),
        ]
    }
    /// Stage and submit as a v0 transaction through a lookup table of the static
    /// accounts; returns (sent, the same instructions' legacy size).
    fn submit_v0(&mut self, fl: &Flow, buffer: &Address, recipient: &Address, pre: &[Instruction]) -> Result<(Sent, usize), Failed> {
        use solana_message::{v0, AddressLookupTableAccount, VersionedMessage};
        use solana_transaction::versioned::VersionedTransaction;
        let rel = self.relayer.insecure_clone();
        let g = fl.pi[38];
        self.stage(&rel, &fl.pi, fl.row, g, &fl.nfs);
        let mut all = vec![ix_cu(CU_LIMIT)];
        all.extend_from_slice(pre);
        all.push(self.vjs_ix(&rel.pubkey(), g, recipient, buffer, &rel.pubkey()));
        if let Err((i, c)) = host_ed25519(&all) {
            return Err(Failed { err: TransactionError::InstructionError(i, InstructionError::Custom(c)), logs: vec![] });
        }
        let legacy = 1 + 64 + Message::new(&all, Some(&rel.pubkey())).serialize().len();
        let addrs = self.static_accounts(g);
        let alt = self.lookup_table(&addrs);
        self.svm.expire_blockhash();
        let table = AddressLookupTableAccount { key: alt, addresses: addrs };
        let msg = v0::Message::try_compile(&rel.pubkey(), &all, &[table], self.svm.latest_blockhash()).unwrap();
        let looked: usize = msg.address_table_lookups.iter().map(|l| l.writable_indexes.len() + l.readonly_indexes.len()).sum();
        let accounts = msg.account_keys.len() + looked;
        let vm = VersionedMessage::V0(msg);
        let size = 1 + 64 + vm.serialize().len();
        let tx = VersionedTransaction::try_new(vm, &[&rel]).unwrap();
        match self.svm.send_transaction(tx) {
            Ok(m) => {
                self.nfm[g as usize].insert_pair(&fl.nfs[0], &fl.nfs[1]);
                let cur = self.cur_tree() as usize;
                let pi = &fl.pi;
                self.leaves[cur].push([f(pi[12]), f(pi[13]), f(pi[14]), f(pi[15])]);
                self.leaves[cur].push([f(pi[16]), f(pi[17]), f(pi[18]), f(pi[19])]);
                Ok((Sent { cu: m.compute_units_consumed, size, accounts, logs: m.logs }, legacy))
            }
            Err(e) => Err(Failed { err: e.err, logs: e.meta.logs }),
        }
    }
}

pub fn rho_of(pi: &[u64; 40], j: usize) -> D4 {
    let o = 4 + 4 * j;
    d4_of_bytes(&P2Digest::from_limbs(pi[o..o + 4].try_into().unwrap()).unwrap().to_bytes())
}

impl Pool {
    /// Warp to `slot` with unix_timestamp = 1,700,000,000 + slot x 0.4 s (Delta cases).
    fn tick(&mut self, slot: u64) {
        self.warp(slot);
        let mut c: solana_clock::Clock = self.svm.get_sysvar();
        c.unix_timestamp = 1_700_000_000 + (slot * 2 / 5) as i64;
        self.svm.set_sysvar(&c);
    }
    /// The program's B(g, e, Delta) (SD 7.2) recomputed on the host from the
    /// checkpoint table, for g = the row's tree.
    fn host_bound(&self, row: u64, k: u64, delta: u64) -> u64 {
        let t = self.data(&self.cpt);
        let rows = rd(&t, vp::CK_ROWS);
        let get = |r: u64| {
            let o = vp::CK_BASE + vp::CK_ROW * r as usize;
            let tree = u32::from_le_bytes(t[o..o + 4].try_into().unwrap()) as u64;
            let count = u32::from_le_bytes(t[o + 4..o + 8].try_into().unwrap()) as u64;
            (tree, count, rd(&t, o + 16) as i64, rd(&t, o + 24))
        };
        let (tree, count, ts, number) = get(row);
        let pe = (tree << 22) + count;
        let mut pc = 0u64;
        let mut n = number;
        while n > 0 {
            let (t2, c2, ts2, n2) = get((n - 1) % rows);
            if n2 != n {
                break;
            }
            if ts2 <= ts - delta as i64 {
                pc = (t2 << 22) + c2;
                break;
            }
            n -= 1;
        }
        pe.saturating_sub(k).min(pc).saturating_sub(tree << 22).min(count)
    }
    fn checkpoint_at(&mut self, slot: u64) -> u64 {
        self.flush_all();
        self.tick(slot);
        self.checkpoint().1
    }
}

/// Under a test configuration with the switch on, K = 2 and Delta_exit = 600 s: a
/// claim younger than Delta_exit, or followed by fewer than K leaves, is refused
/// (B_exit pinned because PK is not zero); a claim note of exactly V_min claimed
/// alone to the payee's address lands with v_out = V_exit only with the Ed25519
/// precompile instruction of PK over the statement digest; the same note into a
/// Styx note cannot be produced (C9); a claim after expiry and a refund before it
/// cannot be produced; the refund after expiry lands.
#[test]
fn value_pool_claims() {
    let mut pl = Pool::new();
    let ed = Address::from_str(ED25519).unwrap();
    let stand_in = std::fs::read(std::env::var("P01_CPI_CALLER_SO").expect("P01_CPI_CALLER_SO")).unwrap();
    pl.svm.add_program(ed, &stand_in).unwrap();
    let mut params = vp::launch_params();
    let (k, dexit) = (2u64, 600u64);
    params[vp::P_CLAIMS] = 1;
    params[vp::P_K] = k;
    params[vp::P_DEXIT] = dexit;
    pl.init_era(params);
    pl.open_tree(0).unwrap();
    pl.open_tree(1).unwrap();
    let (f_, vmin, vexit) = (params[vp::P_F], params[vp::P_VMIN], params[vp::P_VEXIT]);
    let s_start = pl.slot;
    pl.tick(s_start);
    let alice = depositor(&mut pl);
    let (sk_a, _) = vjs::key("wp8-claim-alice");
    let nk_a = native::nk(&sk_a);
    let (sk_b, _) = vjs::key("wp8-claim-bob");
    let bob = Keypair::new();
    let pk_b = pk_felts(&bob.pubkey());

    // alice's 1 SOL note (position 0), then K leaves after it
    let mut note = deposit_note("wp8-claim-1sol", &sk_a, DOOR_1SOL, 0);
    pl.deposit(&alice, DOOR_1SOL, x_of(&note, &sk_a)).unwrap();
    note.idx = 0;
    for i in 0..k {
        pl.deposit(&alice, 5_000_000, [900 + i, 0, 0, 0]).unwrap();
    }
    let row0 = pl.checkpoint_at(s_start + 10);
    let s0 = pl.row(row0).2;
    // planned rows: s1 = s0 + 760 (304 s), s2 = s1 + 1,520 (608 s), s3 = s2 + 760
    let (s1, s2) = (s0 + 760, s0 + 760 + 1_520);
    let s3 = s2 + 760;
    let t_exp1 = s0 + 100_000;
    // WP10c (point 51): the window W is now 3E (2,250); the second claim note keeps the same place in the timeline
    // as with W = 1,500: after row 2's t_hi, before row 3's, and before row 5's t_lo
    let w_extra = vp::launch_params()[vp::P_W] - 1_500;
    let t_exp2 = s3 + 1_000 + w_extra;

    // VJS A (PK = 0): alice creates two claim notes for bob's key, V_min with a far
    // expiry and the rest with an expiry inside row 3's window
    let mut rr = vjs::Felts::new("wp8-claim-ref");
    let d_ref = f(9);
    let beta_ref: [Felt; 12] = rr.arr();
    let o_ref = native::owner(&nk_a, d_ref, &beta_ref);
    let v2 = DOOR_1SOL - vmin - f_;
    let (out1, mut in1) = claim_output("c1", vmin, pk_b, o_ref, t_exp1);
    let (out2, mut in2) = claim_output("c2", v2, pk_b, o_ref, t_exp2);
    let wa = Witness { sk: sk_a, inputs: [note, vjs::dummy_input("wp8-cd0")], outputs: [out1, out2], delta: 0 };
    let bd0 = pl.host_bound(row0, k, 0);
    assert_eq!(bd0, 1, "B_dep at row 0 = P - K");
    pl.tick(s0 + 5);
    let fla = pl.prove_with("claim-create", wa, row0, 0, Address::default(), &|p| p.b_dep = bd0);
    pl.land(&fla, "claim notes created");
    in1.rho = rho_of(&fla.pi, 0);
    in1.idx = 3;
    in2.rho = rho_of(&fla.pi, 1);
    in2.idx = 4;

    let claim_w = |inp: Input, tag: &str| Witness {
        sk: sk_b,
        inputs: [inp, vjs::dummy_input(tag)],
        outputs: [vjs::output("cz0", 0, 0), vjs::output("cz1", 0, 0)],
        delta: 0,
    };
    let bob_addr = bob.pubkey();
    // the V_min claim with the pins of `row`, or with B_exit = the row's count
    let claim_flow = |pl: &Pool, row: u64, tag: &str, pin_exit: bool| -> (bool, Option<Flow>) {
        let (bd, be, cnt) = (pl.host_bound(row, k, 0), pl.host_bound(row, k, dexit), pl.row(row).1);
        let edit = move |p: &mut Public| {
            p.pk = pk_b;
            p.b_dep = bd;
            p.b_exit = if pin_exit { be } else { cnt };
        };
        let ok = pl.producible_with(claim_w(in1, "cd1"), row, vexit, &edit);
        let fl = ok.then(|| pl.prove_with(tag, claim_w(in1, "cd1"), row, vexit, bob_addr, &edit));
        (ok, fl)
    };
    let refuse = |pl: &mut Pool, fl: &Flow, pre: Vec<Instruction>, want: u32, what: &str| {
        let buf = pl.upload(fl, None);
        let e = pl.submit_with(fl, &buf, &fl.pi.clone(), &bob_addr, &pre).err().unwrap_or_else(|| panic!("{what}: accepted"));
        assert_eq!(e.code(), Some(want), "{what}: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(6)..]);
    };

    // row 1 (304 s later): no checkpoint is Delta_exit old, B_exit = 0
    let row1 = pl.checkpoint_at(s1);
    assert_eq!(pl.host_bound(row1, k, dexit), 0, "B_exit at row 1");
    pl.tick(s1 + 5);
    assert!(!claim_flow(&pl, row1, "claim-young-pinned", true).0, "a claim younger than Delta_exit, pinned B_exit: no proof");
    let fl = claim_flow(&pl, row1, "claim-young", false).1.expect("producible with B_exit = count");
    let sig = ed_sign(&bob, &fl.digest);
    refuse(&mut pl, &fl, vec![sig], code::BOUND, "claim younger than Delta_exit");

    // row 2 (608 s after row 1): Delta_exit met by row 1, but no leaf follows the claim
    // notes (positions 3 and 4 of 5): B_exit = 5 - K = 3
    let row2 = pl.checkpoint_at(s2);
    assert_eq!(pl.host_bound(row2, k, dexit), 3, "B_exit at row 2");
    pl.tick(s2 + 5);
    assert!(!claim_flow(&pl, row2, "claim-fewk-pinned", true).0, "a claim followed by fewer than K leaves, pinned B_exit: no proof");
    let fl = claim_flow(&pl, row2, "claim-fewk", false).1.expect("producible with B_exit = count");
    let sig = ed_sign(&bob, &fl.digest);
    refuse(&mut pl, &fl, vec![sig], code::BOUND, "claim followed by fewer than K leaves");
    // a claim with v_out = 0 (the second note into a Styx note of bob) is pinned too:
    // PK not zero is enough (SD 7.3 step 3)
    {
        let (out_b, _) = owned_output("bob-styx-2", &sk_b, v2 - f_);
        let w = Witness { sk: sk_b, inputs: [in2, vjs::dummy_input("cd5")], outputs: [out_b, vjs::output("cz6", 0, 0)], delta: 0 };
        let (bd, cnt) = (pl.host_bound(row2, k, 0), pl.row(row2).1);
        let fl = pl.prove_with("claim-internal-young", w, row2, 0, Address::default(), &move |p| {
            p.pk = pk_b;
            p.b_dep = bd;
            p.b_exit = cnt;
        });
        let buf = pl.upload(&fl, None);
        let e = pl.submit_with(&fl, &buf, &fl.pi.clone(), &Address::default(), &[ed_sign(&bob, &fl.digest)]).err().expect("internal claim with B_exit = count");
        assert_eq!(e.code(), Some(code::BOUND), "a claim with v_out = 0 under B_exit = count");
    }

    // K more leaves; row 3: B_exit = 5, both claim notes mature
    for i in 0..k {
        pl.deposit(&alice, 5_000_000, [910 + i, 0, 0, 0]).unwrap();
    }
    let row3 = pl.checkpoint_at(s3);
    assert_eq!(pl.host_bound(row3, k, dexit), 5, "B_exit at row 3");
    pl.tick(s3 + 5);
    let (bd3, be3) = (pl.host_bound(row3, k, 0), pl.host_bound(row3, k, dexit));
    let pins3 = move |p: &mut Public| {
        p.pk = pk_b;
        p.b_dep = bd3;
        p.b_exit = be3;
    };
    // the V_min note claimed alone into a Styx note (V_min - F < V_min): C9, no proof
    let (out_s, _) = owned_output("bob-styx", &sk_b, vmin - f_);
    let ws = Witness { sk: sk_b, inputs: [in1, vjs::dummy_input("cd2")], outputs: [out_s, vjs::output("cz2", 0, 0)], delta: 0 };
    assert!(!pl.producible_with(ws, row3, 0, &pins3), "the V_min claim note into a Styx note (C9)");
    let (ok, fl) = claim_flow(&pl, row3, "claim-vmin", true);
    assert!(ok, "the mature V_min claim is producible");
    let fl = fl.unwrap();
    let mallory = Keypair::new();
    let mut other = fl.digest;
    other[0] ^= 1;
    refuse(&mut pl, &fl, vec![], CLAIM_SIG, "claim without the precompile instruction");
    refuse(&mut pl, &fl, vec![ed_sign(&mallory, &fl.digest)], CLAIM_SIG, "signature of another key over the digest");
    refuse(&mut pl, &fl, vec![ed_sign(&bob, &other)], CLAIM_SIG, "signature of PK over another digest");
    {
        let forged = ed_ix(&bob_addr, mallory.sign_message(&fl.digest).as_ref(), &fl.digest);
        let buf = pl.upload(&fl, None);
        assert!(pl.submit_with(&fl, &buf, &fl.pi.clone(), &bob_addr, &[forged]).is_err(), "PK with another key's signature: the precompile refuses");
    }
    // offsets into another instruction: the precompile checks mallory's signature on
    // mallory's key and message held by instruction 2 (an Ed25519 instruction with no
    // signature), while the precompile's own data carries PK and the digest at the same
    // offsets: refused (the pool reads key and message only where the precompile does)
    {
        let mut x = vec![0u8; 112];
        let m_msg = [7u8; 32];
        x.extend_from_slice(mallory.pubkey().as_ref());
        x.extend_from_slice(&m_msg);
        let x_ix = Instruction { program_id: Address::from_str(ED25519).unwrap(), accounts: vec![], data: x };
        let mut a = vec![1u8, 0];
        for v in [48u16, u16::MAX, 112, 2, 144, 32, 2] {
            a.extend_from_slice(&v.to_le_bytes());
        }
        a.resize(48, 0);
        a.extend_from_slice(mallory.sign_message(&m_msg).as_ref());
        a.extend_from_slice(bob_addr.as_ref());
        a.extend_from_slice(&fl.digest);
        let a_ix = Instruction { program_id: Address::from_str(ED25519).unwrap(), accounts: vec![], data: a };
        assert!(host_ed25519(&[ix_cu(CU_LIMIT), a_ix.clone(), x_ix.clone()]).is_ok(), "the precompile accepts the cross-instruction signature");
        refuse(&mut pl, &fl, vec![a_ix, x_ix], CLAIM_SIG, "PK and digest in the precompile's data, signature checked on another instruction's key and message");
    }
    // [T1 pool pass 2, 2026-11-04] the precompile instruction's own message with PK's key bytes, the signature and
    // the key it is checked on taken from instruction 2, where mallory signed the digest: the precompile accepts
    // mallory's signature, so the pool must not read the key from anywhere but where the precompile does (every
    // offset in the instruction itself): refused
    {
        let x_ix = ed_sign(&mallory, &fl.digest);
        let mut a = vec![1u8, 0];
        for v in [48u16, 2, 16, 2, 112, 32, u16::MAX] {
            a.extend_from_slice(&v.to_le_bytes());
        }
        a.extend_from_slice(bob_addr.as_ref());
        a.extend_from_slice(&[0u8; 64]);
        a.extend_from_slice(&fl.digest);
        let a_ix = Instruction { program_id: ed, accounts: vec![], data: a };
        assert!(host_ed25519(&[ix_cu(CU_LIMIT), a_ix.clone(), x_ix.clone()]).is_ok(), "the precompile accepts mallory's signature over the digest");
        refuse(&mut pl, &fl, vec![a_ix, x_ix], CLAIM_SIG, "PK and digest here, the signature and its key in another instruction");
    }
    // two signatures in one precompile instruction, the first PK's over the digest with all its offsets inside the
    // instruction: refused (one signature per instruction: the rule reads only the first entry's offsets)
    {
        let other_msg = [9u8; 32];
        let mut a = vec![2u8, 0];
        for v in [62u16, u16::MAX, 30, u16::MAX, 126, 32, u16::MAX, 190, u16::MAX, 158, u16::MAX, 254, 32, u16::MAX] {
            a.extend_from_slice(&v.to_le_bytes());
        }
        a.extend_from_slice(bob_addr.as_ref());
        a.extend_from_slice(bob.sign_message(&fl.digest).as_ref());
        a.extend_from_slice(&fl.digest);
        a.extend_from_slice(mallory.pubkey().as_ref());
        a.extend_from_slice(mallory.sign_message(&other_msg).as_ref());
        a.extend_from_slice(&other_msg);
        assert_eq!(a.len(), 286);
        let a_ix = Instruction { program_id: ed, accounts: vec![], data: a };
        assert!(host_ed25519(&[ix_cu(CU_LIMIT), a_ix.clone()]).is_ok(), "the precompile accepts both signatures");
        refuse(&mut pl, &fl, vec![a_ix], CLAIM_SIG, "PK's signature as the first of two in one instruction");
    }
    // the message first in the instruction (offset 16, below 32), mallory's key and signature: refused as ClaimSig
    // (the key is not PK), the bounds arithmetic on a small message offset neither wraps nor faults
    {
        let mut a = vec![1u8, 0];
        for v in [80u16, u16::MAX, 48, u16::MAX, 16, 32, u16::MAX] {
            a.extend_from_slice(&v.to_le_bytes());
        }
        a.extend_from_slice(&fl.digest);
        a.extend_from_slice(mallory.pubkey().as_ref());
        a.extend_from_slice(mallory.sign_message(&fl.digest).as_ref());
        let a_ix = Instruction { program_id: ed, accounts: vec![], data: a };
        assert!(host_ed25519(&[ix_cu(CU_LIMIT), a_ix.clone()]).is_ok(), "the precompile accepts the message-first layout");
        refuse(&mut pl, &fl, vec![a_ix], CLAIM_SIG, "message at offset 16, another key");
    }
    // the switch off (patched): the same claim refused by PK
    let cfg = pl.config();
    let sw = vp::C_P + 8 * vp::P_CLAIMS;
    pl.patch(&cfg, |d| d[sw..sw + 8].copy_from_slice(&0u64.to_le_bytes()));
    refuse(&mut pl, &fl, vec![ed_sign(&bob, &fl.digest)], code::PK, "claim with the switch off");
    pl.patch(&cfg, |d| d[sw..sw + 8].copy_from_slice(&1u64.to_le_bytes()));
    // accepted: v_out = V_exit to bob's address
    let buf = pl.upload(&fl, None);
    let sig = ed_sign(&bob, &fl.digest);
    let (s, legacy) = pl
        .submit_v0(&fl, &buf, &bob_addr, &[sig])
        .unwrap_or_else(|e| panic!("claim: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(12)..]));
    measure(&format!(
        "vp_vjs claim (V_min note alone, v_out = V_exit, Ed25519 precompile + CPI finalize) cu={} as a v0 tx with a lookup table of 12 static pool accounts: size={} accounts={}; the same instructions as a legacy tx: size={} (cap 1,399,850 CU; /1.46 = 958,801; packet 1,232 B)",
        s.cu, s.size, s.accounts, legacy
    ));
    assert!(s.size <= 1_232, "the v0 claim fits a packet");
    let probe = Keypair::new();
    let alone = pl.must(&[ed_sign(&probe, &fl.digest)], &[], "the Ed25519 instruction alone");
    measure(&format!(
        "the no-op stand-in at the Ed25519 precompile address alone: tx cu={} (with SetComputeUnitLimit); claim cu without it = {} (the real precompile's cost is not measured in litesvm)",
        alone.cu,
        s.cu - alone.cu
    ));
    assert_eq!(pl.bal(&bob_addr), vexit, "the payee's address receives V_exit");
    assert_eq!(pl.monitor(), (0, 0), "monitor after the claim");

    // the second claim note, expiry s3 + 1,000 (+ W - 1,500): a claim at row 3 (t_hi = s3 + W)
    // and a refund at rows 3 and 4 (t_lo < t_exp) cannot be produced; at row 5 the
    // refund lands
    let v2_out = (v2 - f_) / 100_000 * 100_000;
    let wc2 = Witness {
        sk: sk_b,
        inputs: [in2, vjs::dummy_input("cd4")],
        outputs: [vjs::output("cz4", 0, 0), vjs::output("cz5", 0, 0)],
        delta: v2 - f_ - v2_out,
    };
    assert!(!pl.producible_with(wc2, row3, v2_out, &pins3), "claim after expiry (t_hi >= t_exp)");
    let mut rf = in2;
    rf.rb = 1;
    rf.d = d_ref;
    rf.beta = beta_ref;
    let (out_r, _) = owned_output("alice-refund", &sk_a, v2 - f_);
    let wr = |inp: Input| Witness { sk: sk_a, inputs: [inp, vjs::dummy_input("cd3")], outputs: [out_r, vjs::output("cz3", 0, 0)], delta: 0 };
    assert!(!pl.producible(wr(rf), row3), "refund before expiry at row 3");
    let row4 = pl.checkpoint_at(s3 + 760);
    assert!(!pl.producible(wr(rf), row4), "refund before expiry at row 4 (t_lo < t_exp)");
    let row5 = pl.checkpoint_at(s3 + 1_520 + w_extra);
    let bd5 = pl.host_bound(row5, k, 0);
    pl.tick(s3 + 1_525 + w_extra);
    assert!(pl.producible_with(wr(rf), row5, 0, &|p| p.b_dep = bd5), "refund after expiry");
    let flr = pl.prove_with("refund", wr(rf), row5, 0, Address::default(), &|p| p.b_dep = bd5);
    pl.land(&flr, "refund after expiry");
    pl.flush_all();
    assert_eq!(pl.monitor(), (0, 0), "monitor after the refund");
}
