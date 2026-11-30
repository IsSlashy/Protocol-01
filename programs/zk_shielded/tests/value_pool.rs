//! [WP8] The v2 value pool end to end in litesvm with the real .so files of
//! zk_shielded and p01_stark_verifier_v2, and real VJS proofs from v2/vjs.
//!
//! P01_ZK_SO: the zk_shielded .so under test; P01_VERIFIER_V2_SO: the
//! verifier v2 .so (WP6). P01_V2_MEASURE: a file the measurements append to.
#![allow(clippy::too_many_arguments)]

use std::str::FromStr;

use litesvm::LiteSVM;
use p01_compact_v2::envelope::buffer_account_bytes;
use p01_compact_v2::layout::chunk_range;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::prover::{prove, ProverInput};
use p01_compact_v2::shape::Shape;
use p01_compact_v2::statement::digest_for_proof;
use p01_ext3::Felt;
use p01_poseidon2::hash::Digest as P2Digest;
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::native::{self, Input, Output, Public, Witness, D4};
use p01_vjs::trace::{build, Hooks};
use p01_vjs::VjsAir;
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;
use zk_shielded::value_pool::{self as vp, nft};

// [WP8 repair 2026-10-04] claims (switch on), the guards of the verifier's
// surviving mutants, and the v1 pools 0.1 / 1 / 10 SOL alive and migrating.
#[path = "value_pool/claims.rs"]
mod claims;
#[path = "value_pool/guards.rs"]
mod guards;
#[path = "value_pool/v1pools.rs"]
mod v1pools;
#[path = "value_pool/deposit_fee.rs"]
mod deposit_fee;
#[path = "value_pool/vjs_edges.rs"]
mod vjs_edges;
#[path = "value_pool/config_delay.rs"]
mod config_delay;
#[path = "value_pool/pause_convert.rs"]
mod pause_convert;
#[path = "value_pool/flush_bound.rs"]
mod flush_bound;
// [T1 pool pass 2, 2026-11-04] the edges the SBF mutation pass showed untested
#[path = "value_pool/edges.rs"]
mod edges;
// S1/N1 (2026-11-30): era 0 opens only under the program's upgrade authority
#[path = "value_pool/era0_gate.rs"]
mod era0_gate;

#[path = "../../../v2/vjs/tests/common/mod.rs"]
#[allow(dead_code)]
mod vjs;

type S = ProfileV61;
const NUM_CHUNKS: usize = <S as Shape>::NUM_CHUNKS;
const NUM_FRAGMENTS: usize = <S as Shape>::NUM_FRAGMENTS;
/// Phase 2 runs in PHASE2_PARTS permissionless parts (p01_stark_verifier_v2 NUM_PARTS).
const NUM_PARTS: usize = p01_vjs::air::PHASE2_PARTS;
const NUM_RECEIPTS: usize = NUM_FRAGMENTS + NUM_PARTS;
const BUFFER_BYTES: usize = buffer_account_bytes::<S>();
const CU_LIMIT: u32 = 1_400_000;
const ROWS: u64 = 168;
const DOOR_1SOL: u64 = 1_000_000_000;

// ---- error codes (VpError offset 9100) ----
mod code {
    pub const ACCOUNT: u32 = 9100;
    pub const CONFIG: u32 = 9102;
    pub const VALUE_BOUND: u32 = 9103;
    pub const PAUSED: u32 = 9104;
    pub const DOOR: u32 = 9105;
    pub const ONE_DEPOSIT: u32 = 9106;
    pub const QUEUE_FULL: u32 = 9109;
    pub const NEXT_TREE: u32 = 9110;
    pub const OPEN_TREE: u32 = 9111;
    pub const CP_EARLY: u32 = 9113;
    pub const ROW: u32 = 9115;
    pub const ROOT: u32 = 9116;
    pub const WINDOW: u32 = 9117;
    pub const BOUND: u32 = 9118;
    pub const PINNED: u32 = 9119;
    pub const PK: u32 = 9120;
    pub const SAME_NF: u32 = 9121;
    pub const LOW_CHANGED: u32 = 9123;
    pub const NOT_IN_GAP: u32 = 9126;
    pub const VOUT: u32 = 9127;
    pub const RECIPIENT: u32 = 9128;
    pub const EXT: u32 = 9129;
    pub const TURNSTILE: u32 = 9130;
    pub const LIMIT_OUT: u32 = 9131;
    pub const LIMIT_FEE: u32 = 9132;
    pub const COMPUTE: u32 = 9133;
    pub const PAUSE_PRE: u32 = 9136;
    pub const SPEND_BRAKE: u32 = 9149;
    pub const BRAKE_STATE: u32 = 9150;
    pub const CONFIG_DELAY: u32 = 9137;
    pub const AUTHORITY: u32 = 9139;
}

// v1 lane program (2026-11-30): the ids the crates declare, not a copy of them. The envelope line pins other ids
// (23901909, 2026-11-29: zk_shielded 5oHDafYp..., verifier v2 EPxd3hsC...); an Anchor program refuses an instruction
// sent to an id other than its declare_id, so a copied id ran no test there.
fn pool_id() -> Address {
    Address::new_from_array(zk_shielded::ID.to_bytes())
}
fn verifier_id() -> Address {
    Address::new_from_array(vp::VERIFIER_V2.to_bytes())
}
/// S1/N1 (2026-11-30): the ProgramData account of zk_shielded, the upgradeable loader's PDA of the program id.
fn programdata_id() -> Address {
    Address::find_program_address(&[pool_id().as_ref()], &Address::from_str("BPFLoaderUpgradeab1e11111111111111111111111").unwrap()).0
}
/// S1/N1: litesvm's add_program writes the ProgramData account of an immutable program; era 0 opens only under the
/// upgrade authority, so a rig names one there (None: immutable again). Bytes 12 to 45: Option<Pubkey>.
fn set_upgrade_authority(svm: &mut LiteSVM, who: Option<&Address>) {
    let pd = programdata_id();
    let mut acc: Account = svm.get_account(&pd).expect("the ProgramData account of zk_shielded");
    acc.data[12] = who.is_some() as u8;
    acc.data[13..45].copy_from_slice(&who.map(|k| k.to_bytes()).unwrap_or([0u8; 32]));
    svm.set_account(pd, acc).unwrap();
}
fn system_id() -> Address {
    Address::from_str("11111111111111111111111111111111").unwrap()
}
fn sysvar_ixs() -> Address {
    Address::from_str("Sysvar1nstructions1111111111111111111111111").unwrap()
}
fn cb_id() -> Address {
    Address::from_str("ComputeBudget111111111111111111111111111111").unwrap()
}
fn disc(name: &str) -> [u8; 8] {
    let h = Sha256::digest(format!("global:{name}").as_bytes());
    h[..8].try_into().unwrap()
}
fn sha(b: &[u8]) -> [u8; 32] {
    Sha256::digest(b).into()
}
fn pda(seeds: &[&[u8]]) -> Address {
    Address::find_program_address(seeds, &pool_id()).0
}
fn cfg_pda(era: u64) -> Address {
    pda(&[b"p01v2-config", &era.to_le_bytes()])
}
fn tree_pda(era: u64, g: u64) -> Address {
    pda(&[b"p01v2-tree", &era.to_le_bytes(), &(g as u32).to_le_bytes()])
}
fn consumer() -> Address {
    pda(&[b"p01v2-consumer"])
}
fn stage_pda(sub: &Address) -> Address {
    pda(&[b"p01v2-stage", sub.as_ref()])
}
fn rcpt(buffer: &Address, f: u8) -> Address {
    Address::find_program_address(&[b"p01v2-rcpt", buffer.as_ref(), &[f]], &verifier_id()).0
}
/// D12: the per-flow aggregate receipt the pool transaction names.
fn agg(buffer: &Address) -> Address {
    Address::find_program_address(&[b"p01v2-agg", buffer.as_ref()], &verifier_id()).0
}
/// D12 + WP10c: a leased buffer's receipt f, aggregate, and lease record (verifier PDAs).
fn lrcpt(buffer: &Address, nonce: u64, f: u8) -> Address {
    Address::find_program_address(&[b"p01v2-lrcpt", buffer.as_ref(), &nonce.to_le_bytes(), &[f]], &verifier_id()).0
}
fn lagg(buffer: &Address, nonce: u64) -> Address {
    Address::find_program_address(&[b"p01v2-lagg", buffer.as_ref(), &nonce.to_le_bytes()], &verifier_id()).0
}
fn lease_pda(buffer: &Address) -> Address {
    Address::find_program_address(&[b"p01v2-lease", buffer.as_ref()], &verifier_id()).0
}
fn rd(d: &[u8], o: usize) -> u64 {
    u64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}
fn rd128(d: &[u8], o: usize) -> u128 {
    u128::from_le_bytes(d[o..o + 16].try_into().unwrap())
}
fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}
fn d4_of_bytes(b: &[u8]) -> D4 {
    let d = P2Digest::from_bytes(b.try_into().unwrap()).unwrap();
    d.limbs().map(|l| Felt::from_canonical(l).unwrap())
}
fn limbs(x: &D4) -> [u64; 4] {
    x.map(|v| v.as_u64())
}

fn measure(line: &str) {
    eprintln!("[measure] {line}");
    if let Ok(p) = std::env::var("P01_V2_MEASURE") {
        use std::io::Write;
        if let Ok(mut fh) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
            let _ = writeln!(fh, "{line}");
        }
    }
}

fn ix_create(from: &Address, to: &Address, lamports: u64, space: u64, owner: &Address) -> Instruction {
    let mut data = vec![0u8, 0, 0, 0];
    data.extend_from_slice(&lamports.to_le_bytes());
    data.extend_from_slice(&space.to_le_bytes());
    data.extend_from_slice(owner.as_ref());
    Instruction { program_id: system_id(), accounts: vec![AccountMeta::new(*from, true), AccountMeta::new(*to, true)], data }
}
fn ix_transfer(from: &Address, to: &Address, lamports: u64) -> Instruction {
    let mut data = vec![2u8, 0, 0, 0];
    data.extend_from_slice(&lamports.to_le_bytes());
    Instruction { program_id: system_id(), accounts: vec![AccountMeta::new(*from, true), AccountMeta::new(*to, false)], data }
}
fn ix_cu(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction { program_id: cb_id(), accounts: vec![], data }
}
fn vp_ix(name: &str, signer: &Address, rem: Vec<AccountMeta>, args: &[u8]) -> Instruction {
    let mut data = disc(name).to_vec();
    data.extend_from_slice(args);
    let mut accounts = vec![AccountMeta::new(*signer, true)];
    accounts.extend(rem);
    Instruction { program_id: pool_id(), accounts, data }
}

struct Sent {
    cu: u64,
    size: usize,
    accounts: usize,
    logs: Vec<String>,
}
#[derive(Debug)]
struct Failed {
    err: TransactionError,
    logs: Vec<String>,
}
impl Failed {
    fn code(&self) -> Option<u32> {
        match &self.err {
            TransactionError::InstructionError(_, InstructionError::Custom(c)) => Some(*c),
            _ => None,
        }
    }
}

/// A note the test can spend: its input template (without idx and siblings).
#[derive(Clone, Copy)]
struct Note {
    input: Input,
    sk: D4,
    tree: u64,
    idx: u32,
}

/// A real VJS flow: public inputs, proof payload, digest.
#[derive(Clone)]
struct Flow {
    pi: [u64; 40],
    payload: Vec<u8>,
    digest: [u8; 32],
    row: u64,
    recipient: Address,
    nfs: [[u8; 32]; 2],
}

struct Pool {
    svm: LiteSVM,
    payer: Keypair,
    relayer: Keypair,
    era: u64,
    queue: Address,
    cpt: Address,
    nfts: Vec<Address>,
    leaves: Vec<Vec<D4>>, // per tree, in position order (host model)
    nfm: Vec<nft::model::Model>,
    slot: u64,
    pause_chain: Vec<[u8; 32]>,
    /// D7 (2026-11-04): the spend brake has its own chain; vp_init_era takes pause_commit(pause head, brake head)
    brake_chain: Vec<[u8; 32]>,
    check_roots: bool,
    /// deposit fee in basis points written at init_era (points 30 and 34); deposits name the treasury when > 0
    dfee: u64,
    /// WP10c: the nullifier values each submitter staged last (its vp_vjs names their two reservations)
    staged: std::cell::RefCell<std::collections::HashMap<Address, [[u8; 32]; 2]>>,
}

impl Pool {
    fn new() -> Self {
        let mut svm = svm_gates(LiteSVM::new().with_transaction_history(0));
        let zk = std::env::var("P01_ZK_SO").expect("P01_ZK_SO names the zk_shielded .so");
        let ve = std::env::var("P01_VERIFIER_V2_SO").expect("P01_VERIFIER_V2_SO names the verifier v2 .so");
        let zkb = std::fs::read(&zk).unwrap();
        let veb = std::fs::read(&ve).unwrap();
        eprintln!("[so] zk_shielded {} sha256 {}", zkb.len(), hex(&sha(&zkb)));
        eprintln!("[so] verifier_v2 {} sha256 {}", veb.len(), hex(&sha(&veb)));
        // the words "add_program" mark a failure at load (scripts/ci/sbf-litesvm.sh, its negative control)
        svm.add_program(pool_id(), &zkb).expect("add_program zk_shielded");
        svm.add_program(verifier_id(), &veb).expect("add_program verifier v2");
        let payer = Keypair::new();
        let relayer = Keypair::new_from_array([0x22; 32]);
        // S1/N1: the payer holds the upgrade authority, so it opens era 0 as before
        set_upgrade_authority(&mut svm, Some(&payer.pubkey()));
        svm.airdrop(&payer.pubkey(), 100_000_000_000_000).unwrap();
        svm.airdrop(&relayer.pubkey(), 100_000_000_000).unwrap();
        svm.warp_to_slot(10_000);
        // two hash chains (D7): the deposit pause and the spend brake, head = sha^12(seed), one link per call
        let chain_of = |seed: u8| {
            let mut chain = vec![[seed; 32]];
            for _ in 0..12 {
                let h = sha(chain.last().unwrap());
                chain.push(h);
            }
            chain.reverse(); // chain[0] = head, chain[i+1] = preimage of chain[i]
            chain
        };
        let (chain, brake_chain) = (chain_of(0x5A), chain_of(0xB7));
        Pool {
            svm,
            payer,
            relayer,
            era: 0,
            queue: Address::default(),
            cpt: Address::default(),
            nfts: vec![],
            leaves: vec![],
            nfm: vec![],
            slot: 10_000,
            pause_chain: chain,
            brake_chain,
            check_roots: true,
            dfee: 0,
            staged: Default::default(),
        }
    }

    fn send_raw(&mut self, ixs: &[Instruction], signers: &[&Keypair], payer: &Keypair) -> Result<Sent, Failed> {
        let msg = Message::new(ixs, Some(&payer.pubkey()));
        let mut ss: Vec<&Keypair> = vec![payer];
        for s in signers {
            if s.pubkey() != payer.pubkey() {
                ss.push(s);
            }
        }
        if let Err((i, c)) = claims::host_ed25519(ixs) {
            let logs = vec![format!("host Ed25519 precompile check: instruction {i} refused with {c}")];
            return Err(Failed { err: TransactionError::InstructionError(i, InstructionError::Custom(c)), logs });
        }
        self.svm.expire_blockhash();
        let tx = Transaction::new(&ss, msg.clone(), self.svm.latest_blockhash());
        let size = 1 + 64 * tx.signatures.len() + msg.serialize().len();
        let accounts = msg.account_keys.len();
        match self.svm.send_transaction(tx) {
            Ok(m) => Ok(Sent { cu: m.compute_units_consumed, size, accounts, logs: m.logs }),
            Err(fl) => Err(Failed { err: fl.err, logs: fl.meta.logs }),
        }
    }
    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<Sent, Failed> {
        let mut all = vec![ix_cu(CU_LIMIT)];
        all.extend_from_slice(ixs);
        let payer = self.payer.insecure_clone();
        self.send_raw(&all, signers, &payer)
    }
    fn must(&mut self, ixs: &[Instruction], signers: &[&Keypair], what: &str) -> Sent {
        match self.send(ixs, signers) {
            Ok(s) => s,
            Err(fl) => panic!("{what} failed: {:?}\n{:#?}", fl.err, &fl.logs[fl.logs.len().saturating_sub(14)..]),
        }
    }
    fn refused(&mut self, ixs: &[Instruction], signers: &[&Keypair], code: u32, what: &str) {
        match self.send(ixs, signers) {
            Ok(_) => panic!("{what}: accepted, expected {code}"),
            Err(fl) => assert_eq!(fl.code(), Some(code), "{what}: {:?}\n{:#?}", fl.err, &fl.logs[fl.logs.len().saturating_sub(10)..]),
        }
    }
    fn warp(&mut self, slot: u64) {
        self.slot = slot;
        self.svm.warp_to_slot(slot);
    }
    /// The Clock sysvar's unix_timestamp (the spend brake counts in it since D5, 2026-11-04).
    fn now(&self) -> i64 {
        let c: solana_clock::Clock = self.svm.get_sysvar();
        c.unix_timestamp
    }
    /// Set the Clock sysvar's unix_timestamp, the slot unchanged.
    fn set_time(&mut self, t: i64) {
        let mut c: solana_clock::Clock = self.svm.get_sysvar();
        c.unix_timestamp = t;
        self.svm.set_sysvar(&c);
    }
    /// D5 (2026-11-04): a configuration change is due P_DELAY seconds after its proposal; move the clock there.
    fn after_delay(&mut self, delay: u64) {
        let t = self.now() + delay as i64;
        self.set_time(t);
    }
    /// vp_pause (D7): the next pause link and the brake chain's current head.
    fn pause_ix(&self, who: &Address, link: [u8; 32], brake_head: [u8; 32]) -> Instruction {
        let mut a = link.to_vec();
        a.extend_from_slice(&brake_head);
        vp_ix("vp_pause", who, vec![AccountMeta::new(self.config(), false)], &a)
    }
    /// vp_brake (D7): the next brake link and the pause chain's current head; no flag.
    fn brake_ix(&self, who: &Address, link: [u8; 32], pause_head: [u8; 32]) -> Instruction {
        let mut a = link.to_vec();
        a.extend_from_slice(&pause_head);
        vp_ix("vp_brake", who, vec![AccountMeta::new(self.config(), false)], &a)
    }
    /// C_PAUSE_HEAD: the commitment to the two chains' heads.
    fn commitment(&self) -> [u8; 32] {
        self.data(&self.config())[vp::C_PAUSE_HEAD..vp::C_PAUSE_HEAD + 32].try_into().unwrap()
    }
    fn data(&self, a: &Address) -> Vec<u8> {
        self.svm.get_account(a).map(|x| x.data).unwrap_or_default()
    }
    fn bal(&self, a: &Address) -> u64 {
        self.svm.get_balance(a).unwrap_or(0)
    }
    fn rent(&self, n: usize) -> u64 {
        self.svm.minimum_balance_for_rent_exemption(n)
    }
    fn patch(&mut self, a: &Address, edit: impl Fn(&mut Vec<u8>)) {
        let mut acc: Account = self.svm.get_account(a).unwrap();
        edit(&mut acc.data);
        self.svm.set_account(*a, acc).unwrap();
    }

    fn config(&self) -> Address {
        cfg_pda(self.era)
    }
    fn vault(&self) -> Address {
        pda(&[b"p01v2-vault", &self.era.to_le_bytes()])
    }
    fn pot(&self) -> Address {
        pda(&[b"p01v2-pot", &self.era.to_le_bytes()])
    }
    fn acc(&self) -> Address {
        pda(&[b"p01v2-acc", &self.era.to_le_bytes()])
    }
    fn cur_tree(&self) -> u64 {
        rd(&self.data(&self.config()), vp::C_CUR_TREE)
    }

    fn init_era(&mut self, params: [u64; 32]) -> Sent {
        let dfee = self.dfee;
        self.init_era_fee(params, dfee).unwrap()
    }

    fn init_era_fee(&mut self, params: [u64; 32], dfee: u64) -> Result<Sent, Failed> {
        let q = Keypair::new();
        let c = Keypair::new();
        let p = self.payer.pubkey();
        let ixs = vec![
            ix_create(&p, &q.pubkey(), self.rent(vp::Q_SIZE), vp::Q_SIZE as u64, &pool_id()),
            ix_create(&p, &c.pubkey(), self.rent(vp::ck_size(ROWS as usize)), vp::ck_size(ROWS as usize) as u64, &pool_id()),
        ];
        self.must(&ixs, &[&q, &c], "create queue and checkpoint table");
        let mut args = self.era.to_le_bytes().to_vec();
        for v in params {
            args.extend_from_slice(&v.to_le_bytes());
        }
        args.extend_from_slice(&vp::pause_commit(&self.pause_chain[0], &self.brake_chain[0]));
        args.extend_from_slice(&ROWS.to_le_bytes());
        args.extend_from_slice(&dfee.to_le_bytes());
        let rem = vec![
            AccountMeta::new(self.config(), false),
            AccountMeta::new(self.vault(), false),
            AccountMeta::new(self.pot(), false),
            AccountMeta::new(self.acc(), false),
            AccountMeta::new(q.pubkey(), false),
            AccountMeta::new(c.pubkey(), false),
            AccountMeta::new_readonly(system_id(), false),
        ];
        let mut rem = rem;
        if self.era > 0 {
            rem.push(AccountMeta::new(cfg_pda(self.era - 1), false));
        } else {
            rem.push(AccountMeta::new_readonly(programdata_id(), false));
        }
        let s = self.send(&[vp_ix("vp_init_era", &p, rem, &args)], &[])?;
        self.queue = q.pubkey();
        self.cpt = c.pubkey();
        self.dfee = dfee;
        Ok(s)
    }

    fn open_tree(&mut self, g: u64) -> Result<Sent, Failed> {
        let n = Keypair::new();
        let p = self.payer.pubkey();
        let r = self.rent(nft::NFT_SIZE);
        self.must(&[ix_create(&p, &n.pubkey(), r, nft::NFT_SIZE as u64, &pool_id())], &[&n], "create nullifier tree");
        let mut args = self.era.to_le_bytes().to_vec();
        args.extend_from_slice(&(g as u32).to_le_bytes());
        let rem = vec![
            AccountMeta::new(self.config(), false),
            AccountMeta::new(tree_pda(self.era, g), false),
            AccountMeta::new(n.pubkey(), false),
            AccountMeta::new_readonly(system_id(), false),
        ];
        let s = self.send(&[vp_ix("vp_open_tree", &p, rem, &args)], &[])?;
        while self.nfts.len() <= g as usize {
            self.nfts.push(Address::default());
            self.leaves.push(vec![]);
            self.nfm.push(nft::model::Model::default());
        }
        self.nfts[g as usize] = n.pubkey();
        Ok(s)
    }

    fn deposit_ix(&self, who: &Address, door: u64, x: [u64; 4]) -> Instruction {
        let g = self.cur_tree();
        let mut args = door.to_le_bytes().to_vec();
        for l in x {
            args.extend_from_slice(&l.to_le_bytes());
        }
        let rem = vec![
            AccountMeta::new(self.config(), false),
            AccountMeta::new(self.vault(), false),
            AccountMeta::new(self.pot(), false),
            AccountMeta::new(self.queue, false),
            AccountMeta::new(tree_pda(self.era, g), false),
            AccountMeta::new(tree_pda(self.era, g + 1), false),
            AccountMeta::new_readonly(sysvar_ixs(), false),
            AccountMeta::new_readonly(system_id(), false),
        ];
        let mut rem = rem;
        if self.dfee > 0 {
            rem.push(AccountMeta::new(Address::from_str(TREASURY).unwrap(), false));
        }
        vp_ix("vp_deposit", who, rem, &args)
    }

    /// Deposit for a note; returns (seq, tree, idx) and records the leaf.
    fn deposit(&mut self, who: &Keypair, door: u64, x: [u64; 4]) -> Result<(Sent, u64, u64), Failed> {
        let q = self.data(&self.queue);
        let seq = rd(&q, vp::Q_TAIL);
        let ix = self.deposit_ix(&who.pubkey(), door, x);
        let s = self.send(&[ix], &[who])?;
        let q = self.data(&self.queue);
        let o = vp::Q_ENTRIES + vp::Q_ENTRY * (seq % vp::Q_CAP) as usize;
        let leaf = d4_of_bytes(&q[o..o + 32]);
        let g = self.cur_tree();
        self.leaves[g as usize].push(leaf);
        Ok((s, seq, g))
    }

    fn flush_once(&mut self) -> Result<Sent, Failed> {
        let q = self.data(&self.queue);
        let (head, b, bt) = (rd(&q, vp::Q_HEAD), rd(&q, vp::Q_BOUNDARY), rd(&q, vp::Q_BTREE));
        let g = if head < b { bt } else { self.cur_tree() };
        let rem = vec![
            AccountMeta::new_readonly(self.config(), false),
            AccountMeta::new(self.pot(), false),
            AccountMeta::new(self.queue, false),
            AccountMeta::new(tree_pda(self.era, g), false),
        ];
        let p = self.payer.pubkey();
        self.send(&[vp_ix("vp_flush", &p, rem, &[])], &[])
    }

    /// Flush every queued leaf; returns the CU of each transaction.
    fn flush_all(&mut self) -> Vec<u64> {
        let mut cus = vec![];
        loop {
            let q = self.data(&self.queue);
            if rd(&q, vp::Q_HEAD) == rd(&q, vp::Q_TAIL) {
                break;
            }
            let s = self.flush_once().unwrap_or_else(|fl| panic!("flush: {:?} {:#?}", fl.err, &fl.logs[fl.logs.len().saturating_sub(8)..]));
            cus.push(s.cu);
            self.svm.expire_blockhash();
        }
        // the crank's roots equal the host model's
        for g in 0..if self.check_roots { self.leaves.len() } else { 0 } {
            let t = self.data(&tree_pda(self.era, g as u64));
            if t.is_empty() || t[0..8] != *b"P1V2TRE\0" || rd(&t, 8) != self.era {
                continue;
            }
            let n = rd(&t, vp::T_LEAVES) as usize;
            let want = host_root(&self.leaves[g][..n]);
            assert_eq!(d4_of_bytes(&t[vp::T_ROOT..vp::T_ROOT + 32]), want, "tree {g} root after flush");
        }
        cus
    }

    fn checkpoint_ix(&self) -> Instruction {
        let g = self.cur_tree();
        let rem = vec![
            AccountMeta::new(self.config(), false),
            AccountMeta::new(self.cpt, false),
            AccountMeta::new_readonly(tree_pda(self.era, g), false),
            AccountMeta::new_readonly(self.queue, false),
        ];
        vp_ix("vp_checkpoint", &self.payer.pubkey(), rem, &[])
    }
    /// A checkpoint; returns (sent, its row index).
    fn checkpoint(&mut self) -> (Sent, u64) {
        let ix = self.checkpoint_ix();
        let s = self.must(&[ix], &[], "checkpoint");
        let n = rd(&self.data(&self.config()), vp::C_CP_COUNT);
        (s, (n - 1) % ROWS)
    }
    fn row(&self, r: u64) -> (u64, u64, u64, [u8; 32]) {
        let k = self.data(&self.cpt);
        let o = vp::CK_BASE + vp::CK_ROW * r as usize;
        let tree = u32::from_le_bytes(k[o..o + 4].try_into().unwrap()) as u64;
        let count = u32::from_le_bytes(k[o + 4..o + 8].try_into().unwrap()) as u64;
        (tree, count, rd(&k, o + 8), k[o + 32..o + 64].try_into().unwrap())
    }

    /// Upload a flow into a fresh per-flow buffer (tx A, 46 chunks, 8 fragments).
    fn upload(&mut self, fl: &Flow, records_override: Option<&[u8]>) -> Address {
        let buf = Keypair::new();
        let rel = self.relayer.insecure_clone();
        let r = self.rent(BUFFER_BYTES);
        let mut init = vec![
            AccountMeta::new(rel.pubkey(), true),
            AccountMeta::new(buf.pubkey(), true),
            AccountMeta::new_readonly(system_id(), false),
        ];
        for fr in 0..NUM_RECEIPTS as u8 {
            init.push(AccountMeta::new(rcpt(&buf.pubkey(), fr), false));
        }
        let ixs = vec![
            ix_create(&rel.pubkey(), &buf.pubkey(), r, BUFFER_BYTES as u64, &verifier_id()),
            Instruction { program_id: verifier_id(), accounts: init, data: disc("init_buffer").to_vec() },
        ];
        self.must(&ixs, &[&rel, &buf], "init per-flow buffer");
        let mut payload = fl.payload.clone();
        if let Some(rec) = records_override {
            let n = payload.len();
            payload[n - rec.len()..].copy_from_slice(rec);
        }
        for c in 0..NUM_CHUNKS {
            let (a, b) = chunk_range::<S>(c);
            let mut data = disc("write_chunk").to_vec();
            data.push(c as u8);
            data.extend_from_slice(&((b - a) as u32).to_le_bytes());
            data.extend_from_slice(&payload[a..b]);
            let ix = Instruction {
                program_id: verifier_id(),
                accounts: vec![AccountMeta::new(rel.pubkey(), true), AccountMeta::new(buf.pubkey(), false)],
                data,
            };
            self.must(&[ix], &[&rel], "write_chunk");
        }
        for fr in 0..NUM_FRAGMENTS as u8 {
            let mut data = disc("verify_fragment").to_vec();
            data.extend_from_slice(&fl.digest);
            data.push(fr);
            let ix = Instruction {
                program_id: verifier_id(),
                accounts: vec![
                    AccountMeta::new(self.payer.pubkey(), true),
                    AccountMeta::new_readonly(buf.pubkey(), false),
                    AccountMeta::new(rcpt(&buf.pubkey(), fr), false),
                ],
                data,
            };
            self.must(&[ix], &[], "verify_fragment");
        }
        for part in 0..NUM_PARTS as u8 {
            let mut data = disc("verify_phase2_part").to_vec();
            for v in &fl.pi {
                data.extend_from_slice(&v.to_le_bytes());
            }
            data.extend_from_slice(&rel.pubkey().to_bytes());
            data.push(part);
            let ix = Instruction {
                program_id: verifier_id(),
                accounts: vec![
                    // WP6 (21:06): a part is signed by the buffer authority
                    AccountMeta::new(rel.pubkey(), true),
                    AccountMeta::new_readonly(buf.pubkey(), false),
                    AccountMeta::new(rcpt(&buf.pubkey(), NUM_FRAGMENTS as u8 + part), false),
                ],
                data,
            };
            self.must(&[ix], &[&rel], "verify_phase2_part");
        }
        // D12: the aggregation, signed by the buffer authority (the relayer)
        let mut accounts = vec![
            AccountMeta::new(rel.pubkey(), true),
            AccountMeta::new_readonly(buf.pubkey(), false),
            AccountMeta::new(agg(&buf.pubkey()), false),
            AccountMeta::new_readonly(system_id(), false),
        ];
        for fr in 0..NUM_RECEIPTS as u8 {
            accounts.push(AccountMeta::new(rcpt(&buf.pubkey(), fr), false));
        }
        let ix = Instruction { program_id: verifier_id(), accounts, data: disc("aggregate_receipts").to_vec() };
        let s = self.must(&[ix], &[&rel], "aggregate_receipts");
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| measure(&format!("aggregate_receipts (per-flow, 20 receipts) cu={} size={} accounts={}", s.cu, s.size, s.accounts)));
        buf.pubkey()
    }

    /// Write the vjs stage of the relayer: public inputs, row, R_w, witnesses.
    fn stage(&mut self, who: &Keypair, pi: &[u64; 40], row: u64, g: u64, nfs: &[[u8; 32]; 2]) {
        let m = &self.nfm[g as usize];
        let (lo, hi) = if nfs[0] < nfs[1] { (nfs[0], nfs[1]) } else { (nfs[1], nfs[0]) };
        let z = nft::zeros();
        let r_w = m.root();
        let wl = m.witness(m.low(&lo));
        let wh = m.witness(m.low(&hi));
        let mut b = vec![];
        for v in pi {
            b.extend_from_slice(&v.to_le_bytes());
        }
        b.extend_from_slice(&row.to_le_bytes());
        b.extend_from_slice(&r_w);
        b.extend_from_slice(&nft::encode_witness(&wl, &z));
        b.extend_from_slice(&nft::encode_witness(&wh, &z));
        let st = stage_pda(&who.pubkey());
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            let n = 1 + NUM_CHUNKS + NUM_FRAGMENTS + NUM_PARTS + 1 + b.len().div_ceil(800) + 1;
            measure(&format!("relayer transactions per VJS with a per-flow buffer: init_buffer 1 + write_chunk {NUM_CHUNKS} + verify_fragment {NUM_FRAGMENTS} + verify_phase2_part {NUM_PARTS} + aggregate_receipts 1 + vp_stage_write {} ({} B) + vp_vjs 1 = {n}", b.len().div_ceil(800), b.len()));
        });
        for (k, chunk) in b.chunks(800).enumerate() {
            let mut args = ((k * 800) as u32).to_le_bytes().to_vec();
            args.extend_from_slice(&(chunk.len() as u32).to_le_bytes());
            args.extend_from_slice(chunk);
            let rem = vec![AccountMeta::new(st, false), AccountMeta::new_readonly(system_id(), false)];
            let ix = vp_ix("vp_stage_write", &who.pubkey(), rem, &args);
            self.must(&[ix], &[who], "stage_write");
        }
        // WP10c: a flow's first transaction reserves its two nullifiers for its submitter (vp_vjs consumes them); a
        // reservation another submitter already holds is left as it is (the test then sees what vp_vjs does)
        let n1 = vp::ix::nf_value(&pi[vp::ix::pi::NF1..vp::ix::pi::NF1 + 4]);
        let n2 = vp::ix::nf_value(&pi[vp::ix::pi::NF2..vp::ix::pi::NF2 + 4]);
        self.staged.borrow_mut().insert(who.pubkey(), [n1, n2]);
        let mut args = self.era.to_le_bytes().to_vec();
        for v in &pi[vp::ix::pi::NF1..vp::ix::pi::NF1 + 4] { args.extend_from_slice(&v.to_le_bytes()); }
        for v in &pi[vp::ix::pi::NF2..vp::ix::pi::NF2 + 4] { args.extend_from_slice(&v.to_le_bytes()); }
        let rem = vec![
            AccountMeta::new_readonly(self.config(), false), AccountMeta::new(self.pot(), false), AccountMeta::new_readonly(system_id(), false),
            AccountMeta::new(self.res_pda(&n1), false), AccountMeta::new(self.res_pda(&n2), false),
            AccountMeta::new(who.pubkey(), false), AccountMeta::new(who.pubkey(), false),
        ];
        if let Err(e) = self.send_raw(&[vp_ix("vp_reserve", &who.pubkey(), rem, &args)], &[who], who) {
            if std::env::var("P01_DEBUG_RESERVE").is_ok() { eprintln!("vp_reserve refused: {:?} {:?}", e.err, &e.logs[e.logs.len().saturating_sub(4)..]); }
        }
    }

    fn res_pda(&self, nf: &[u8; 32]) -> Address {
        pda(&[vp::S_RES, &self.era.to_le_bytes(), nf])
    }

    fn vjs_ix(&self, who: &Address, g: u64, recipient: &Address, buffer: &Address, rent_to: &Address) -> Instruction {
        let cur = self.cur_tree();
        let mut rem = vec![
            AccountMeta::new(self.config(), false),
            AccountMeta::new(self.vault(), false),
            AccountMeta::new(self.pot(), false),
            AccountMeta::new(self.queue, false),
            AccountMeta::new_readonly(self.cpt, false),
            AccountMeta::new(self.acc(), false),
            AccountMeta::new(tree_pda(self.era, g), false),
            AccountMeta::new(self.nfts[g as usize], false),
            AccountMeta::new(tree_pda(self.era, cur), false),
            AccountMeta::new(tree_pda(self.era, cur + 1), false),
            AccountMeta::new(stage_pda(who), false),
            AccountMeta::new(*recipient, false),
            AccountMeta::new_readonly(sysvar_ixs(), false),
            AccountMeta::new_readonly(verifier_id(), false),
            AccountMeta::new(*buffer, false),
            AccountMeta::new(*rent_to, false),
            AccountMeta::new_readonly(consumer(), false),
        ];
        // D12: the one aggregate receipt
        rem.push(AccountMeta::new(agg(buffer), false));
        // WP10c: the two reservations of the submitter's staged nullifiers follow the aggregate
        if let Some([n1, n2]) = self.staged.borrow().get(who).copied() {
            rem.push(AccountMeta::new(self.res_pda(&n1), false));
            rem.push(AccountMeta::new(self.res_pda(&n2), false));
        }
        vp_ix("vp_vjs", who, rem, &[])
    }

    /// Stage and submit a flow from the relayer; on success, update the host models.
    fn submit(&mut self, fl: &Flow, buffer: &Address, pi: &[u64; 40], recipient: &Address) -> Result<Sent, Failed> {
        self.submit_with(fl, buffer, pi, recipient, &[])
    }
    /// As submit, with `pre` (an Ed25519 precompile instruction) before the vjs.
    fn submit_with(&mut self, fl: &Flow, buffer: &Address, pi: &[u64; 40], recipient: &Address, pre: &[Instruction]) -> Result<Sent, Failed> {
        let rel = self.relayer.insecure_clone();
        let g = pi[38];
        self.stage(&rel, pi, fl.row, g, &fl.nfs);
        let ix = self.vjs_ix(&rel.pubkey(), g, recipient, buffer, &rel.pubkey());
        let mut all = vec![ix_cu(CU_LIMIT)];
        all.extend_from_slice(pre);
        all.push(ix);
        let r = self.send_raw(&all, &[&rel], &rel);
        if r.is_ok() {
            self.nfm[g as usize].insert_pair(&fl.nfs[0], &fl.nfs[1]);
            let cur = self.cur_tree() as usize;
            self.leaves[cur].push([f(pi[12]), f(pi[13]), f(pi[14]), f(pi[15])]);
            self.leaves[cur].push([f(pi[16]), f(pi[17]), f(pi[18]), f(pi[19])]);
        }
        r
    }

    /// D12 + WP10c: a flow on a PUBLIC pool buffer (authority: the payer) leased by the relayer for 150 slots: the
    /// lease (bond 10,000,000, its 20 receipts of nonce 1), 61 chunk writes, 16 fragments and 4 parts with the lease
    /// record, then the lessee's aggregation. Returns the buffer (nonce 1).
    fn upload_leased(&mut self, fl: &Flow) -> Address {
        let buf = Keypair::new();
        let (b, lr) = (buf.pubkey(), lease_pda(&buf.pubkey()));
        let rel = self.relayer.insecure_clone();
        let p = self.payer.pubkey();
        let r = self.rent(BUFFER_BYTES);
        let init = Instruction {
            program_id: verifier_id(),
            accounts: vec![AccountMeta::new(p, true), AccountMeta::new(b, true), AccountMeta::new(lr, false), AccountMeta::new_readonly(system_id(), false)],
            data: disc("init_pool_buffer").to_vec(),
        };
        self.must(&[ix_create(&p, &b, r, BUFFER_BYTES as u64, &verifier_id()), init], &[&buf], "init pool buffer");
        let rs: Vec<Address> = (0..NUM_RECEIPTS as u8).map(|f| lrcpt(&b, 1, f)).collect();
        let mut acc = vec![AccountMeta::new(rel.pubkey(), true), AccountMeta::new(b, false), AccountMeta::new(lr, false), AccountMeta::new_readonly(system_id(), false)];
        acc.extend(rs.iter().map(|k| AccountMeta::new(*k, false)));
        let mut data = disc("lease").to_vec();
        data.extend_from_slice(&10_000_000u64.to_le_bytes());
        data.extend_from_slice(&150u64.to_le_bytes());
        self.must(&[Instruction { program_id: verifier_id(), accounts: acc, data }], &[&rel], "lease");
        for c in 0..NUM_CHUNKS {
            let (a, e) = chunk_range::<S>(c);
            let mut data = disc("write_chunk").to_vec();
            data.push(c as u8);
            data.extend_from_slice(&((e - a) as u32).to_le_bytes());
            data.extend_from_slice(&fl.payload[a..e]);
            let accounts = vec![AccountMeta::new(rel.pubkey(), true), AccountMeta::new(b, false), AccountMeta::new_readonly(lr, false)];
            self.must(&[Instruction { program_id: verifier_id(), accounts, data }], &[&rel], "leased write_chunk");
        }
        for f in 0..NUM_FRAGMENTS as u8 {
            let mut data = disc("verify_fragment").to_vec();
            data.extend_from_slice(&fl.digest);
            data.push(f);
            let accounts = vec![
                AccountMeta::new(self.payer.pubkey(), true),
                AccountMeta::new_readonly(b, false),
                AccountMeta::new(rs[f as usize], false),
                AccountMeta::new_readonly(lr, false),
            ];
            self.must(&[Instruction { program_id: verifier_id(), accounts, data }], &[], "leased verify_fragment");
        }
        for part in 0..NUM_PARTS as u8 {
            let mut data = disc("verify_phase2_part").to_vec();
            for v in &fl.pi {
                data.extend_from_slice(&v.to_le_bytes());
            }
            data.extend_from_slice(&rel.pubkey().to_bytes());
            data.push(part);
            let accounts = vec![
                AccountMeta::new(rel.pubkey(), true),
                AccountMeta::new_readonly(b, false),
                AccountMeta::new(rs[NUM_FRAGMENTS + part as usize], false),
                AccountMeta::new_readonly(lr, false),
            ];
            self.must(&[Instruction { program_id: verifier_id(), accounts, data }], &[&rel], "leased verify_phase2_part");
        }
        let mut accounts = vec![
            AccountMeta::new(rel.pubkey(), true),
            AccountMeta::new_readonly(b, false),
            AccountMeta::new(lagg(&b, 1), false),
            AccountMeta::new_readonly(system_id(), false),
        ];
        accounts.extend(rs.iter().map(|k| AccountMeta::new(*k, false)));
        accounts.push(AccountMeta::new_readonly(lr, false));
        self.must(&[Instruction { program_id: verifier_id(), accounts, data: disc("aggregate_receipts").to_vec() }], &[&rel], "leased aggregate_receipts");
        b
    }

    /// vp_vjs of the relayer on a leased buffer (nonce 1): the leased aggregate where the per-flow one goes, then
    /// the lease record, then the reservations. `edit` changes the account list before sending (refusal cases).
    fn submit_leased(&mut self, fl: &Flow, buffer: &Address, recipient: &Address, edit: &dyn Fn(&mut Vec<AccountMeta>)) -> Result<Sent, Failed> {
        let rel = self.relayer.insecure_clone();
        let pi = fl.pi;
        let g = pi[38];
        self.stage(&rel, &pi, fl.row, g, &fl.nfs);
        let mut ix = self.vjs_ix(&rel.pubkey(), g, recipient, buffer, &rel.pubkey());
        let at = ix.accounts.iter().position(|a| a.pubkey == agg(buffer)).expect("the aggregate");
        ix.accounts[at] = AccountMeta::new(lagg(buffer, 1), false);
        ix.accounts.insert(at + 1, AccountMeta::new(lease_pda(buffer), false));
        edit(&mut ix.accounts);
        let r = self.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel);
        if r.is_ok() {
            self.nfm[g as usize].insert_pair(&fl.nfs[0], &fl.nfs[1]);
            let cur = self.cur_tree() as usize;
            self.leaves[cur].push([f(pi[12]), f(pi[13]), f(pi[14]), f(pi[15])]);
            self.leaves[cur].push([f(pi[16]), f(pi[17]), f(pi[18]), f(pi[19])]);
        }
        r
    }

    /// The monitor's differences (M11): vault - (rent + in - out), pot - (rent + kappa unflushed + surplus).
    fn monitor(&self) -> (i128, i128) {
        let c = self.data(&self.config());
        let q = self.data(&self.queue);
        let pot = self.data(&self.pot());
        let unflushed = (rd(&q, vp::Q_TAIL) - rd(&q, vp::Q_HEAD)) as i128;
        let dv = self.bal(&self.vault()) as i128 - (self.rent(vp::VLT_SIZE) as i128 + rd128(&c, vp::C_TOTAL_IN) as i128 - rd128(&c, vp::C_TOTAL_OUT) as i128);
        let dp = self.bal(&self.pot()) as i128 - (self.rent(vp::POT_SIZE) as i128 + 469 * unflushed + rd(&pot, vp::POT_SURPLUS) as i128);
        (dv, dp)
    }

    // ---- proofs ----

    /// Prove a witness against checkpoint row `row` of tree g; outputs to the
    /// current tree. Returns the flow (payload with records of `tag`).
    fn prove(&self, tag: &str, w: Witness, row: u64, v_out: u64, recipient: Address) -> Flow {
        self.prove_with(tag, w, row, v_out, recipient, &|_| {})
    }
    /// As prove, with `edit` applied to the configured public inputs (PK, B_dep, B_exit).
    fn prove_with(&self, tag: &str, mut w: Witness, row: u64, v_out: u64, recipient: Address, edit: &dyn Fn(&mut Public)) -> Flow {
        let (rt, count, slot, _root) = self.row(row);
        let g = w.inputs.iter().find(|i| !i.is_dummy()).map(|_| rt).unwrap_or(rt);
        let leaves = &self.leaves[g as usize][..count as usize];
        let (_, sibs) = vjs::tree(&leaves.iter().enumerate().map(|(i, l)| (i as u32, *l)).collect::<Vec<_>>());
        for inp in w.inputs.iter_mut() {
            if !inp.is_dummy() {
                inp.siblings = sibs[inp.idx as usize];
            }
        }
        let p = launch_public(g, self.era, slot, count, v_out);
        let recs = records(tag);
        let rcp = if v_out > 0 { recipient.to_bytes() } else { [0u8; 32] };
        let ext = vp::ix::ext_limbs(&self.config().to_bytes(), &rcp, &recs[..1344], &recs[1344..], self.era, g);
        let mut base = p;
        base.ext = ext.map(f);
        edit(&mut base);
        let pub_ = native::derive_public(&w, &base);
        if let Err(v) = native::check(&w, &pub_) {
            panic!("{tag}: witness not in R_VJS: {v:?}");
        }
        let built = build(&w, &pub_, &mut Hooks::default());
        let st = vjs::statement::<S>(&built.public);
        let pool = pool_id().to_bytes();
        let sub = self.relayer.pubkey().to_bytes();
        let input = ProverInput { trace: &built.trace, public_inputs: &st, deployment: &pool, submitter: &sub };
        let t = std::time::Instant::now();
        let proof = prove::<VjsAir<S>, H, _>(&input, &mut vjs::rng(&format!("wp8-{tag}"))).expect("prove");
        eprintln!("[fixture] {tag}: proved in {} ms", t.elapsed().as_millis());
        let digest = digest_for_proof::<S, H>(&proof, &st, &pool, &sub).unwrap();
        let mut payload = proof;
        payload.extend_from_slice(&recs);
        let pi = pub_.to_limbs();
        let nfs = [vp::ix::nf_value(&pi[4..8]), vp::ix::nf_value(&pi[8..12])];
        let _ = w.delta;
        Flow { pi, payload, digest, row, recipient, nfs }
    }
}

/// [LEAN 2026-10-10] The VM feature gates the CU is measured under. Unset: litesvm's
/// default, its mainnet list of 2026-07-27, where virtual_address_space_adjustments,
/// account_data_direct_mapping and direct_account_pointers_in_program_input are all off,
/// as on mainnet. P01_SVM_GATES=mainnet turns the three off explicitly; =devnet turns
/// them on, as on devnet. The environments are rebuilt before any program is added.
fn svm_gates(svm: LiteSVM) -> LiteSVM {
    const GATES: [&str; 3] = [
        "7VgiehxNxu53KdxgLspGQY8myE6f7UokaWa4jsGcaSz",
        "CR3dVN2Yoo95Y96kLSTaziWDAQT2MNEpiWh5cqVq2pNE",
        "ptr9umikaeAS7ZBBp2fsfRhie16F1V2jCKA2y6gXNAK",
    ];
    let on = match std::env::var("P01_SVM_GATES").as_deref() {
        Err(_) => return svm,
        Ok("mainnet") => false,
        Ok("devnet") => true,
        Ok(o) => panic!("P01_SVM_GATES is `mainnet` or `devnet`, not `{o}`"),
    };
    let mut fs = LiteSVM::mainnet_feature_set();
    for g in GATES {
        let id = Address::from_str(g).unwrap();
        if on { fs.activate(&id, 0) } else { fs.deactivate(&id) }
    }
    eprintln!("[gates] P01_SVM_GATES={}", if on { "devnet" } else { "mainnet" });
    svm.with_feature_set(fs).with_builtins()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn host_root(leaves: &[D4]) -> D4 {
    if leaves.is_empty() {
        return native::digest_felts(&p01_poseidon2::tree::ZEROS_V2[22]);
    }
    let v: Vec<(u32, D4)> = leaves.iter().enumerate().map(|(i, l)| (i as u32, *l)).collect();
    vjs::tree(&v).0
}

fn records(tag: &str) -> Vec<u8> {
    let mut v = Vec::with_capacity(2688);
    let mut i = 0u32;
    while v.len() < 2688 {
        v.extend_from_slice(&Sha256::digest(format!("wp8-record-{tag}-{i}").as_bytes()));
        i += 1;
    }
    v.truncate(2688);
    v
}

/// The statement's configured inputs at the launch parameters (K = 0, Delta = 0:
/// B = the row's count).
fn launch_public(g: u64, era: u64, t_lo: u64, count: u64, _v_out: u64) -> Public {
    let p = vp::launch_params();
    Public {
        root: [Felt::ZERO; 4],
        nf: [[Felt::ZERO; 4]; 2],
        cm: [[Felt::ZERO; 4]; 2],
        a: p[vp::P_ASSET],
        v_out: _v_out,
        fee: p[vp::P_F],
        c_note: p[vp::P_CNOTE],
        b_dep: count,
        b_exit: count,
        t_lo,
        t_hi: t_lo + p[vp::P_W],
        pk: [Felt::ZERO; 5],
        ext: [Felt::ZERO; 4],
        v_min: p[vp::P_VMIN],
        g,
        era,
    }
}

/// A deposit note of value v owned by sk (kind 1, okind 0, rho = (seq, 0, 0, 0)).
fn deposit_note(tag: &str, sk: &D4, v: u64, seq: u64) -> Input {
    let mut i = vjs::styx_input(tag, v, 1, 0);
    i.rho = [f(seq), Felt::ZERO, Felt::ZERO, Felt::ZERO];
    i.s = [Felt::ZERO; 8];
    let _ = sk;
    i
}

/// An output to a key we hold, and the input that spends it once created at slot j.
fn owned_output(tag: &str, sk: &D4, v: u64) -> (Output, Input) {
    let nk = native::nk(sk);
    let mut r = vjs::Felts::new(&format!("own-{tag}"));
    let d = f(3);
    let beta: [Felt; 12] = r.arr();
    let psi: [Felt; 8] = r.arr();
    let rr: [Felt; 8] = r.arr();
    let o = native::owner(&nk, d, &beta);
    let out = Output { v, okind: 0, o, psi, r: rr };
    let inp = Input {
        v,
        kind: 0,
        okind: 0,
        rb: 0,
        d,
        beta,
        pk: [Felt::ZERO; 5],
        o_ref: [Felt::ZERO; 4],
        t_exp: Felt::ZERO,
        rho: [Felt::ZERO; 4], // set to nf_j once known
        psi,
        r: rr,
        s: rr,
        idx: 0,
        siblings: [[Felt::ZERO; 4]; 22],
    };
    (out, inp)
}

fn x_of(inp: &Input, sk: &D4) -> [u64; 4] {
    limbs(&inp.x(&native::nk(sk)))
}

/// Lane ext4: the pool's copy of the verifier's buffer layout and receipt
/// count (value_pool/mod.rs) is compact-v2's for the verifier's shape V61, and
/// the receipt count is the verifier's fragments plus its phase-2 parts.
#[test]
fn the_pool_buffer_layout_and_receipt_count_are_the_verifiers() {
    use p01_compact_v2::envelope::buf_record;
    assert_eq!(vp::BUF_SIZE, BUFFER_BYTES);
    assert_eq!((vp::BUF_REC0, vp::BUF_REC1), (buf_record::<S>(0), buf_record::<S>(1)));
    assert_eq!(vp::BUF_REC1 + vp::REC_LEN, vp::BUF_SIZE);
    assert_eq!(vp::N_RCPT, NUM_RECEIPTS);
    // D12: the pool transaction names the one aggregate receipt
    assert_eq!(vp::N_AGG, 1);
    assert_eq!(<S as Shape>::PROOF_BYTES, 230_144);
}

// =====================================================================================

/// The whole flow; the pool transactions land (phase 2 by CPI to the real verifier).
#[test]
fn value_pool_end_to_end() {
    let mut pl = Pool::new();
    let params = vp::launch_params();
    let s = pl.init_era(params);
    measure(&format!("vp_init_era cu={} size={} accounts={}", s.cu, s.size, s.accounts));
    for (name, n) in [("config", vp::CFG_SIZE), ("vault", vp::VLT_SIZE), ("fee pot", vp::POT_SIZE), ("queue", vp::Q_SIZE), ("tree state", vp::T_SIZE), ("nullifier tree", nft::NFT_SIZE), ("accumulator", vp::A_SIZE), ("stage", vp::STG_SIZE), ("checkpoint table 168 rows", vp::ck_size(168)), ("checkpoint table 2016 rows", vp::ck_size(2016))] {
        measure(&format!("account {name}: {n} bytes, rent {} lamports", pl.rent(n)));
    }
    let s0 = pl.open_tree(0).unwrap();
    measure(&format!("vp_open_tree cu={} size={}", s0.cu, s0.size));
    // open_tree(2) while tree 0 is current: refused
    let e = pl.open_tree(2).err().expect("open_tree(2) refused");
    assert_eq!(e.code(), Some(code::OPEN_TREE));
    pl.nfts.truncate(1);
    pl.leaves.truncate(1);
    pl.nfm.truncate(1);
    pl.open_tree(1).unwrap();

    // ---- deposits: doors, one per transaction, pause ----
    let alice = Keypair::new();
    pl.svm.airdrop(&alice.pubkey(), 50_000_000_000).unwrap();
    let (sk_a, _) = vjs::key("wp8-alice");
    for bad in [1_000_000u64, 2_000_000] {
        let ix = pl.deposit_ix(&alice.pubkey(), bad, [1, 2, 3, 4]);
        pl.refused(&[ix], &[&alice], code::DOOR, "door 0.001 / 0.002 SOL");
    }
    let two = [pl.deposit_ix(&alice.pubkey(), 5_000_000, [1, 2, 3, 4]), pl.deposit_ix(&alice.pubkey(), 5_000_000, [1, 2, 3, 5])];
    pl.refused(&two, &[&alice], code::ONE_DEPOSIT, "two deposits in one transaction");
    let ix = pl.deposit_ix(&alice.pubkey(), 5_000_000, [vp::GL_P, 0, 0, 0]);
    pl.refused(&[ix], &[&alice], 9107, "non-canonical X");
    // pause with a wrong preimage, then a real pause (D7: the pause chain's link and the brake chain's head)
    let bh0 = pl.brake_chain[0];
    let ix = pl.pause_ix(&alice.pubkey(), [9u8; 32], bh0);
    pl.refused(&[ix], &[&alice], code::PAUSE_PRE, "pause wrong preimage");
    let ix = pl.pause_ix(&alice.pubkey(), pl.brake_chain[1], bh0);
    pl.refused(&[ix], &[&alice], code::PAUSE_PRE, "a brake link in vp_pause");
    let ix = pl.pause_ix(&alice.pubkey(), pl.pause_chain[1], pl.brake_chain[1]);
    pl.refused(&[ix], &[&alice], code::PAUSE_PRE, "vp_pause with a wrong brake head");
    let ix = pl.pause_ix(&alice.pubkey(), pl.pause_chain[1], bh0);
    pl.must(&[ix], &[&alice], "pause");
    assert_eq!(pl.commitment(), vp::pause_commit(&pl.pause_chain[1], &bh0), "the pause link is consumed, the brake head kept");
    let ix = pl.deposit_ix(&alice.pubkey(), 5_000_000, [1, 2, 3, 4]);
    pl.refused(&[ix], &[&alice], code::PAUSED, "deposit while paused");
    let ix = pl.pause_ix(&alice.pubkey(), pl.pause_chain[2], bh0);
    let sp = pl.must(&[ix], &[&alice], "resume");
    measure(&format!("vp_pause cu={}", sp.cu));

    // the 0.005 SOL door: accepted
    let small = deposit_note("wp8-small", &sk_a, 5_000_000, 0);
    let (sd, seq_small, _) = pl.deposit(&alice, 5_000_000, x_of(&small, &sk_a)).unwrap();
    assert_eq!(seq_small, 0);
    measure(&format!("vp_deposit cu={} size={} accounts={}", sd.cu, sd.size, sd.accounts));

    // the 1 SOL note alice will spend
    let q_tail = rd(&pl.data(&pl.queue), vp::Q_TAIL);
    let mut note = deposit_note("wp8-alice-1sol", &sk_a, DOOR_1SOL, q_tail);
    let dep_slot = pl.slot;
    let (_, seq1, g1) = pl.deposit(&alice, DOOR_1SOL, x_of(&note, &sk_a)).unwrap();
    assert_eq!((seq1, g1), (1, 0));
    note.idx = 1;
    assert_eq!(pl.monitor(), (0, 0), "monitor after deposits");

    // ---- flush (crank) and checkpoint ----
    let cus = pl.flush_all();
    measure(&format!("vp_flush one aligned batch of 2 leaves at position 0 (22 permutations): tx cu {:?}", cus));
    assert_eq!(pl.monitor(), (0, 0), "monitor after flush");
    let (sc, row0) = pl.checkpoint();
    measure(&format!("vp_checkpoint cu={}", sc.cu));
    let ix = pl.checkpoint_ix();
    pl.refused(&[ix], &[], code::CP_EARLY, "checkpoint within E");
    let cp_slot = pl.row(row0).2;
    measure(&format!("five-minute: deposit slot {dep_slot}, flushed and checkpointed at slot {cp_slot} (E = 750 slots)"));

    // ---- VJS 1: alice pays bob V_min, keeps the change (same-gap pair on the sentinel) ----
    let (sk_b, _) = vjs::key("wp8-bob");
    let f_ = params[vp::P_F];
    let vmin = params[vp::P_VMIN];
    let (out_bob, mut in_bob) = owned_output("bob", &sk_b, vmin);
    let (out_chg, mut in_chg) = owned_output("alice-change", &sk_a, DOOR_1SOL - vmin - f_);
    let w1 = Witness { sk: sk_a, inputs: [note, vjs::dummy_input("wp8-d1")], outputs: [out_bob, out_chg], delta: 0 };
    pl.warp(cp_slot + 10);
    let fl1 = pl.prove("pay", w1, row0, 0, Address::default());

    // the WP5 break case: one note in both slots (nf_1 = nf_2), outputs 300,000,000 and 1,699,350,000
    let w_dup = Witness {
        sk: sk_a,
        inputs: [note, note],
        outputs: [vjs::output("dup-0", 300_000_000, 0), vjs::output("dup-1", 2 * DOOR_1SOL - 300_000_000 - f_, 0)],
        delta: 0,
    };
    let fl_dup = pl.prove("dup", w_dup, row0, 0, Address::default());
    assert_eq!(fl_dup.nfs[0], fl_dup.nfs[1], "the break case has nf_1 = nf_2");
    let buf_dup = pl.upload(&fl_dup, None);
    let rel = pl.relayer.pubkey();
    match pl.submit(&fl_dup, &buf_dup, &fl_dup.pi.clone(), &Address::default()) {
        Ok(_) => panic!("nf_1 = nf_2 accepted"),
        Err(e) => assert_eq!(e.code(), Some(code::SAME_NF), "{:?}", e.err),
    }

    // pinned public inputs on fl1's statement (refused before the CPI)
    let buf1 = pl.upload(&fl1, None);
    let none = Address::default();
    let cases: Vec<(&str, usize, i64, u32)> = vec![
        ("B_dep - 1", 24, -1, code::BOUND),
        ("B_dep + 1", 24, 1, code::BOUND),
        ("B_exit - 1", 25, -1, code::BOUND),
        ("t_lo not an epoch start", 26, 1, code::WINDOW),
        ("t_hi - t_lo not W", 27, 1, code::WINDOW),
        ("V_min", 37, 10_000, code::PINNED),
        ("fee", 22, 1, code::PINNED),
        ("C_note", 23, -1, code::PINNED),
        ("root", 0, 1, code::ROOT),
        ("PK not zero (switch off)", 28, 1, code::PK),
        ("v_out below V_exit on the grid", 21, 1_500_000, code::VOUT),
        ("v_out off the grid", 21, 1_650_000, code::VOUT),
        ("v_out at 2^40 on the grid", 21, 1_099_511_700_000, code::VALUE_BOUND),
        ("ext", 33, 1, code::EXT),
    ];
    for (what, k, dv, c) in cases {
        let mut pi = fl1.pi;
        pi[k] = (pi[k] as i64 + dv) as u64;
        match pl.submit(&fl1, &buf1, &pi, &none) {
            Ok(_) => panic!("{what}: accepted"),
            Err(e) => assert_eq!(e.code(), Some(c), "{what}: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(6)..]),
        }
    }
    // v_out close to p (p - 84,321 rounded down to the grid): the range error, not the turnstile's
    let mut pi = fl1.pi;
    pi[21] = 18_446_744_069_414_500_000;
    assert_eq!(pl.submit(&fl1, &buf1, &pi, &none).err().unwrap().code(), Some(code::VALUE_BOUND), "v_out near p");
    // era: the statement naming era 1 (no such config)
    let mut pi = fl1.pi;
    pi[39] = 1;
    assert_eq!(pl.submit(&fl1, &buf1, &pi, &none).err().unwrap().code(), Some(code::ACCOUNT), "era 1");
    // public input 38 = another tree of the era (tree 1): its root is not the row's
    let mut pi = fl1.pi;
    pi[38] = 1;
    assert!(pl.submit(&fl1, &buf1, &pi, &none).is_err(), "g = 1");
    // step 0: a VJS naming tree 0 with tree 1's tree state and nullifier tree, then with
    // tree 0's state and tree 1's nullifier tree: refused as an account mismatch (the tree
    // PDA of (era, g) and the nullifier tree the state names)
    for (what, swap_tree) in [("tree 1's state and nullifier tree", true), ("tree 1's nullifier tree", false)] {
        let relk = pl.relayer.insecure_clone();
        pl.stage(&relk, &fl1.pi, row0, 0, &fl1.nfs);
        let mut ix = pl.vjs_ix(&rel, 0, &none, &buf1, &rel);
        if swap_tree {
            ix.accounts[7] = AccountMeta::new(tree_pda(pl.era, 1), false);
        }
        ix.accounts[8] = AccountMeta::new(pl.nfts[1], false);
        let e = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&relk], &relk).err().expect(what);
        assert_eq!(e.code(), Some(code::ACCOUNT), "{what}");
    }
    // the checkpoint row of another number
    let mut fl_badrow = fl1.clone();
    fl_badrow.row = row0 + 1;
    assert_eq!(pl.submit(&fl_badrow, &buf1, &fl1.pi.clone(), &none).err().unwrap().code(), Some(code::ROW), "empty row");
    // compute-budget instructions not the fixed values
    {
        let relk = pl.relayer.insecure_clone();
        pl.stage(&relk, &fl1.pi, row0, 0, &fl1.nfs);
        let ix = pl.vjs_ix(&rel, 0, &none, &buf1, &rel);
        let e = pl.send_raw(&[ix_cu(1_300_000), ix], &[&relk], &relk).err().unwrap();
        assert_eq!(e.code(), Some(code::COMPUTE));
    }
    // a different submitter (its own stage) with fl1's statement: refused by the verifier (digest binds the submitter)
    {
        let mallory = Keypair::new();
        pl.svm.airdrop(&mallory.pubkey(), 10_000_000_000).unwrap();
        pl.stage(&mallory, &fl1.pi, row0, 0, &fl1.nfs);
        let ix = pl.vjs_ix(&mallory.pubkey(), 0, &none, &buf1, &rel);
        assert!(pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&mallory], &mallory).is_err(), "submitter not the signer");
    }
    // D12: the pool transaction naming an aggregate the verifier did not write for this statement and buffer:
    // another flow's aggregate (buf_dup's, a real aggregate of another buffer and statement), and an address
    // nothing was written at. Both refused by the verifier's finalize through the CPI (Aggregate, 6031).
    for (what, other) in [("another flow's aggregate", agg(&buf_dup)), ("an aggregate never written", agg(&Keypair::new().pubkey()))] {
        let relk = pl.relayer.insecure_clone();
        pl.stage(&relk, &fl1.pi, row0, 0, &fl1.nfs);
        let mut ix = pl.vjs_ix(&rel, 0, &none, &buf1, &rel);
        let at = ix.accounts.iter().position(|a| a.pubkey == agg(&buf1)).expect("vp_vjs names buf1's aggregate");
        ix.accounts[at] = AccountMeta::new(other, false);
        let e = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&relk], &relk).err().expect(what);
        assert_eq!(e.code(), Some(6031), "{what}: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(6)..]);
    }
    // WP10c + D12: a per-flow vp_vjs that stops after its aggregate (no reservations): the CPI forwards exactly the
    // aggregate (a per-flow buffer has no lease record), finalize passes, and the reservation rule refuses (9148).
    {
        let relk = pl.relayer.insecure_clone();
        pl.stage(&relk, &fl1.pi, row0, 0, &fl1.nfs);
        let mut ix = pl.vjs_ix(&rel, 0, &none, &buf1, &rel);
        let at = ix.accounts.iter().position(|a| a.pubkey == agg(&buf1)).unwrap();
        ix.accounts.truncate(at + 1);
        let e = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&relk], &relk).err().expect("no reservations");
        assert_eq!(e.code(), Some(9148), "no reservations: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(6)..]);
    }
    // ext mismatch through the records: fl1's proof with other records in its buffer
    {
        let buf_rec = pl.upload(&fl1, Some(&records("other")));
        assert_eq!(pl.submit(&fl1, &buf_rec, &fl1.pi.clone(), &none).err().unwrap().code(), Some(code::EXT), "records");
    }

    // honest landing
    let vault_before = pl.bal(&pl.vault());
    let rel_before = pl.bal(&rel);
    let s1 = pl.submit(&fl1, &buf1, &fl1.pi.clone(), &none).unwrap_or_else(|e| panic!("vjs 1: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(16)..]));
    measure(&format!("vp_vjs internal (CPI finalize, same-gap insert) cu={} size={} accounts={} slot={} (cap 1,399,850; /1.46 = 958,801)", s1.cu, s1.size, s1.accounts, pl.slot));
    assert_eq!(vault_before - pl.bal(&pl.vault()), f_, "the vault pays F");
    assert!(pl.bal(&rel) > rel_before, "the submitter's part of F (and the buffer rent) reach the relayer");
    assert_eq!(pl.monitor(), (0, 0), "monitor after vjs 1");
    let nft0 = pl.data(&pl.nfts[0]);
    assert_eq!(rd(&nft0, nft::N_NEXT), 3, "sentinel + two nullifiers");
    assert_eq!(&nft0[nft::N_ROOT..nft::N_ROOT + 32], &pl.nfm[0].root(), "nullifier root = host model");

    // double spend: the same proof uploaded again, witnesses on the current root
    let buf1b = pl.upload(&fl1, None);
    assert_eq!(pl.submit(&fl1, &buf1b, &fl1.pi.clone(), &none).err().unwrap().code(), Some(code::NOT_IN_GAP), "double spend");
    // ... and with its original (pre-insert) witnesses: rule 2
    {
        let relk = pl.relayer.insecure_clone();
        let mut old = nft::model::Model::default();
        std::mem::swap(&mut old, &mut pl.nfm[0]);
        pl.stage(&relk, &fl1.pi, row0, 0, &fl1.nfs);
        std::mem::swap(&mut old, &mut pl.nfm[0]);
        let ix = pl.vjs_ix(&rel, 0, &none, &buf1b, &rel);
        let e = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&relk], &relk).err().unwrap();
        assert_eq!(e.code(), Some(code::LOW_CHANGED), "replay with the pre-insert witness");
    }

    // ---- VJS 2: bob's V_min note exits alone as V_exit (every created note can leave alone) ----
    let cus = pl.flush_all();
    measure(&format!("vp_flush 2 leaves after vjs 1: tx cu {:?}", cus));
    pl.warp(cp_slot + 760);
    let (_, row1) = pl.checkpoint();
    in_bob.rho = d4_of_bytes(&P2Digest::from_limbs(fl1.pi[4..8].try_into().unwrap()).unwrap().to_bytes());
    in_bob.idx = 2;
    in_chg.rho = d4_of_bytes(&P2Digest::from_limbs(fl1.pi[8..12].try_into().unwrap()).unwrap().to_bytes());
    in_chg.idx = 3;
    let vexit = params[vp::P_VEXIT];
    let carol = Keypair::new();
    let w2 = Witness {
        sk: sk_b,
        inputs: [in_bob, vjs::dummy_input("wp8-d2")],
        outputs: [vjs::output("z0", 0, 0), vjs::output("z1", 0, 0)],
        delta: 0,
    };
    pl.warp(pl.row(row1).2 + 5);
    let fl2 = pl.prove("exit-vmin", w2, row1, vexit, carol.pubkey());
    let buf2 = pl.upload(&fl2, None);
    // recipient an era account: refused
    for era_acc in [pl.vault(), pl.pot(), pl.config()] {
        assert_eq!(pl.submit(&fl2, &buf2, &fl2.pi.clone(), &era_acc).err().unwrap().code(), Some(code::RECIPIENT), "era recipient");
    }
    // another recipient than the one bound in ext
    assert_eq!(pl.submit(&fl2, &buf2, &fl2.pi.clone(), &Keypair::new().pubkey()).err().unwrap().code(), Some(code::EXT));
    // B_exit = count_e on an exit: refused only if it differs; with K = 0 and Delta = 0 it equals; set Delta via the turnstile instead:
    // turnstile: v_out far above total_in (the limiter is above it)
    let mut pi = fl2.pi;
    pi[21] = 99_000_000_000;
    assert_eq!(pl.submit(&fl2, &buf2, &pi, &carol.pubkey()).err().unwrap().code(), Some(code::TURNSTILE), "turnstile");
    // limiter: fees of the epoch at L_fee (counters patched), then payouts
    let cfgk = pl.config();
    let epoch = pl.slot / params[vp::P_E];
    let saved = pl.data(&cfgk);
    pl.patch(&cfgk, |d| {
        d[vp::C_LIM_EPOCH..vp::C_LIM_EPOCH + 8].copy_from_slice(&epoch.to_le_bytes());
        d[vp::C_LIM_FEE..vp::C_LIM_FEE + 8].copy_from_slice(&(params[vp::P_LFEE] - f_ + 1).to_le_bytes());
    });
    assert_eq!(pl.submit(&fl2, &buf2, &fl2.pi.clone(), &carol.pubkey()).err().unwrap().code(), Some(code::LIMIT_FEE), "L_fee");
    pl.patch(&cfgk, |d| {
        d[vp::C_LIM_FEE..vp::C_LIM_FEE + 8].copy_from_slice(&0u64.to_le_bytes());
        d[vp::C_LIM_PAY..vp::C_LIM_PAY + 8].copy_from_slice(&(params[vp::P_LOUT] - vexit + 1).to_le_bytes());
    });
    assert_eq!(pl.submit(&fl2, &buf2, &fl2.pi.clone(), &carol.pubkey()).err().unwrap().code(), Some(code::LIMIT_OUT), "L_out");
    pl.patch(&cfgk, |d| d.copy_from_slice(&saved));
    // g is the current tree: the cur account must be that tree (ix.rs:686-687), another account is refused
    {
        let relk = pl.relayer.insecure_clone();
        let g2 = fl2.pi[38];
        assert_eq!(g2, pl.cur_tree());
        pl.stage(&relk, &fl2.pi, fl2.row, g2, &fl2.nfs);
        let mut ix = pl.vjs_ix(&rel, g2, &carol.pubkey(), &buf2, &rel);
        assert_eq!(ix.accounts[9].pubkey, tree_pda(0, g2));
        ix.accounts[9] = AccountMeta::new(Keypair::new().pubkey(), false);
        let e = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&relk], &relk).err().expect("a cur account that is not the current tree");
        assert_eq!(e.code(), Some(code::ACCOUNT), "cur is not g's tree: {:?}", e.err);
    }

    // ---- spend brake (2026-11-03; D7 2026-11-04: its own chain, the state alone decides, every call consumes) ----
    // It counts in unix seconds since D5 (2026-11-04). This suite's clock reads 0 up to here; the brake runs on a
    // 2026 clock: the unix_timestamp devnet checkpoint row 8,715 recorded (read 2026-11-03).
    let t0: i64 = 1_793_746_844;
    pl.set_time(t0);
    let op = Keypair::new();
    pl.svm.airdrop(&op.pubkey(), 1_000_000_000).unwrap();
    let thief = Keypair::new();
    pl.svm.airdrop(&thief.pubkey(), 1_000_000_000).unwrap();
    let paused_word = |pl: &Pool| rd(&pl.data(&cfgk), vp::C_PAUSED);
    let (ph, bc) = (pl.pause_chain[2], pl.brake_chain.clone());
    let ix = pl.brake_ix(&op.pubkey(), [7u8; 32], ph);
    pl.refused(&[ix], &[&op], code::PAUSE_PRE, "brake with a wrong preimage");
    let ix = pl.brake_ix(&op.pubkey(), bc[2], ph);
    pl.refused(&[ix], &[&op], code::PAUSE_PRE, "brake skipping a link");
    let ix = pl.brake_ix(&op.pubkey(), pl.pause_chain[3], ph);
    pl.refused(&[ix], &[&op], code::PAUSE_PRE, "a pause link in vp_brake");
    let ix = pl.brake_ix(&op.pubkey(), bc[1], pl.pause_chain[1]);
    pl.refused(&[ix], &[&op], code::PAUSE_PRE, "vp_brake with a stale pause head");
    // front-run: the holder's call, copied and landed first by someone else, does what the holder meant, once
    let holders = pl.brake_ix(&op.pubkey(), bc[1], ph);
    let copied = pl.brake_ix(&thief.pubkey(), bc[1], ph);
    let sb = pl.must(&[copied], &[&thief], "the copied link lands first: it engages, as the holder meant");
    measure(&format!("vp_brake engage cu={}", sb.cu));
    assert!(sb.logs.iter().any(|l| l.contains(&format!("vp_brake: engaged until {}", t0 as u64 + vp::BRAKE_SECS))), "{:?}", sb.logs);
    pl.refused(&[holders], &[&op], code::PAUSE_PRE, "the holder's own call after it: the link is consumed");
    let w = paused_word(&pl);
    assert_eq!(w & vp::DEPOSITS_PAUSED, 0, "the brake leaves deposits open");
    assert_eq!(w >> 1, t0 as u64 + vp::BRAKE_SECS, "the brake ends BRAKE_SECS after the engage time");
    assert_eq!(pl.commitment(), vp::pause_commit(&ph, &bc[1]), "the brake link is consumed, the pause head kept");
    assert_eq!(pl.submit(&fl2, &buf2, &fl2.pi.clone(), &carol.pubkey()).err().unwrap().code(), Some(code::SPEND_BRAKE), "exit while braked");
    // ten minutes later (the slot unchanged: the brake reads the clock, not the slot)
    let t1 = t0 + 600;
    pl.set_time(t1);
    assert_eq!(pl.submit(&fl2, &buf2, &fl2.pi.clone(), &carol.pubkey()).err().unwrap().code(), Some(code::SPEND_BRAKE), "exit while braked, ten minutes in");
    // a call that fails for a reason other than the state (here a stale pause head) puts its link in the clear;
    // whoever lands that link first gets the effect the state gives it, which is the holder's: a release
    let ix = pl.brake_ix(&op.pubkey(), bc[2], pl.pause_chain[1]);
    pl.refused(&[ix], &[&op], code::PAUSE_PRE, "a release with a stale pause head: refused, its link now public");
    let ix = pl.brake_ix(&thief.pubkey(), bc[2], ph);
    let sr = pl.must(&[ix], &[&thief], "the public link landed by another: it releases, as the holder meant");
    measure(&format!("vp_brake release cu={}", sr.cu));
    assert_eq!(paused_word(&pl) >> 1, t1 as u64, "release ends the brake at the current time");
    // in the cooldown a call changes nothing, says so, and consumes its link
    let w = paused_word(&pl);
    let ix = pl.brake_ix(&op.pubkey(), bc[3], ph);
    let sc = pl.must(&[ix], &[&op], "a call in the cooldown");
    measure(&format!("vp_brake in the cooldown (no change) cu={}", sc.cu));
    assert!(sc.logs.iter().any(|l| l.contains(&format!("vp_brake: cooldown until {}, no change", t1 as u64 + vp::BRAKE_SECS))), "{:?}", sc.logs);
    assert_eq!(paused_word(&pl), w, "no change in the cooldown");
    assert_eq!(pl.commitment(), vp::pause_commit(&ph, &bc[3]), "the cooldown call consumed its link");
    let ix = pl.brake_ix(&op.pubkey(), bc[3], ph);
    pl.refused(&[ix], &[&op], code::PAUSE_PRE, "the same link twice");
    // the cooldown ends BRAKE_SECS after the release, exact to the second
    pl.set_time(t1 + vp::BRAKE_SECS as i64 - 1);
    let ix = pl.brake_ix(&op.pubkey(), bc[4], ph);
    pl.must(&[ix], &[&op], "a call one second before the end of the cooldown");
    assert_eq!(paused_word(&pl), w, "still the cooldown one second before its end");
    let t2 = t1 + vp::BRAKE_SECS as i64;
    pl.set_time(t2);
    let ix = pl.brake_ix(&op.pubkey(), bc[5], ph);
    pl.must(&[ix], &[&op], "a call at the end of the cooldown");
    assert_eq!(paused_word(&pl) >> 1, t2 as u64 + vp::BRAKE_SECS, "engaged again at the end of the cooldown");
    let ix = pl.brake_ix(&op.pubkey(), bc[6], ph);
    pl.must(&[ix], &[&op], "release");
    assert_eq!(paused_word(&pl) >> 1, t2 as u64);
    // a leaked deeper link: its holder reaches the next link by hashing, and can only step the brake as the state
    // says (here the cooldown: no change), once; and a brake link opens no deposit pause
    let mut x = bc[9];
    while sha(&x) != bc[6] {
        x = sha(&x);
    }
    assert_eq!(x, bc[7]);
    let w = paused_word(&pl);
    let ix = pl.pause_ix(&thief.pubkey(), x, bc[6]);
    pl.refused(&[ix], &[&thief], code::PAUSE_PRE, "a leaked brake link in vp_pause");
    let ix = pl.brake_ix(&thief.pubkey(), x, ph);
    pl.must(&[ix], &[&thief], "a leaked brake link in the cooldown");
    assert_eq!(paused_word(&pl), w, "a leaked link in the cooldown changes nothing");
    // the deposit pause toggles bit 0 only: the brake's end time survives it
    let ix = pl.pause_ix(&op.pubkey(), pl.pause_chain[3], bc[7]);
    pl.must(&[ix], &[&op], "deposit pause over a released brake");
    assert_eq!(paused_word(&pl), w | 1);
    let ix = pl.pause_ix(&op.pubkey(), pl.pause_chain[4], bc[7]);
    pl.must(&[ix], &[&op], "deposit resume");
    assert_eq!(paused_word(&pl), w);
    assert_eq!(pl.commitment(), vp::pause_commit(&pl.pause_chain[4], &bc[7]));

    let s2 = pl.submit(&fl2, &buf2, &fl2.pi.clone(), &carol.pubkey()).unwrap_or_else(|e| panic!("vjs 2: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(16)..]));
    measure(&format!("vp_vjs exit (different gaps) cu={} size={} accounts={}", s2.cu, s2.size, s2.accounts));
    assert_eq!(pl.bal(&carol.pubkey()), vexit, "the exit pays V_exit");
    assert_eq!(pl.monitor(), (0, 0), "monitor after the exit");
    // the limiter after the exit: this epoch's payouts and fees grow by V_exit and F (ix.rs:782-784)
    {
        let e2 = pl.slot / params[vp::P_E];
        let (lp0, lf0) = if rd(&saved, vp::C_LIM_EPOCH) == e2 { (rd(&saved, vp::C_LIM_PAY), rd(&saved, vp::C_LIM_FEE)) } else { (0, 0) };
        let c = pl.data(&cfgk);
        assert_eq!((rd(&c, vp::C_LIM_EPOCH), rd(&c, vp::C_LIM_PAY), rd(&c, vp::C_LIM_FEE)), (e2, lp0 + vexit, lf0 + f_), "the limiter after the exit");
    }

    // ---- donation step: 1 lamport to the vault and to the pot; everything still runs ----
    let p = pl.payer.pubkey();
    let (v, po) = (pl.vault(), pl.pot());
    pl.must(&[ix_transfer(&p, &v, 1), ix_transfer(&p, &po, 1)], &[], "donation");
    assert_eq!(pl.monitor(), (1, 1));
    pl.flush_all();
    assert_eq!(pl.monitor(), (1, 1), "after a flush that follows the donation");

    // ---- VJS 3 after the donation: alice's change pays dave, internal, then flush ----
    pl.warp(pl.slot + 760);
    let (_, row2) = pl.checkpoint();
    let (sk_d, _) = vjs::key("wp8-dave");
    let (out_d, _) = owned_output("dave", &sk_d, 400_000_000);
    let (out_c2, _) = owned_output("alice-change-2", &sk_a, in_chg.v - 400_000_000 - f_);
    let w3 = Witness { sk: sk_a, inputs: [vjs::dummy_input("wp8-d3"), in_chg], outputs: [out_d, out_c2], delta: 0 };
    pl.warp(pl.row(row2).2 + 3);
    let fl3 = pl.prove("pay-2", w3, row2, 0, none);
    // D12 + WP10c: this flow runs on a public pool buffer leased by the relayer, so the pool's own suite lands a
    // leased flow: the leased aggregate, then the lease record, then the reservations.
    let buf3 = pl.upload_leased(&fl3);
    let lr3 = lease_pda(&buf3);
    // T7 merge (2026-11-04): spend-brake's checks, moved from its per-flow upload onto this leased flow. A leased
    // submission that passes every lease check meets the brake as its only refusal.
    // spend brake: its end time ends it with no call, exact to the second (end patched one second ahead)
    let cfgk = pl.config();
    let w = rd(&pl.data(&cfgk), vp::C_PAUSED);
    let soon = pl.now() as u64 + 1;
    pl.patch(&cfgk, |d| d[vp::C_PAUSED..vp::C_PAUSED + 8].copy_from_slice(&((soon << 1) | (w & 1)).to_le_bytes()));
    assert_eq!(pl.submit_leased(&fl3, &buf3, &none, &|_| {}).err().unwrap().code(), Some(code::SPEND_BRAKE), "internal payment one second before the brake's end");
    // a negative clock: the vjs gate and vp_brake refuse it with BrakeState (the link is not consumed)
    pl.set_time(-1);
    assert_eq!(pl.submit_leased(&fl3, &buf3, &none, &|_| {}).err().unwrap().code(), Some(code::BRAKE_STATE), "a VJS under a negative clock");
    let opn = Keypair::new();
    pl.svm.airdrop(&opn.pubkey(), 1_000_000_000).unwrap();
    let c_before = pl.commitment();
    let ix = pl.brake_ix(&opn.pubkey(), pl.brake_chain[8], pl.pause_chain[4]);
    pl.refused(&[ix], &[&opn], code::BRAKE_STATE, "vp_brake under a negative clock");
    assert_eq!(pl.commitment(), c_before, "the link is not consumed");
    pl.set_time(soon as i64);
    // without the lease record (the per-flow layout), or naming the per-flow aggregate address: refused
    let e = pl
        .submit_leased(&fl3, &buf3, &none, &|a| {
            let i = a.iter().position(|m| m.pubkey == lr3).unwrap();
            a.remove(i);
        })
        .err()
        .expect("no lease record");
    assert!(e.code().is_some(), "no lease record: {:?}", e.err);
    let e = pl
        .submit_leased(&fl3, &buf3, &none, &|a| {
            let i = a.iter().position(|m| m.pubkey == lagg(&buf3, 1)).unwrap();
            a[i] = AccountMeta::new(agg(&buf3), false);
        })
        .err()
        .expect("per-flow aggregate");
    assert_eq!(e.code(), Some(6031), "the per-flow aggregate of a leased buffer: {:?}", e.err);
    let rel_before3 = pl.bal(&rel);
    let agg_rent3 = pl.bal(&lagg(&buf3, 1));
    assert_eq!(agg_rent3, pl.rent(105), "the leased aggregate's rent");
    // v_out = 0: the recipient account is not bound (ext takes zeros, ix.rs:719), so any account may stand there
    let stranger3 = Keypair::new().pubkey();
    let s3 = pl.submit_leased(&fl3, &buf3, &stranger3, &|_| {}).unwrap_or_else(|e| panic!("vjs 3: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(16)..]));
    measure(&format!("vp_vjs internal after donation, on a leased pool buffer cu={} size={} accounts={}", s3.cu, s3.size, s3.accounts));
    assert_eq!(pl.bal(&lagg(&buf3, 1)), 0, "the leased aggregate closed");
    assert_eq!(pl.bal(&stranger3), 0, "v_out = 0 pays nobody");
    assert!(pl.bal(&buf3) > 0, "the pool buffer stays, free for the next lease");
    // the lessee gets its share of F, the bond and the aggregate's rent back (and the reservations' rent and bonds);
    // it paid the stage writes, the reservation and the pool transaction
    assert!(pl.bal(&rel) + 100_000 >= rel_before3 + (f_ - 938) + 10_000_000 + agg_rent3, "lessee repaid");
    let mut acc = vec![AccountMeta::new(rel, true), AccountMeta::new(buf3, false), AccountMeta::new(lr3, false), AccountMeta::new_readonly(system_id(), false)];
    acc.extend((0..NUM_RECEIPTS as u8).map(|f| AccountMeta::new(lrcpt(&buf3, 2, f), false)));
    let mut data = disc("lease").to_vec();
    data.extend_from_slice(&10_000_000u64.to_le_bytes());
    data.extend_from_slice(&150u64.to_le_bytes());
    let relk = pl.relayer.insecure_clone();
    pl.must(&[Instruction { program_id: verifier_id(), accounts: acc, data }], &[&relk], "the buffer leased again: the pool tx released it");
    assert_eq!(pl.monitor(), (1, 1));
    pl.flush_all();

    // ---- window: a landing after t_hi ----
    let fl3b = fl3.clone();
    pl.warp(pl.row(row2).2 + params[vp::P_W] + 1);
    let buf3b = pl.upload(&fl3b, None);
    assert_eq!(pl.submit(&fl3b, &buf3b, &fl3b.pi.clone(), &none).err().unwrap().code(), Some(code::WINDOW), "after t_hi");

    // ---- configuration: invariants, delay ----
    let auth = pl.payer.insecure_clone();
    let prop = |pl: &mut Pool, pp: [u64; 32], who: &Keypair| {
        let mut a = vec![];
        for v in pp {
            a.extend_from_slice(&v.to_le_bytes());
        }
        a.extend_from_slice(&0u64.to_le_bytes()); // treasury share (point 19): 0
        a.extend_from_slice(&0u64.to_le_bytes()); // deposit fee bps (point 30): 0 in this test
        let ix = vp_ix("vp_config_propose", &who.pubkey(), vec![AccountMeta::new(pl.config(), false)], &a);
        pl.send(&[ix], &[who])
    };
    let mut bad = params;
    bad[vp::P_F] = 650_001; // F + V_exit above the era's V_min
    assert_eq!(prop(&mut pl, bad, &auth).err().unwrap().code(), Some(code::CONFIG), "F 650,001");
    let mut bad = params;
    bad[vp::P_F] = 1 << 40;
    assert_eq!(prop(&mut pl, bad, &auth).err().unwrap().code(), Some(code::VALUE_BOUND), "F >= 2^40");
    let mut bad = params;
    bad[vp::P_VMIN] = 2_300_000;
    assert_eq!(prop(&mut pl, bad, &auth).err().unwrap().code(), Some(code::CONFIG), "V_min raised");
    let mut bad = params;
    bad[vp::P_F] = 600_000; // without the matching V_exit
    assert_eq!(prop(&mut pl, bad, &auth).err().unwrap().code(), Some(code::CONFIG), "F without V_exit");
    let mut bad = params;
    bad[vp::P_DOORS] = 2_000_000; // a door at or below F + V_min + 5,469
    assert_eq!(prop(&mut pl, bad, &auth).err().unwrap().code(), Some(code::CONFIG), "door 0.002");
    let stranger = Keypair::new();
    pl.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    assert_eq!(prop(&mut pl, params, &stranger).err().unwrap().code(), Some(code::AUTHORITY), "not the authority");
    let mut good = params;
    good[vp::P_F] = 600_000;
    good[vp::P_VEXIT] = 1_500_000;
    let sprop = prop(&mut pl, good, &auth).unwrap();
    measure(&format!("vp_config_propose cu={}", sprop.cu));
    let t_prop = pl.now() as u64;
    assert_eq!(rd(&pl.data(&pl.config()), vp::C_PEND_AT), t_prop + params[vp::P_DELAY], "due P_DELAY seconds after the proposal");
    let apply = |pl: &Pool| vp_ix("vp_config_apply", &pl.payer.pubkey(), vec![AccountMeta::new(pl.config(), false)], &[]);
    let ix = apply(&pl);
    pl.refused(&[ix], &[], code::CONFIG_DELAY, "apply before the delay");
    // D5: the delay is in seconds; slots alone never make it due
    let slot0 = pl.slot;
    pl.warp(slot0 + params[vp::P_DELAY]);
    let ix = apply(&pl);
    pl.refused(&[ix], &[], code::CONFIG_DELAY, "P_DELAY slots later, the clock unchanged");
    pl.set_time((t_prop + params[vp::P_DELAY] - 1) as i64);
    let ix = apply(&pl);
    pl.refused(&[ix], &[], code::CONFIG_DELAY, "apply one second before the delay");
    // a pending time that is a slot (written before D5) is never applied, however late the clock
    let pend_off = vp::C_PEND_AT;
    let at = rd(&pl.data(&pl.config()), pend_off);
    for legacy in [518_393_453u64, vp::PEND_AT_MIN - 1] {
        pl.patch(&pl.config(), |d| d[pend_off..pend_off + 8].copy_from_slice(&legacy.to_le_bytes()));
        let ix = apply(&pl);
        pl.refused(&[ix], &[], code::CONFIG_DELAY, "a pre-D5 pending slot");
    }
    pl.patch(&pl.config(), |d| d[pend_off..pend_off + 8].copy_from_slice(&at.to_le_bytes()));
    pl.set_time((t_prop + params[vp::P_DELAY]) as i64);
    let ix = apply(&pl);
    let sa = pl.must(&[ix], &[], "apply at the delay, to the second");
    measure(&format!("vp_config_apply cu={}", sa.cu));
    assert_eq!(rd(&pl.data(&pl.config()), vp::C_PEND_AT), 0);
    let ix = apply(&pl);
    pl.refused(&[ix], &[], code::CONFIG_DELAY, "nothing pending");
    // the bound: P_DELAY at most 30 days; a clock before 2026 (or negative) cannot propose
    let mut over = good;
    over[vp::P_DELAY] = vp::P_DELAY_MAX + 1;
    assert_eq!(prop(&mut pl, over, &auth).err().unwrap().code(), Some(code::CONFIG), "P_DELAY above 30 days");
    let mut at_max = good;
    at_max[vp::P_DELAY] = vp::P_DELAY_MAX;
    prop(&mut pl, at_max, &auth).unwrap();
    let now_t = pl.now();
    for t in [vp::PEND_AT_MIN as i64 - 1, -1, i64::MIN] {
        pl.set_time(t);
        assert_eq!(prop(&mut pl, good, &auth).err().unwrap().code(), Some(code::CONFIG_DELAY), "a proposal under a clock before 2026");
    }
    pl.set_time(now_t);
    prop(&mut pl, good, &auth).unwrap(); // replaces the 30-day proposal (same params as applied)

    // ---- spend brake: exactly at the end of the cooldown, to the second (end patched) ----
    let cfgk = pl.config();
    let w = rd(&pl.data(&cfgk), vp::C_PAUSED);
    let now = pl.now() as u64;
    let end = now - vp::BRAKE_SECS;
    let op = Keypair::new();
    pl.svm.airdrop(&op.pubkey(), 1_000_000_000).unwrap();
    let ph = pl.pause_chain[4];
    pl.patch(&cfgk, |d| d[vp::C_PAUSED..vp::C_PAUSED + 8].copy_from_slice(&(((end + 1) << 1) | (w & 1)).to_le_bytes()));
    let ix = pl.brake_ix(&op.pubkey(), pl.brake_chain[8], ph);
    pl.must(&[ix], &[&op], "a call one second before the end of the cooldown");
    assert_eq!(rd(&pl.data(&cfgk), vp::C_PAUSED) >> 1, end + 1, "no change one second before the end of the cooldown");
    pl.patch(&cfgk, |d| d[vp::C_PAUSED..vp::C_PAUSED + 8].copy_from_slice(&((end << 1) | (w & 1)).to_le_bytes()));
    let ix = pl.brake_ix(&op.pubkey(), pl.brake_chain[9], ph);
    pl.must(&[ix], &[&op], "a call exactly at the end of the cooldown");
    assert_eq!(rd(&pl.data(&cfgk), vp::C_PAUSED) >> 1, now + vp::BRAKE_SECS, "engaged");
    // deposits stay open while spends are braked
    pl.deposit(&alice, 5_000_000, [6, 6, 6, 6]).expect("a deposit while the spend brake is engaged");
    let ix = pl.brake_ix(&op.pubkey(), pl.brake_chain[10], ph);
    pl.must(&[ix], &[&op], "release");
    assert_eq!(rd(&pl.data(&cfgk), vp::C_PAUSED) >> 1, now);

    // ---- queue full: 1,024 unflushed entries (head patched back) ----
    let qk = pl.queue;
    let qd = pl.data(&qk);
    let head = rd(&qd, vp::Q_HEAD);
    pl.patch(&qk, |d| {
        let t = head + 1024;
        d[vp::Q_TAIL..vp::Q_TAIL + 8].copy_from_slice(&t.to_le_bytes());
    });
    let ix = pl.deposit_ix(&alice.pubkey(), 5_000_000, [7, 7, 7, 7]);
    pl.refused(&[ix], &[&alice], code::QUEUE_FULL, "deposit with a full queue");
    pl.patch(&qk, |d| d.copy_from_slice(&qd));

    // ---- rollover: tree 0 at 2^22 - 1 positions, tree 1 open: the next deposit closes tree 0 ----
    let t0 = tree_pda(0, 0);
    pl.patch(&t0, |d| {
        let a = (1u64 << 22) - 1;
        d[vp::T_ASSIGNED..vp::T_ASSIGNED + 8].copy_from_slice(&a.to_le_bytes());
    });
    let (_, _, g_after) = pl.deposit(&alice, 5_000_000, [8, 8, 8, 8]).unwrap();
    assert_eq!(g_after, 1, "the close moved the deposit to tree 1");
    let t0d = pl.data(&t0);
    assert_eq!(rd(&t0d, vp::T_CLOSED), 1);
    // tree 2 not open: closing tree 1 is refused
    let t1 = tree_pda(0, 1);
    pl.patch(&t1, |d| {
        let a = (1u64 << 22) - 1;
        d[vp::T_ASSIGNED..vp::T_ASSIGNED + 8].copy_from_slice(&a.to_le_bytes());
    });
    let ix = pl.deposit_ix(&alice.pubkey(), 5_000_000, [9, 9, 9, 9]);
    pl.refused(&[ix], &[&alice], code::NEXT_TREE, "tree full, next tree not open");
    let _ = (out_bob, code::RECIPIENT);
}

/// The treasury share of F (founder 2026-10-04 point 19): proposed with the parameter block, applied only after
/// the delay, bounded by F - 2 kappa; one real-proof VJS per share value, with the balances that move.
const TREASURY: &str = "9MXYTFcskcyU5G7WGvhBwaNA5jeyg9aM95qjZPNLnLYb";

fn propose_ix(pl: &Pool, who: &Address, pp: [u64; 32], share: u64) -> Instruction {
    let mut a = vec![];
    for v in pp {
        a.extend_from_slice(&v.to_le_bytes());
    }
    a.extend_from_slice(&share.to_le_bytes());
    a.extend_from_slice(&0u64.to_le_bytes()); // deposit fee bps (point 30): 0 in the share tests
    vp_ix("vp_config_propose", who, vec![AccountMeta::new(pl.config(), false)], &a)
}

struct ShareRun {
    relayer: i128,
    treasury: i128,
    pot: i128,
    cu: u64,
    missing_treasury: Option<u32>,
}

fn treasury_run(tag: &str, share: u64) -> ShareRun {
    let mut pl = fresh_pool();
    let params = vp::launch_params();
    let treasury = Address::from_str(TREASURY).unwrap();
    pl.svm.airdrop(&treasury, 1_000_000_000).unwrap();
    if share > 0 {
        pl.set_time(T2026);
        let auth = pl.payer.insecure_clone();
        let ix = propose_ix(&pl, &auth.pubkey(), params, share);
        pl.must(&[ix], &[&auth], "propose share");
        assert_eq!(rd(&pl.data(&pl.config()), vp::C_TSHARE), 0, "{tag}: not active before apply");
        assert_eq!(rd(&pl.data(&pl.config()), vp::C_TSHARE_PEND), share);
        pl.after_delay(params[vp::P_DELAY]);
        let ix = vp_ix("vp_config_apply", &pl.payer.pubkey(), vec![AccountMeta::new(pl.config(), false)], &[]);
        pl.must(&[ix], &[], "apply share");
        assert_eq!(rd(&pl.data(&pl.config()), vp::C_TSHARE), share, "{tag}: active after apply");
    }
    let alice = depositor(&mut pl);
    let (sk_a, _) = vjs::key(&format!("ts-alice-{tag}"));
    let (sk_b, _) = vjs::key(&format!("ts-bob-{tag}"));
    let q_tail = rd(&pl.data(&pl.queue), vp::Q_TAIL);
    let mut note = deposit_note(&format!("ts-note-{tag}"), &sk_a, DOOR_1SOL, q_tail);
    let (_, seq, _) = pl.deposit(&alice, DOOR_1SOL, x_of(&note, &sk_a)).unwrap();
    note.idx = seq as u32;
    pl.flush_all();
    let (_, row0) = pl.checkpoint();
    let (f_, vmin) = (params[vp::P_F], params[vp::P_VMIN]);
    let (out_bob, _) = owned_output(&format!("ts-bob-out-{tag}"), &sk_b, vmin);
    let (out_chg, _) = owned_output(&format!("ts-chg-{tag}"), &sk_a, DOOR_1SOL - vmin - f_);
    let w = Witness { sk: sk_a, inputs: [note, vjs::dummy_input(&format!("ts-d-{tag}"))], outputs: [out_bob, out_chg], delta: 0 };
    pl.warp(pl.row(row0).2 + 10);
    let fl = pl.prove(&format!("treasury-{tag}"), w, row0, 0, Address::default());
    let buf = pl.upload(&fl, None);
    let none = Address::default();
    let rel = pl.relayer.insecure_clone();
    let mut missing_treasury = None;
    if share > 0 {
        // the share is not 0 and the treasury account is not named last: refused
        pl.stage(&rel, &fl.pi, fl.row, 0, &fl.nfs);
        let ix = pl.vjs_ix(&rel.pubkey(), 0, &none, &buf, &rel.pubkey());
        missing_treasury = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel).err().map(|e| e.code().unwrap_or(0));
        // another account named last: refused the same way
        pl.stage(&rel, &fl.pi, fl.row, 0, &fl.nfs);
        let mut ix = pl.vjs_ix(&rel.pubkey(), 0, &none, &buf, &rel.pubkey());
        ix.accounts.push(AccountMeta::new(alice.pubkey(), false));
        assert_eq!(pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel).err().map(|e| e.code()), Some(Some(code::ACCOUNT)), "{tag}: a wrong treasury");
    }
    let (r0, t0, p0) = (pl.bal(&rel.pubkey()) as i128, pl.bal(&treasury) as i128, pl.bal(&pl.pot()) as i128);
    pl.stage(&rel, &fl.pi, fl.row, 0, &fl.nfs);
    let (r1s, p1s) = (pl.bal(&rel.pubkey()) as i128, pl.bal(&pl.pot()) as i128);
    let mut ix = pl.vjs_ix(&rel.pubkey(), 0, &none, &buf, &rel.pubkey());
    if share > 0 {
        ix.accounts.push(AccountMeta::new(treasury, false));
    }
    let sent = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel).unwrap_or_else(|e| panic!("{tag}: vjs {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(12)..]));
    let _ = (r0, p0);
    ShareRun {
        relayer: pl.bal(&rel.pubkey()) as i128 - r1s,
        treasury: pl.bal(&treasury) as i128 - t0,
        pot: pl.bal(&pl.pot()) as i128 - p1s,
        cu: sent.cu,
        missing_treasury,
    }
}

#[test]
fn value_pool_treasury_share() {
    let params = vp::launch_params();
    let f_ = params[vp::P_F];
    // the bound: above F - 2 kappa refused at the proposal; F - 2 kappa itself accepted; not the authority refused
    let mut pl = fresh_pool();
    pl.set_time(T2026);
    let auth = pl.payer.insecure_clone();
    let ix = propose_ix(&pl, &auth.pubkey(), params, f_ - 2 * vp::KAPPA + 1);
    pl.refused(&[ix], &[&auth], code::CONFIG, "share above F - 2 kappa");
    let stranger = Keypair::new();
    pl.svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();
    let ix = propose_ix(&pl, &stranger.pubkey(), params, 1);
    pl.refused(&[ix], &[&stranger], code::AUTHORITY, "share by a stranger");
    let ix = propose_ix(&pl, &auth.pubkey(), params, f_ - 2 * vp::KAPPA);
    pl.must(&[ix], &[&auth], "share at the bound");
    // before the delay the apply is refused and the share stays 0
    let ix = vp_ix("vp_config_apply", &pl.payer.pubkey(), vec![AccountMeta::new(pl.config(), false)], &[]);
    pl.refused(&[ix], &[], code::CONFIG_DELAY, "apply before the delay");
    assert_eq!(rd(&pl.data(&pl.config()), vp::C_TSHARE), 0);

    let zero = treasury_run("zero", 0);
    let share = 100_000u64;
    let some = treasury_run("some", share);
    measure(&format!("vp_vjs internal, treasury share 0: cu={}; share {share} lamports with the treasury account: cu={} (cap 1,399,850; /1.46 = 958,801)", zero.cu, some.cu));
    assert_eq!(zero.treasury, 0, "share 0 pays the treasury nothing");
    assert_eq!(zero.pot, 2 * vp::KAPPA as i128);
    assert_eq!(some.pot, 2 * vp::KAPPA as i128);
    assert_eq!(some.treasury, share as i128, "the treasury gets exactly the share");
    assert_eq!(zero.relayer - some.relayer, share as i128, "the submitter gets the rest of F");
    assert_eq!(some.missing_treasury, Some(code::ACCOUNT), "share > 0 without the treasury account");
    assert!(some.cu <= 1_399_850 * 100 / 146);
    // a share above F - 2 kappa in the config (only reachable by a bad write; the proposal refuses it) fails closed
    let over = treasury_run_patched("over", f_ - 2 * vp::KAPPA + 1);
    assert_eq!(over, Some(code::CONFIG), "share above the bound at the VJS");
}

/// One VJS with the treasury share written straight into the config (bypassing the proposal's bound).
fn treasury_run_patched(tag: &str, share: u64) -> Option<u32> {
    let mut pl = fresh_pool();
    let params = vp::launch_params();
    let treasury = Address::from_str(TREASURY).unwrap();
    pl.svm.airdrop(&treasury, 1_000_000_000).unwrap();
    let cfg = pl.config();
    pl.patch(&cfg, |d| d[vp::C_TSHARE..vp::C_TSHARE + 8].copy_from_slice(&share.to_le_bytes()));
    let alice = depositor(&mut pl);
    let (sk_a, _) = vjs::key(&format!("ts-alice-{tag}"));
    let (sk_b, _) = vjs::key(&format!("ts-bob-{tag}"));
    let q_tail = rd(&pl.data(&pl.queue), vp::Q_TAIL);
    let mut note = deposit_note(&format!("ts-note-{tag}"), &sk_a, DOOR_1SOL, q_tail);
    let (_, seq, _) = pl.deposit(&alice, DOOR_1SOL, x_of(&note, &sk_a)).unwrap();
    note.idx = seq as u32;
    pl.flush_all();
    let (_, row0) = pl.checkpoint();
    let (f_, vmin) = (params[vp::P_F], params[vp::P_VMIN]);
    let (out_bob, _) = owned_output(&format!("ts-bob-out-{tag}"), &sk_b, vmin);
    let (out_chg, _) = owned_output(&format!("ts-chg-{tag}"), &sk_a, DOOR_1SOL - vmin - f_);
    let w = Witness { sk: sk_a, inputs: [note, vjs::dummy_input(&format!("ts-d-{tag}"))], outputs: [out_bob, out_chg], delta: 0 };
    pl.warp(pl.row(row0).2 + 10);
    let fl = pl.prove(&format!("treasury-{tag}"), w, row0, 0, Address::default());
    let buf = pl.upload(&fl, None);
    let rel = pl.relayer.insecure_clone();
    pl.stage(&rel, &fl.pi, fl.row, 0, &fl.nfs);
    let mut ix = pl.vjs_ix(&rel.pubkey(), 0, &Address::default(), &buf, &rel.pubkey());
    ix.accounts.push(AccountMeta::new(treasury, false));
    pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel).err().map(|e| e.code().unwrap_or(0))
}

/// A 2026 clock: the unix_timestamp devnet checkpoint row 8,715 recorded (read 2026-11-03).
const T2026: i64 = 1_793_746_844;

fn fresh_pool() -> Pool {
    let mut pl = Pool::new();
    pl.init_era(vp::launch_params());
    pl.open_tree(0).unwrap();
    pl.open_tree(1).unwrap();
    pl
}

fn depositor(pl: &mut Pool) -> Keypair {
    let k = Keypair::new();
    pl.svm.airdrop(&k.pubkey(), 900_000_000_000).unwrap();
    k
}

/// Flush cost per aligned batch size (SD 7.2, 6.3 note): transactions and CU.
#[test]
fn value_pool_flush_cu_per_batch() {
    let mut pl = fresh_pool();
    let al = depositor(&mut pl);
    let mut n = 0u64;
    // positions: 1 leaf at 0, 1 at 1, then 2 at 2, 4 at 4, 8 at 8, 16 at 16, 32 at 32
    for k in [1u64, 1, 2, 4, 8, 16, 32] {
        for _ in 0..k {
            n += 1;
            pl.deposit(&al, 5_000_000, [n, 1, 2, 3]).unwrap();
        }
        let payer = pl.payer.pubkey();
        let before = pl.bal(&payer);
        let cus = pl.flush_all();
        let paid = pl.bal(&payer) + 5_000 * cus.len() as u64 - before;
        measure(&format!(
            "flush batch of {k}: {} tx, cu {:?}, total {} CU, kappa paid {} lamports (469 x {k}), base fees {} lamports",
            cus.len(),
            cus,
            cus.iter().sum::<u64>(),
            paid,
            5_000 * cus.len() as u64
        ));
        assert_eq!(paid, 469 * k, "the pot pays kappa per flushed leaf");
        assert_eq!(pl.monitor(), (0, 0));
    }
}

/// The rollover (SD 7.2, 12.4 "Rollover"): close at fewer than two free
/// positions, checkpoint refused while the closed tree drains, final count
/// and root, the next checkpoint's row names tree 1.
#[test]
fn value_pool_rollover_drain_and_final() {
    let mut pl = fresh_pool();
    pl.check_roots = false;
    let al = depositor(&mut pl);
    let t0 = tree_pda(0, 0);
    let near = (1u64 << 22) - 4;
    pl.patch(&t0, |d| {
        for o in [vp::T_ASSIGNED, vp::T_LEAVES, vp::T_ROOT_COUNT] {
            d[o..o + 8].copy_from_slice(&near.to_le_bytes());
        }
    });
    for i in 0..3u64 {
        let (_, _, g) = pl.deposit(&al, 5_000_000, [i + 1, 0, 0, 0]).unwrap();
        assert_eq!(g, 0);
    }
    // 2^22 - 1 positions used: the next deposit closes tree 0 (one unused position)
    let (_, _, g) = pl.deposit(&al, 5_000_000, [9, 0, 0, 0]).unwrap();
    assert_eq!(g, 1);
    assert_eq!(rd(&pl.data(&t0), vp::T_CLOSED), 1);
    assert_eq!(rd(&pl.data(&t0), vp::T_FINAL), 0, "not final while its leaves are queued");
    let ix = pl.checkpoint_ix();
    pl.refused(&[ix], &[], 9114, "checkpoint while tree 0 drains");
    pl.flush_all();
    let t0d = pl.data(&t0);
    assert_eq!(rd(&t0d, vp::T_FINAL), 1);
    assert_eq!(rd(&t0d, vp::T_FCOUNT), (1 << 22) - 1);
    assert_eq!(&t0d[vp::T_FROOT..vp::T_FROOT + 32], &t0d[vp::T_ROOT..vp::T_ROOT + 32]);
    let (_, row) = pl.checkpoint();
    let (tree, count, _, _) = pl.row(row);
    assert_eq!((tree, count), (1, 1), "the row describes tree 1");
    // tree 2 may be opened now (current + 1), tree 3 not
    pl.open_tree(2).unwrap();
    assert_eq!(pl.open_tree(3).err().unwrap().code(), Some(9111));
    // open_tree with an account of the wrong size: refused
    let bad = Keypair::new();
    let p = pl.payer.pubkey();
    let r = pl.rent(nft::NFT_SIZE - 8);
    pl.must(&[ix_create(&p, &bad.pubkey(), r, (nft::NFT_SIZE - 8) as u64, &pool_id())], &[&bad], "create");
    let mut args = 0u64.to_le_bytes().to_vec();
    args.extend_from_slice(&3u32.to_le_bytes());
    let rem = vec![
        AccountMeta::new(pl.config(), false),
        AccountMeta::new(tree_pda(0, 3), false),
        AccountMeta::new(bad.pubkey(), false),
        AccountMeta::new_readonly(system_id(), false),
    ];
    pl.refused(&[vp_ix("vp_open_tree", &p, rem, &args)], &[], 9111, "open_tree wrong size");
    measure("rollover: tree 0 closed at 4,194,303 positions, drained, final; checkpoint refused while draining, accepted after with tree 1");
}

/// Era isolation (7.3 step 0, 7.5 open_era): era 1 closes era 0 to deposits;
/// an era-scoped account of era 0 in an era-1 instruction is refused.
#[test]
fn value_pool_era_isolation() {
    let mut pl = fresh_pool();
    let al = depositor(&mut pl);
    pl.deposit(&al, 5_000_000, [1, 1, 1, 1]).unwrap();
    pl.flush_all();
    let (q0, v0) = (pl.queue, pl.vault());
    pl.era = 1;
    pl.nfts.clear();
    pl.leaves.clear();
    pl.nfm.clear();
    pl.init_era(vp::launch_params());
    pl.open_tree(0).unwrap();
    pl.open_tree(1).unwrap();
    pl.era = 0;
    let q1 = pl.queue;
    pl.queue = q0;
    let ix = pl.deposit_ix(&al.pubkey(), 5_000_000, [2, 2, 2, 2]);
    pl.refused(&[ix], &[&al], 9140, "deposit into the closed era 0");
    pl.era = 1;
    pl.queue = q1;
    pl.deposit(&al, 5_000_000, [3, 3, 3, 3]).unwrap();
    // era 0's queue, vault or tree state in an era-1 deposit
    for (pos, acc, what) in [(4usize, q0, "era-0 queue"), (2, v0, "era-0 vault"), (5, tree_pda(0, 0), "era-0 tree state")] {
        let mut ix = pl.deposit_ix(&al.pubkey(), 5_000_000, [4, 4, 4, 4]);
        ix.accounts[pos] = AccountMeta::new(acc, false);
        pl.refused(&[ix], &[&al], 9100, what);
    }
    // a flush naming era 1's config with era 0's tree
    let rem = vec![
        AccountMeta::new_readonly(pl.config(), false),
        AccountMeta::new(pl.pot(), false),
        AccountMeta::new(pl.queue, false),
        AccountMeta::new(tree_pda(0, 0), false),
    ];
    let p = pl.payer.pubkey();
    pl.refused(&[vp_ix("vp_flush", &p, rem, &[])], &[], 9100, "flush with era 0's tree");
    pl.flush_all();
    assert_eq!(pl.monitor(), (0, 0));
}

/// Leases (6.9, 12.4 "Leases" and the fee-pot surplus): expire_lease before
/// expiry refused, after it the bond and the stale receipts' rent reach the
/// pot and its surplus counter, the monitor's pot difference stays 0.
#[test]
fn value_pool_expire_lease_surplus() {
    let mut pl = fresh_pool();
    let p = pl.payer.insecure_clone();
    let buf = Keypair::new();
    let r = pl.rent(BUFFER_BYTES);
    let lease_rec = Address::find_program_address(&[b"p01v2-lease", buf.pubkey().as_ref()], &verifier_id()).0;
    let ixs = vec![
        ix_create(&p.pubkey(), &buf.pubkey(), r, BUFFER_BYTES as u64, &verifier_id()),
        Instruction {
            program_id: verifier_id(),
            accounts: vec![
                AccountMeta::new(p.pubkey(), true),
                AccountMeta::new(buf.pubkey(), true),
                AccountMeta::new(lease_rec, false),
                AccountMeta::new_readonly(system_id(), false),
            ],
            data: disc("init_pool_buffer").to_vec(),
        },
    ];
    pl.must(&ixs, &[&buf], "init pool buffer");
    let rel = pl.relayer.insecure_clone();
    let bk = buf.pubkey();
    let lrc = move |n: u64, fr: u8| Address::find_program_address(&[b"p01v2-lrcpt", bk.as_ref(), &n.to_le_bytes(), &[fr]], &verifier_id()).0;
    let mut acc = vec![
        AccountMeta::new(rel.pubkey(), true),
        AccountMeta::new(buf.pubkey(), false),
        AccountMeta::new(lease_rec, false),
        AccountMeta::new_readonly(system_id(), false),
    ];
    for fr in 0..NUM_RECEIPTS as u8 {
        acc.push(AccountMeta::new(lrc(1, fr), false));
    }
    let mut data = disc("lease").to_vec();
    data.extend_from_slice(&10_000_000u64.to_le_bytes());
    data.extend_from_slice(&150u64.to_le_bytes());
    pl.must(&[Instruction { program_id: verifier_id(), accounts: acc, data }], &[&rel], "lease");
    let exp_ix = |pl: &Pool| {
        let mut rem = vec![
            AccountMeta::new_readonly(pl.config(), false),
            AccountMeta::new(pl.pot(), false),
            AccountMeta::new_readonly(verifier_id(), false),
            AccountMeta::new_readonly(bk, false),
            AccountMeta::new(lease_rec, false),
            AccountMeta::new_readonly(consumer(), false),
        ];
        for fr in 0..NUM_RECEIPTS as u8 {
            rem.push(AccountMeta::new(lrc(1, fr), false));
        }
        vp_ix("vp_expire_lease", &pl.payer.pubkey(), rem, &[])
    };
    let ix = exp_ix(&pl);
    assert!(pl.send(&[ix], &[]).is_err(), "expire_lease before expiry");
    let to = pl.slot + 151;
    pl.warp(to);
    let pot = pl.pot();
    let pot_before = pl.bal(&pot);
    // D12: the pool forwards what follows its 6 accounts (up to N_RCPT); one receipt of a flow never aggregated is
    // neither its aggregate nor its 20 receipts, so the verifier refuses it.
    {
        let mut ix = exp_ix(&pl);
        ix.accounts.truncate(ix.accounts.len() - (NUM_RECEIPTS - 1));
        assert!(pl.send(&[ix], &[]).is_err(), "expire_lease with one receipt of an unaggregated lease");
        assert_eq!(pl.bal(&pot), pot_before);
        let mut ix = exp_ix(&pl);
        ix.accounts.truncate(ix.accounts.len() - NUM_RECEIPTS);
        assert!(pl.send(&[ix], &[]).is_err(), "expire_lease with nothing after the 6 accounts");
    }
    let ix = exp_ix(&pl);
    let s = pl.must(&[ix], &[], "expire_lease after expiry");
    let moved = pl.bal(&pot) - pot_before;
    let surplus = rd(&pl.data(&pot), vp::POT_SURPLUS);
    measure(&format!("vp_expire_lease cu={} moved {moved} lamports to the pot (bond 10,000,000 + {} receipts' rent), surplus {surplus}", s.cu, vp::N_RCPT));
    assert_eq!(surplus, moved);
    assert!(moved > 10_000_000);
    assert_eq!(pl.monitor(), (0, 0), "monitor after expire_lease");

    // D12: an AGGREGATED lease expired through the pool. Lease 2 of the same buffer; its 20 receipts are marked
    // verified with one transcript state in place (the aggregation reads only that; the proofs are the verifier
    // suite's), the lessee aggregates, the lease expires: the pool forwards the one aggregate that follows its 6
    // accounts, and the verifier sends the bond and the aggregate's rent to the pot.
    let mut acc2 = vec![
        AccountMeta::new(rel.pubkey(), true),
        AccountMeta::new(bk, false),
        AccountMeta::new(lease_rec, false),
        AccountMeta::new_readonly(system_id(), false),
    ];
    let rs2: Vec<Address> = (0..NUM_RECEIPTS as u8).map(|fr| lrc(2, fr)).collect();
    acc2.extend(rs2.iter().map(|k| AccountMeta::new(*k, false)));
    let mut data = disc("lease").to_vec();
    data.extend_from_slice(&10_000_000u64.to_le_bytes());
    data.extend_from_slice(&150u64.to_le_bytes());
    pl.must(&[Instruction { program_id: verifier_id(), accounts: acc2, data }], &[&rel], "lease 2");
    for k in &rs2 {
        pl.patch(k, |d| {
            d[41] = 1;
            d[48..80].copy_from_slice(&[7u8; 32]);
        });
    }
    let lagg = move |n: u64| Address::find_program_address(&[b"p01v2-lagg", bk.as_ref(), &n.to_le_bytes()], &verifier_id()).0;
    let mut acc3 = vec![
        AccountMeta::new(rel.pubkey(), true),
        AccountMeta::new_readonly(bk, false),
        AccountMeta::new(lagg(2), false),
        AccountMeta::new_readonly(system_id(), false),
    ];
    acc3.extend(rs2.iter().map(|k| AccountMeta::new(*k, false)));
    acc3.push(AccountMeta::new_readonly(lease_rec, false));
    pl.must(&[Instruction { program_id: verifier_id(), accounts: acc3, data: disc("aggregate_receipts").to_vec() }], &[&rel], "aggregate lease 2");
    let agg_rent = pl.bal(&lagg(2));
    assert_eq!(agg_rent, pl.rent(105), "the aggregate's rent");
    let exp2 = |pl: &Pool, tail: &[Address]| {
        let mut rem = vec![
            AccountMeta::new_readonly(pl.config(), false),
            AccountMeta::new(pl.pot(), false),
            AccountMeta::new_readonly(verifier_id(), false),
            AccountMeta::new_readonly(bk, false),
            AccountMeta::new(lease_rec, false),
            AccountMeta::new_readonly(consumer(), false),
        ];
        rem.extend(tail.iter().map(|k| AccountMeta::new(*k, false)));
        vp_ix("vp_expire_lease", &pl.payer.pubkey(), rem, &[])
    };
    let to = pl.slot + 151;
    pl.warp(to);
    let pot_before = pl.bal(&pot);
    // The closed receipts, or the aggregate of another nonce (never written): refused, nothing moves.
    let ix = exp2(&pl, &rs2);
    assert!(pl.send(&[ix], &[]).is_err(), "expire an aggregated lease with its closed receipts");
    let ix = exp2(&pl, &[lagg(1)]);
    assert!(pl.send(&[ix], &[]).is_err(), "expire with another nonce's aggregate");
    assert_eq!(pl.bal(&pot), pot_before);
    let ix = exp2(&pl, &[lagg(2)]);
    let s = pl.must(&[ix], &[], "expire an aggregated lease");
    let moved2 = pl.bal(&pot) - pot_before;
    measure(&format!("vp_expire_lease of an aggregated lease cu={} moved {moved2} lamports to the pot (bond 10,000,000 + the aggregate's {agg_rent})", s.cu));
    assert_eq!(moved2, 10_000_000 + agg_rent);
    assert_eq!(rd(&pl.data(&pot), vp::POT_SURPLUS), surplus + moved2);
    assert_eq!(pl.bal(&lagg(2)), 0, "the aggregate closed");
    assert_eq!(pl.monitor(), (0, 0), "monitor after the aggregated expire_lease");
}

/// SD 12.4 nullifier tree (ix): an empty slot opened as the low leaf (index at
/// next_index, the (0, 0, 0) preimage, whose gap holds every value) is refused by
/// rule 3 (EmptySlot), so a landed nullifier cannot be inserted twice through it.
#[test]
fn value_pool_nf_empty_slot_low_leaf() {
    let mut pl = fresh_pool();
    let p = vp::launch_params();
    let al = depositor(&mut pl);
    let (sk, _) = vjs::key("wp8-empty");
    let mut n = deposit_note("wp8-empty-1sol", &sk, DOOR_1SOL, 0);
    let (_, q, _) = pl.deposit(&al, DOOR_1SOL, x_of(&n, &sk)).unwrap();
    n.idx = q as u32;
    pl.flush_all();
    pl.warp(pl.slot + 1);
    let (_, row0) = pl.checkpoint();
    pl.warp(pl.row(row0).2 + 5);
    let v = DOOR_1SOL - p[vp::P_F];
    let w = Witness { sk, inputs: [n, vjs::dummy_input("wp8-empty-d")], outputs: [vjs::output("e0", v - 300_000_000, 0), vjs::output("e1", 300_000_000, 0)], delta: 0 };
    let fl = pl.prove("empty-slot", w, row0, 0, Address::default());
    pl.land(&fl, "honest vjs");
    // replay through a forged empty slot: both witnesses at index next_index
    let m = &pl.nfm[0];
    let next = 3u64;
    assert_eq!(rd(&pl.data(&pl.nfts[0]), nft::N_NEXT), next);
    let forged = nft::Witness { index: next, value: [0u8; 32], next_index: 0, next_value: [0u8; 32], sibs: m.root_and_sibs(next).1 };
    let z = nft::zeros();
    let mut b = vec![];
    for x in &fl.pi {
        b.extend_from_slice(&x.to_le_bytes());
    }
    b.extend_from_slice(&fl.row.to_le_bytes());
    b.extend_from_slice(&m.root());
    b.extend_from_slice(&nft::encode_witness(&forged, &z));
    b.extend_from_slice(&nft::encode_witness(&forged, &z));
    let rel = pl.relayer.insecure_clone();
    let st = stage_pda(&rel.pubkey());
    for (k, chunk) in b.chunks(800).enumerate() {
        let mut args = ((k * 800) as u32).to_le_bytes().to_vec();
        args.extend_from_slice(&(chunk.len() as u32).to_le_bytes());
        args.extend_from_slice(chunk);
        let rem = vec![AccountMeta::new(st, false), AccountMeta::new_readonly(system_id(), false)];
        let ix = vp_ix("vp_stage_write", &rel.pubkey(), rem, &args);
        pl.must(&[ix], &[&rel], "stage_write forged");
    }
    let buf = pl.upload(&fl, None);
    let ix = pl.vjs_ix(&rel.pubkey(), 0, &Address::default(), &buf, &rel.pubkey());
    let e = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel).err().expect("forged empty slot refused");
    assert_eq!(e.code(), Some(9124), "rule 3 (EmptySlot)");
    // rule 1: the sentinel's pre-insert content (0, 0, 0) over the current root's path: not a member
    let m = &pl.nfm[0];
    let stale = nft::Witness { index: 0, value: [0u8; 32], next_index: 0, next_value: [0u8; 32], sibs: m.root_and_sibs(0).1 };
    let mut b2 = b[..320 + 8].to_vec();
    b2.extend_from_slice(&m.root());
    b2.extend_from_slice(&nft::encode_witness(&stale, &z));
    b2.extend_from_slice(&nft::encode_witness(&stale, &z));
    for (k, chunk) in b2.chunks(800).enumerate() {
        let mut args = ((k * 800) as u32).to_le_bytes().to_vec();
        args.extend_from_slice(&(chunk.len() as u32).to_le_bytes());
        args.extend_from_slice(chunk);
        let rem = vec![AccountMeta::new(st, false), AccountMeta::new_readonly(system_id(), false)];
        let ix = vp_ix("vp_stage_write", &rel.pubkey(), rem, &args);
        pl.must(&[ix], &[&rel], "stage_write stale");
    }
    let buf = pl.upload(&fl, None);
    let ix = pl.vjs_ix(&rel.pubkey(), 0, &Address::default(), &buf, &rel.pubkey());
    let e = pl.send_raw(&[ix_cu(CU_LIMIT), ix], &[&rel], &rel).err().expect("stale low leaf refused");
    assert_eq!(e.code(), Some(9125), "rule 1 (NotMember)");
    assert_eq!(pl.monitor(), (0, 0));
}

// ---- monthly envelopes (SUBS 4.7, 12.4) with real proofs ----

/// The envelope `env` created as `out` at position idx with rho = the creating
/// slot's nullifier, spent by branch rb (0 take-back, 1 draw).
fn env_in(env: &vjs::Envelope, out: &Output, nf: &[u64], idx: u32, rb: u64) -> Input {
    let mut i = env.input("wp8-env", out.v, idx, rb);
    i.psi = out.psi;
    i.r = out.r;
    i.s = out.r;
    i.rho = d4_of_bytes(&P2Digest::from_limbs(nf.try_into().unwrap()).unwrap().to_bytes());
    i
}

impl Pool {
    /// Whether the witness is in R_VJS against row `row` (a proof can be produced).
    fn producible(&self, w: Witness, row: u64) -> bool {
        self.producible_with(w, row, 0, &|_| {})
    }
    fn producible_with(&self, mut w: Witness, row: u64, v_out: u64, edit: &dyn Fn(&mut Public)) -> bool {
        let (rt, count, slot, _) = self.row(row);
        let leaves = &self.leaves[rt as usize][..count as usize];
        let (_, sibs) = vjs::tree(&leaves.iter().enumerate().map(|(i, l)| (i as u32, *l)).collect::<Vec<_>>());
        for inp in w.inputs.iter_mut() {
            if !inp.is_dummy() {
                inp.siblings = sibs[inp.idx as usize];
            }
        }
        let recs = records("producible");
        let mut base = launch_public(rt, self.era, slot, count, v_out);
        base.ext = vp::ix::ext_limbs(&self.config().to_bytes(), &[0u8; 32], &recs[..1344], &recs[1344..], self.era, rt).map(f);
        edit(&mut base);
        native::check(&w, &native::derive_public(&w, &base)).is_ok()
    }
    fn land(&mut self, fl: &Flow, what: &str) -> Sent {
        let buf = self.upload(fl, None);
        let none = Address::default();
        self.submit(fl, &buf, &fl.pi.clone(), &none).unwrap_or_else(|e| panic!("{what}: {:?} {:#?}", e.err, &e.logs[e.logs.len().saturating_sub(12)..]))
    }
    fn land_err(&mut self, fl: &Flow) -> Option<u32> {
        let buf = self.upload(fl, None);
        let none = Address::default();
        self.submit(fl, &buf, &fl.pi.clone(), &none).err().expect("refused").code()
    }
}

/// SUBS 12.4 monthly envelopes in litesvm with real proofs: an early draw cannot
/// be produced; the draw of two subscribers' envelopes in one VJS at the earliest
/// allowed epoch lands inside [t_lo, t_hi] with one output of 2P - F; the same
/// statement after t_hi is refused (window); an overdraw cannot be produced; a
/// second draw of a drawn envelope and a draw after a take-back are refused by
/// the nullifier tree; the take-back lands; the floors hold throughout (M11).
#[test]
fn value_pool_envelope_draws() {
    let mut pl = fresh_pool();
    let p = vp::launch_params();
    let (f_, w_) = (p[vp::P_F], p[vp::P_W]);
    const P: u64 = 50_000_000;
    let s1 = depositor(&mut pl);
    let s2 = depositor(&mut pl);
    // the subscribers' 1 SOL notes
    let k1 = vjs::envelope("wp8-a", 0).sk_s;
    let k2 = vjs::envelope("wp8-c", 0).sk_s;
    let mut n1 = deposit_note("wp8-sub1", &k1, DOOR_1SOL, 0);
    let mut n2 = deposit_note("wp8-sub2", &k2, DOOR_1SOL, 1);
    let (_, q1, _) = pl.deposit(&s1, DOOR_1SOL, x_of(&n1, &k1)).unwrap();
    let (_, q2, _) = pl.deposit(&s2, DOOR_1SOL, x_of(&n2, &k2)).unwrap();
    n1.idx = q1 as u32;
    n2.idx = q2 as u32;
    pl.flush_all();
    pl.warp(pl.slot + 1);
    let (_, row0) = pl.checkpoint();
    let s0 = pl.row(row0).2;
    // envelope A (sub 1, due at row 2), B (sub 1, due after row 1's window), C (sub 2, merchant of A, due at row 2)
    let t_a = s0 + 1520;
    let t_b = s0 + 760 + w_ + 1;
    let ea = vjs::envelope("wp8-a", t_a);
    let eb = vjs::envelope("wp8-a", t_b);
    let mut ec = vjs::envelope("wp8-c", t_a);
    ec.sk_d = ea.sk_d;
    ec.d_m = ea.d_m;
    ec.beta_m = ea.beta_m;
    ec.o_m = ea.o_m;
    let mut oa = vjs::output("wp8-env-a", P, 2);
    oa.o = ea.owner();
    let vb = DOOR_1SOL - P - f_;
    let mut ob = vjs::output("wp8-env-b", vb, 2);
    ob.o = eb.owner();
    let mut oc = vjs::output("wp8-env-c", P, 2);
    oc.o = ec.owner();
    let w = Witness { sk: k1, inputs: [n1, vjs::dummy_input("wp8-ed1")], outputs: [oa, ob], delta: 0 };
    pl.warp(s0 + 10);
    let cr1 = pl.prove("env-create-1", w, row0, 0, Address::default());
    let sc = pl.land(&cr1, "creation 1");
    measure(&format!("vp_vjs envelope creation cu={} size={}", sc.cu, sc.size));
    let w = Witness { sk: k2, inputs: [n2, vjs::dummy_input("wp8-ed2")], outputs: [oc, vjs::output("wp8-c-chg", vb, 0)], delta: 0 };
    let cr2 = pl.prove("env-create-2", w, row0, 0, Address::default());
    pl.land(&cr2, "creation 2");
    assert_eq!(pl.monitor(), (0, 0), "monitor after creations");
    // positions: deposits 0, 1; creation 1 outputs 2, 3; creation 2 outputs 4, 5
    let ia = env_in(&ea, &oa, &cr1.pi[4..8], 2, 1);
    let ib0 = env_in(&eb, &ob, &cr1.pi[8..12], 3, 0);
    let ib1 = env_in(&eb, &ob, &cr1.pi[8..12], 3, 1);
    let ic = env_in(&ec, &oc, &cr2.pi[4..8], 4, 1);
    pl.flush_all();
    let r1 = s0 + 760;
    pl.warp(r1);
    let (_, row1) = pl.checkpoint();
    pl.warp(r1 + 5);
    // early: a draw of A at row 1 (t_lo = t_due - 760) cannot be produced
    let draw_ac = |tag: &str, out: u64| Witness {
        sk: ea.sk_d,
        inputs: [ia, ic],
        outputs: [vjs::output(&format!("{tag}-svc"), out, 0), vjs::output(&format!("{tag}-z"), 2 * P - f_ - out, 0)],
        delta: 0,
    };
    assert!(!pl.producible(draw_ac("early", 2 * P - f_), row1), "early draw producible");
    // the take-back of B at row 1 (t_hi = t_due - 1) lands
    let wtb = Witness { sk: eb.sk_s, inputs: [ib0, vjs::dummy_input("wp8-tbd")], outputs: [vjs::output("wp8-tb", vb - f_, 0), vjs::output("wp8-tbz", 0, 0)], delta: 0 };
    let tb = pl.prove("env-takeback-b", wtb, row1, 0, Address::default());
    let st = pl.land(&tb, "take-back B");
    measure(&format!("vp_vjs envelope take-back cu={}", st.cu));
    // the earliest allowed epoch: row 2 with t_lo = t_due
    pl.flush_all();
    let r2 = r1 + 760;
    pl.warp(r2);
    let (_, row2) = pl.checkpoint();
    assert_eq!(pl.row(row2).2, t_a);
    // overdraw: 2P - F + 1 cannot be produced
    let mut over = draw_ac("over", 2 * P - f_);
    over.outputs[0].v += 1;
    assert!(!pl.producible(over, row2), "overdraw producible");
    let late = pl.prove("env-draw-late", draw_ac("late", 2 * P - f_ - 3_000_000), row2, 0, Address::default());
    let ok = pl.prove("env-draw-ac", draw_ac("ac", 2 * P - f_), row2, 0, Address::default());
    pl.warp(r2 + 5);
    let sd = pl.land(&ok, "draw of A and C");
    measure(&format!("vp_vjs envelope draw of two envelopes, one output 2P - F = {} cu={}", 2 * P - f_, sd.cu));
    assert_eq!(pl.monitor(), (0, 0), "monitor after the draw");
    pl.warp(r2 + w_ + 1);
    assert_eq!(pl.land_err(&late), Some(code::WINDOW), "draw after t_hi");
    // a second draw of A (later epoch) and a draw of B after its take-back: nullifier
    pl.flush_all();
    let r3 = r2 + w_ + 2;
    pl.warp(r3);
    let (_, row3) = pl.checkpoint();
    pl.warp(r3 + 5);
    let w2 = Witness { sk: ea.sk_d, inputs: [ia, vjs::dummy_input("wp8-dd")], outputs: [vjs::output("dd", P - f_, 0), vjs::output("ddz", 0, 0)], delta: 0 };
    let dd = pl.prove("env-double-draw", w2, row3, 0, Address::default());
    assert_eq!(dd.nfs[0], ok.nfs[0], "same envelope nullifier");
    assert_eq!(pl.land_err(&dd), Some(code::NOT_IN_GAP), "double draw");
    assert!(pl.row(row3).2 >= t_b);
    let wb = Witness { sk: eb.sk_d, inputs: [ib1, vjs::dummy_input("wp8-db")], outputs: [vjs::output("db", vb - f_, 0), vjs::output("dbz", 0, 0)], delta: 0 };
    let db = pl.prove("env-draw-after-takeback", wb, row3, 0, Address::default());
    assert_eq!(db.nfs[0], tb.nfs[0], "draw and take-back share the nullifier");
    assert_eq!(pl.land_err(&db), Some(code::NOT_IN_GAP), "draw after take-back");
    pl.flush_all();
    assert_eq!(pl.monitor(), (0, 0), "monitor at the end");
}

// =====================================================================================
// migrate_v1 and sweep_migrate (SD 7.4, 12.4 Migration; v1 stays alive, both an option).
// The v1 C7 buffers are planted as the v1 suites do (eras_and_depth.rs): on a cluster
// only the v1 verifier can write them.
// =====================================================================================

use anchor_lang::{AnchorDeserialize, AnchorSerialize, Discriminator};
use zk_shielded::errors::ZkShieldedError;
use zk_shielded::state::spend_root::resolve_pool_root;
use zk_shielded::state::{DenominatedPoolV3, MerkleTreeStateV3, NullifierRecord};

const V1_VERIFIER: &str = "DGY37k3Jt7cbrfNa9rxyLZVcFB7S7A2NqtVpkh9fWQvs";
const PROOF_BUF_DISC: [u8; 8] = [71, 133, 225, 94, 9, 130, 40, 161];
const P_GL: u64 = 0xFFFF_FFFF_0000_0001;
const TVL_CAP: u32 = 9108;
const MIG_RECIPIENT: u32 = 9142;
const MIG_POOL: u32 = 9143;
const SWEEP_LOW: u32 = 9144;
const MIG_CAP: u32 = 9145;

fn zk_err(e: ZkShieldedError) -> u32 {
    6000 + e as u32
}
fn apk(a: &Address) -> anchor_lang::prelude::Pubkey {
    anchor_lang::prelude::Pubkey::from(a.to_bytes())
}
fn nf32(n: u64) -> [u8; 32] {
    let mut b = [0u8; 32];
    b[..8].copy_from_slice(&n.to_le_bytes());
    b
}
fn mig_pda(era: u64, x: &[u64; 4]) -> Address {
    let mut xb = [0u8; 32];
    for i in 0..4 {
        xb[8 * i..8 * i + 8].copy_from_slice(&x[i].to_le_bytes());
    }
    pda(&[b"P01/v2/migrate", &era.to_le_bytes(), &xb])
}
fn era_args(era: u64, x: [u64; 4]) -> Vec<u8> {
    let mut a = era.to_le_bytes().to_vec();
    for l in x {
        a.extend_from_slice(&l.to_le_bytes());
    }
    a
}

struct V1 {
    pool: Address,
    tree: Address,
    denom: u64,
}
#[derive(Clone)]
struct V1Note {
    nf: u64,
    sub: u64,
    sibs: Vec<u64>,
    dirs: Vec<u8>,
    root: [u8; 32],
}

impl Pool {
    /// The REAL init_denominated_pool_v3, era 0.
    fn v1_pool(&mut self, mint: Address, denom: u64) -> V1 {
        let (p, _) = DenominatedPoolV3::pool_pda(&apk(&mint), denom, 0, &apk(&pool_id()));
        let pool = Address::from(p.to_bytes());
        let tree = Address::find_program_address(&[MerkleTreeStateV3::SEED_PREFIX, pool.as_ref()], &pool_id()).0;
        let mut data = disc("init_denominated_pool_v3").to_vec();
        data.extend_from_slice(&[0u8; 32]);
        data.extend_from_slice(mint.as_ref());
        data.extend_from_slice(&denom.to_le_bytes());
        data.extend_from_slice(&1u64.to_le_bytes());
        let rent_sysvar = Address::from_str("SysvarRent111111111111111111111111111111111").unwrap();
        let accounts = vec![
            AccountMeta::new(self.payer.pubkey(), true),
            AccountMeta::new(pool, false),
            AccountMeta::new(tree, false),
            AccountMeta::new_readonly(system_id(), false),
            AccountMeta::new_readonly(rent_sysvar, false),
        ];
        self.must(&[Instruction { program_id: pool_id(), accounts, data }], &[], "init_denominated_pool_v3");
        V1 { pool, tree, denom }
    }
    fn v1_state(&self, v: &V1) -> DenominatedPoolV3 {
        let d = self.data(&v.pool);
        let mut sl: &[u8] = &d[8..];
        DenominatedPoolV3::deserialize(&mut sl).unwrap()
    }
    /// A v1 note in `v`: its 11-level subtree root walked to a root the pool
    /// publishes, the pool's balance and counters as a v1 shield leaves them.
    fn v1_note(&mut self, v: &V1, nf: u64) -> V1Note {
        let mut st = self.v1_state(v);
        let levels = (st.tree_depth - 11) as usize;
        let sub = 1_000_000 + nf;
        let sibs: Vec<u64> = (0..levels as u64).map(|i| 7_000 + 31 * i + nf).collect();
        let dirs: Vec<u8> = (0..levels).map(|i| (i % 2) as u8).collect();
        let r = resolve_pool_root(sub, &sibs, &dirs, st.tree_depth).unwrap();
        let mut root = [0u8; 32];
        root[..8].copy_from_slice(&r.to_le_bytes());
        st.update_root(root);
        st.total_shielded += v.denom;
        st.note_count += 1;
        let mut acc: Account = self.svm.get_account(&v.pool).unwrap();
        let len = acc.data.len();
        let mut d = DenominatedPoolV3::DISCRIMINATOR.to_vec();
        st.serialize(&mut d).unwrap();
        d.resize(len, 0);
        acc.data = d;
        acc.lamports += v.denom;
        self.svm.set_account(v.pool, acc).unwrap();
        V1Note { nf, sub, sibs, dirs, root }
    }
    /// A verified C7 buffer (phase 1 and 2) over (nf, subtree root, sha256(payee)).
    fn c7_buffer(&mut self, authority: &Address, nf: u64, sub: u64, payee: &Address) -> Address {
        let mut pb = [0u8; 48];
        pb[..8].copy_from_slice(&nf.to_le_bytes());
        pb[8..16].copy_from_slice(&sub.to_le_bytes());
        pb[16..48].copy_from_slice(&sha(payee.as_ref()));
        let mut d = vec![0u8; 83];
        d[..8].copy_from_slice(&PROOF_BUF_DISC);
        d[8..40].copy_from_slice(authority.as_ref());
        d[40] = 7;
        d[49] = 1;
        d[50..82].copy_from_slice(&sha(&pb));
        d[82] = 1;
        let buf = Address::new_unique();
        let acc = Account { lamports: self.rent(83), data: d, owner: Address::from_str(V1_VERIFIER).unwrap(), executable: false, rent_epoch: 0 };
        self.svm.set_account(buf, acc).unwrap();
        buf
    }
    /// The v1 unshield v4 accounts and arguments (vp_migrate_v1 shares them).
    #[allow(clippy::too_many_arguments)]
    fn v1_ix(&self, name: &str, payer: &Address, v: &V1, n: &V1Note, nf: [u8; 32], buf: &Address, to: &Address, extra: &[u8], rem: Vec<AccountMeta>) -> Instruction {
        let nrec = Address::find_program_address(&[NullifierRecord::SEED_PREFIX, v.pool.as_ref(), nf.as_ref()], &pool_id()).0;
        let escrow = Address::find_program_address(&[b"fee_escrow", v.pool.as_ref()], &pool_id()).0;
        let mut data = disc(name).to_vec();
        data.extend_from_slice(&nf);
        data.extend_from_slice(&n.root);
        data.extend_from_slice(&n.sub.to_le_bytes());
        data.extend_from_slice(&(n.sibs.len() as u32).to_le_bytes());
        for s in &n.sibs {
            data.extend_from_slice(&s.to_le_bytes());
        }
        data.extend_from_slice(&(n.dirs.len() as u32).to_le_bytes());
        data.extend_from_slice(&n.dirs);
        data.extend_from_slice(to.as_ref());
        data.extend_from_slice(extra);
        let mut accounts = vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new(v.pool, false),
            AccountMeta::new_readonly(v.tree, false),
            AccountMeta::new(nrec, false),
            AccountMeta::new_readonly(*buf, false),
            AccountMeta::new_readonly(system_id(), false),
            AccountMeta::new_readonly(pool_id(), false),
            AccountMeta::new_readonly(pool_id(), false),
            AccountMeta::new_readonly(pool_id(), false),
            AccountMeta::new(escrow, false),
            AccountMeta::new(*to, false),
        ];
        accounts.extend(rem);
        Instruction { program_id: pool_id(), accounts, data }
    }
    fn unshield_ix(&self, payer: &Address, v: &V1, n: &V1Note, buf: &Address, to: &Address) -> Instruction {
        self.v1_ix("unshield_denominated_stark_v4", payer, v, n, nf32(n.nf), buf, to, &[], vec![])
    }
    #[allow(clippy::too_many_arguments)]
    fn migrate_ix(&self, payer: &Address, v: &V1, n: &V1Note, nf: [u8; 32], buf: &Address, to: &Address, era: u64, x: [u64; 4]) -> Instruction {
        let g = self.cur_tree();
        let rem = vec![
            AccountMeta::new(self.config(), false),
            AccountMeta::new(self.vault(), false),
            AccountMeta::new(self.pot(), false),
            AccountMeta::new(self.queue, false),
            AccountMeta::new(tree_pda(self.era, g), false),
            AccountMeta::new(tree_pda(self.era, g + 1), false),
            AccountMeta::new_readonly(sysvar_ixs(), false),
        ];
        self.v1_ix("vp_migrate_v1", payer, v, n, nf, buf, to, &era_args(era, x), rem)
    }
    fn sweep_ix(&self, who: &Address, era: u64, x: [u64; 4]) -> Instruction {
        let g = self.cur_tree();
        let rem = vec![
            AccountMeta::new(self.config(), false),
            AccountMeta::new(self.vault(), false),
            AccountMeta::new(self.pot(), false),
            AccountMeta::new(self.queue, false),
            AccountMeta::new(tree_pda(self.era, g), false),
            AccountMeta::new(tree_pda(self.era, g + 1), false),
            AccountMeta::new(mig_pda(era, &x), false),
            AccountMeta::new_readonly(sysvar_ixs(), false),
            AccountMeta::new_readonly(system_id(), false),
        ];
        vp_ix("vp_sweep_migrate", who, rem, &era_args(era, x))
    }
    /// The leaf the last instruction queued: checked against S_262(v, a, 1, seq, X)
    /// and recorded in the host model.
    fn take_mig_leaf(&mut self, seq: u64, v: u64, x: [u64; 4]) {
        let q = self.data(&self.queue);
        assert_eq!(rd(&q, vp::Q_TAIL), seq + 1, "one leaf queued");
        let o = vp::Q_ENTRIES + vp::Q_ENTRY * (seq % vp::Q_CAP) as usize;
        let a = vp::launch_params()[vp::P_ASSET];
        let m = [v, a, 1, seq, 0, 0, 0, x[0], x[1], x[2], x[3], 0, 0, 0, 0, 0, 0, 0, 0];
        let want = p01_poseidon2::hash::hash_elements(p01_poseidon2::hash::Domain::sponge(262).unwrap(), &m).unwrap().to_bytes();
        assert_eq!(&q[o..o + 32], &want[..], "the leaf is S_262(v, a, 1, seq, X) at v = {v}");
        let g = self.cur_tree();
        self.leaves[g as usize].push(d4_of_bytes(&want));
    }
    fn tin(&self) -> u128 {
        rd128(&self.data(&self.config()), vp::C_TOTAL_IN)
    }
    fn qtail(&self) -> u64 {
        rd(&self.data(&self.queue), vp::Q_TAIL)
    }
}

/// SD 12.4 Migration, with v1 alive: every refusal of the list, the honest
/// 1 SOL migration, the re-uploaded proof swept from the PDA, the sweep rules,
/// and a PDA of an earlier era swept into the current one.
#[test]
fn value_pool_migrate_v1_and_sweep() {
    let mut pl = fresh_pool();
    let sol = Address::from([0u8; 32]);
    let v1 = pl.v1_pool(sol, 1_000_000_000);
    let v05 = pl.v1_pool(sol, 500_000_000);
    let spl = pl.v1_pool(Address::new_unique(), 1_000_000_000);
    let mg = depositor(&mut pl);
    let other = depositor(&mut pl);
    let era = pl.era;
    let x = [11, 12, 13, 14];
    let to = mig_pda(era, &x);

    let a = pl.v1_note(&v1, 5_001);
    // a C7 proof bound to another payee
    let b = pl.c7_buffer(&mg.pubkey(), a.nf, a.sub, &other.pubkey());
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &a, nf32(a.nf), &b, &to, era, x);
    pl.refused(&[ix], &[&mg], zk_err(ZkShieldedError::InvalidProof), "migrate_v1 bound to another payee");
    // the proof of PDA(era, X) replayed with a swapped X
    let b = pl.c7_buffer(&mg.pubkey(), a.nf, a.sub, &to);
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &a, nf32(a.nf), &b, &to, era, [21, 22, 23, 24]);
    pl.refused(&[ix], &[&mg], MIG_RECIPIENT, "migrate_v1 with a swapped X");
    // the PDA of a swapped X named as recipient: the proof does not bind it
    let to2 = mig_pda(era, &[21, 22, 23, 24]);
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &a, nf32(a.nf), &b, &to2, era, [21, 22, 23, 24]);
    pl.refused(&[ix], &[&mg], zk_err(ZkShieldedError::InvalidProof), "migrate_v1 recipient re-pointed");
    // canonicalisation: upper 24 bytes not zero; the second encoding n + p
    let mut hi = nf32(a.nf);
    hi[9] = 1;
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &a, hi, &b, &to, era, x);
    pl.refused(&[ix], &[&mg], zk_err(ZkShieldedError::InvalidProof), "nullifier upper bytes");
    let bp = pl.c7_buffer(&mg.pubkey(), a.nf + P_GL, a.sub, &to);
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &a, nf32(a.nf + P_GL), &bp, &to, era, x);
    pl.refused(&[ix], &[&mg], zk_err(ZkShieldedError::SpendNonCanonicalFelt), "nullifier n + p");
    // an invented leaf: eleven attacker-built levels, a root the pool never published
    let mut fake = a.clone();
    fake.sub = 424_242;
    let fr = resolve_pool_root(fake.sub, &fake.sibs, &fake.dirs, pl.v1_state(&v1).tree_depth).unwrap();
    fake.root = nf32(fr);
    let bf = pl.c7_buffer(&mg.pubkey(), 777_001, fake.sub, &to);
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &fake, nf32(777_001), &bf, &to, era, x);
    pl.refused(&[ix], &[&mg], zk_err(ZkShieldedError::InvalidMerkleRoot), "invented leaf");
    // a native pool outside {0.1, 1, 10} SOL (0.5 SOL) and an SPL-token pool (the
    // 0.1, 1 and 10 SOL pools: value_pool_v1_pool_* below, founder 2026-10-04 point 4)
    let n05 = pl.v1_note(&v05, 5_002);
    let b05 = pl.c7_buffer(&mg.pubkey(), n05.nf, n05.sub, &to);
    let ix = pl.migrate_ix(&mg.pubkey(), &v05, &n05, nf32(n05.nf), &b05, &to, era, x);
    pl.refused(&[ix], &[&mg], MIG_POOL, "migrate_v1 from a 0.5 SOL pool");
    // a migrate_v1 naming another era than the current one (its PDA, its proof)
    let to_e1 = mig_pda(1, &x);
    let b_e1 = pl.c7_buffer(&mg.pubkey(), a.nf, a.sub, &to_e1);
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &a, nf32(a.nf), &b_e1, &to_e1, 1, x);
    pl.refused(&[ix], &[&mg], MIG_RECIPIENT, "migrate_v1 naming era 1 while era 0 is current");
    let nspl = pl.v1_note(&spl, 5_003);
    let bspl = pl.c7_buffer(&mg.pubkey(), nspl.nf, nspl.sub, &to);
    let ix = pl.migrate_ix(&mg.pubkey(), &spl, &nspl, nf32(nspl.nf), &bspl, &to, era, x);
    pl.refused(&[ix], &[&mg], MIG_POOL, "migrate_v1 from an SPL-token pool");
    // paused, then the stage TVL cap
    let cfg = pl.config();
    let bh0 = pl.brake_chain[0];
    let pause = |pl: &Pool, pre: [u8; 32], who: &Address| pl.pause_ix(who, pre, bh0);
    let (p1, p2) = (pl.pause_chain[1], pl.pause_chain[2]);
    let ix = pause(&pl, p1, &mg.pubkey());
    pl.must(&[ix], &[&mg], "pause");
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &a, nf32(a.nf), &b, &to, era, x);
    pl.refused(&[ix], &[&mg], code::PAUSED, "migrate_v1 while paused");
    pl.svm.airdrop(&mig_pda(era, &[1, 1, 1, 1]), 995_000_000).unwrap();
    let ix = pl.sweep_ix(&other.pubkey(), era, [1, 1, 1, 1]);
    pl.refused(&[ix], &[&other], code::PAUSED, "sweep while paused");
    let ix = pause(&pl, p2, &mg.pubkey());
    pl.must(&[ix], &[&mg], "resume");
    let tvl_off = vp::C_P + 8 * vp::P_TVL;
    let cap = rd(&pl.data(&cfg), tvl_off);
    let room = (pl.tin() - rd128(&pl.data(&cfg), vp::C_TOTAL_OUT)) as u64 + 999_999_999;
    pl.patch(&cfg, |d| d[tvl_off..tvl_off + 8].copy_from_slice(&room.to_le_bytes()));
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &a, nf32(a.nf), &b, &to, era, x);
    pl.refused(&[ix], &[&mg], TVL_CAP, "migrate_v1 above the TVL cap");
    let room2 = room - 999_999_999 + 994_999_999;
    pl.patch(&cfg, |d| d[tvl_off..tvl_off + 8].copy_from_slice(&room2.to_le_bytes()));
    let ix = pl.sweep_ix(&other.pubkey(), era, [1, 1, 1, 1]);
    pl.refused(&[ix], &[&other], TVL_CAP, "sweep above the TVL cap");
    pl.patch(&cfg, |d| d[tvl_off..tvl_off + 8].copy_from_slice(&cap.to_le_bytes()));

    // the honest migration: exactly 1 SOL from the v1 pool to the vault, total_in and the leaf;
    // it runs while the spend brake is engaged (2026-11-03: the brake stops spends, never deposits)
    let ix = pl.brake_ix(&mg.pubkey(), pl.brake_chain[1], p2);
    pl.must(&[ix], &[&mg], "engage the brake");
    let (pool_l, vault_l, tin, seq) = (pl.bal(&v1.pool), pl.bal(&pl.vault()), pl.tin(), pl.qtail());
    let st0 = pl.v1_state(&v1);
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &a, nf32(a.nf), &b, &to, era, x);
    let s = pl.must(&[ix], &[&mg], "migrate_v1 while the spend brake is engaged");
    let ix = pl.brake_ix(&mg.pubkey(), pl.brake_chain[2], p2);
    pl.must(&[ix], &[&mg], "release the brake");
    measure(&format!("vp_migrate_v1 cu={} size={} accounts={}", s.cu, s.size, s.accounts));
    let st1 = pl.v1_state(&v1);
    assert_eq!(pool_l - pl.bal(&v1.pool), 1_000_000_000, "v1 pool lamports fall by exactly 1 SOL");
    assert_eq!(pl.bal(&pl.vault()) - vault_l, 1_000_000_000, "vault grows by exactly 1 SOL");
    assert_eq!(pl.tin() - tin, 1_000_000_000, "total_in grows by exactly 1 SOL");
    assert_eq!((st0.total_shielded - st1.total_shielded, st0.note_count - st1.note_count), (1_000_000_000, 1));
    assert_eq!(pl.bal(&to), 0, "nothing paid to the migration PDA");
    pl.take_mig_leaf(seq, 1_000_000_000, x);
    // the per-epoch migration cap: 1.5 SOL; 1 SOL migrated this epoch, a second 1 SOL refused
    let mig_off = vp::C_P + 8 * vp::P_MIGCAP;
    let mcap = rd(&pl.data(&cfg), mig_off);
    pl.patch(&cfg, |d| d[mig_off..mig_off + 8].copy_from_slice(&1_500_000_000u64.to_le_bytes()));
    let n6 = pl.v1_note(&v1, 5_006);
    let x6 = [61, 62, 63, 64];
    let to6 = mig_pda(era, &x6);
    let b6 = pl.c7_buffer(&mg.pubkey(), n6.nf, n6.sub, &to6);
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &n6, nf32(n6.nf), &b6, &to6, era, x6);
    pl.refused(&[ix], &[&mg], MIG_CAP, "migrate_v1 past the epoch's migration cap");
    pl.patch(&cfg, |d| d[mig_off..mig_off + 8].copy_from_slice(&mcap.to_le_bytes()));
    let seq6 = pl.qtail();
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &n6, nf32(n6.nf), &b6, &to6, era, x6);
    pl.must(&[ix], &[&mg], "the same migrate_v1 under the launch cap");
    pl.take_mig_leaf(seq6, 1_000_000_000, x6);
    // the same NullifierRecord: no unshield after a migration, no second migration
    let bu = pl.c7_buffer(&mg.pubkey(), a.nf, a.sub, &other.pubkey());
    let ix = pl.unshield_ix(&mg.pubkey(), &v1, &a, &bu, &other.pubkey());
    assert!(pl.send(&[ix], &[&mg]).is_err(), "v1 unshield after migrate_v1 accepted");
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &a, nf32(a.nf), &b, &to, era, x);
    assert!(pl.send(&[ix], &[&mg]).is_err(), "migrate_v1 replayed");
    // an unshield first, then migrate_v1 of the same note
    let n2 = pl.v1_note(&v1, 5_004);
    let r = Keypair::new().pubkey();
    let bu = pl.c7_buffer(&mg.pubkey(), n2.nf, n2.sub, &r);
    let ix = pl.unshield_ix(&mg.pubkey(), &v1, &n2, &bu, &r);
    pl.must(&[ix], &[&mg], "v1 unshield (v1 alive)");
    let bm = pl.c7_buffer(&mg.pubkey(), n2.nf, n2.sub, &to);
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &n2, nf32(n2.nf), &bm, &to, era, x);
    assert!(pl.send(&[ix], &[&mg]).is_err(), "migrate_v1 after the unshield accepted");

    // the migrant's public proof re-uploaded by another key and consumed by the
    // ordinary v1 unshield to PDA(era, X3): the payout lands at the PDA, sweep_migrate recovers it
    let x3 = [31, 32, 33, 34];
    let to3 = mig_pda(era, &x3);
    let n3 = pl.v1_note(&v1, 5_005);
    let b3 = pl.c7_buffer(&other.pubkey(), n3.nf, n3.sub, &to3);
    let ix = pl.unshield_ix(&other.pubkey(), &v1, &n3, &b3, &to3);
    pl.must(&[ix], &[&other], "v1 unshield of the migrant's proof to the PDA");
    assert_eq!(pl.bal(&to3), 995_000_000, "the v1 payout at the PDA");
    let (vault_l, tin, seq) = (pl.bal(&pl.vault()), pl.tin(), pl.qtail());
    let s = pl.must(&[pl.sweep_ix(&other.pubkey(), era, x3)], &[&other], "sweep_migrate");
    measure(&format!("vp_sweep_migrate cu={} size={} accounts={}", s.cu, s.size, s.accounts));
    assert_eq!(pl.bal(&pl.vault()) - vault_l, 995_000_000);
    assert_eq!(pl.tin() - tin, 995_000_000);
    assert_eq!(pl.bal(&to3), 0);
    pl.take_mig_leaf(seq, 995_000_000, x3);
    pl.refused(&[pl.sweep_ix(&other.pubkey(), era, x3)], &[&other], SWEEP_LOW, "second sweep");
    let bm3 = pl.c7_buffer(&mg.pubkey(), n3.nf, n3.sub, &to3);
    let ix = pl.migrate_ix(&mg.pubkey(), &v1, &n3, nf32(n3.nf), &bm3, &to3, era, x3);
    assert!(pl.send(&[ix], &[&mg]).is_err(), "migrate_v1 of a note swept already");

    // the sweep rules: below 99,500,000; 1.5 SOL; 995,500,000 (dust to the pot surplus);
    // 9,950,000,000 (the 10 SOL pool's payout, founder 2026-10-04 point 4); 2^40
    let p = pl.payer.insecure_clone();
    let fund = |pl: &mut Pool, x: [u64; 4], l: u64| {
        let ix = ix_transfer(&p.pubkey(), &mig_pda(era, &x), l);
        pl.must(&[ix], &[], "fund a migration PDA");
    };
    fund(&mut pl, [41, 0, 0, 0], 99_499_999);
    pl.refused(&[pl.sweep_ix(&other.pubkey(), era, [41, 0, 0, 0])], &[&other], SWEEP_LOW, "sweep below 99,500,000");
    let cases: [([u64; 4], u64, u64, u64, u64); 5] = [
        ([42, 0, 0, 0], 1_500_000_000, 995_000_000, 505_000_000, 0),
        ([43, 0, 0, 0], 995_500_000, 995_000_000, 0, 500_000),
        ([45, 0, 0, 0], 9_950_000_000, 9_950_000_000, 0, 0),
        ([46, 0, 0, 0], 9_949_999_999, 995_000_000, 8_954_999_999, 0),
        ([44, 0, 0, 0], 1 << 40, 9_950_000_000, (1 << 40) - 9_950_000_000, 0),
    ];
    for (xx, held, moved, left, dust) in cases {
        fund(&mut pl, xx, held);
        let (vault_l, surplus, seq) = (pl.bal(&pl.vault()), rd(&pl.data(&pl.pot()), vp::POT_SURPLUS), pl.qtail());
        pl.must(&[pl.sweep_ix(&other.pubkey(), era, xx)], &[&other], "sweep");
        assert_eq!(pl.bal(&pl.vault()) - vault_l, moved, "sweep of {held}");
        assert_eq!(pl.bal(&mig_pda(era, &xx)), left, "left at the PDA after a sweep of {held}");
        assert_eq!(rd(&pl.data(&pl.pot()), vp::POT_SURPLUS) - surplus, dust, "pot surplus after a sweep of {held}");
        pl.take_mig_leaf(seq, moved, xx);
    }
    pl.must(&[pl.sweep_ix(&other.pubkey(), era, [44, 0, 0, 0])], &[&other], "second sweep of 2^40");
    let seq = pl.qtail() - 1;
    pl.svm.expire_blockhash();
    pl.take_mig_leaf(seq, 9_950_000_000, [44, 0, 0, 0]);
    pl.flush_all();
    assert_eq!(pl.monitor(), (0, 0), "monitor after the migrations and sweeps");

    // a PDA of era 0 swept after era 1 replaced it: into era 1's vault, total_in and tree
    let x5 = [51, 52, 53, 54];
    fund(&mut pl, x5, 995_000_000);
    pl.era = 1;
    pl.nfts.clear();
    pl.leaves.clear();
    pl.nfm.clear();
    pl.init_era(vp::launch_params());
    pl.open_tree(0).unwrap();
    pl.open_tree(1).unwrap();
    let (vault_l, tin, seq) = (pl.bal(&pl.vault()), pl.tin(), pl.qtail());
    pl.must(&[pl.sweep_ix(&other.pubkey(), 0, x5)], &[&other], "sweep of an era-0 PDA into era 1");
    assert_eq!((pl.bal(&pl.vault()) - vault_l, pl.tin() - tin), (995_000_000, 995_000_000));
    pl.take_mig_leaf(seq, 995_000_000, x5);
    // a PDA of a later era than the current one: refused
    fund(&mut pl, x5, 995_000_000);
    let mut ix = pl.sweep_ix(&other.pubkey(), 0, x5);
    ix.accounts[7] = AccountMeta::new(mig_pda(2, &x5), false);
    ix.data[8..16].copy_from_slice(&2u64.to_le_bytes());
    pl.svm.airdrop(&mig_pda(2, &x5), 995_000_000).unwrap();
    pl.refused(&[ix], &[&other], MIG_RECIPIENT, "sweep of a later era's PDA");
    pl.flush_all();
    assert_eq!(pl.monitor(), (0, 0), "era 1 monitor");
}
