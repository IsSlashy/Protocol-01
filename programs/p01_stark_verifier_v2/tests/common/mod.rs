//! Shared rig of the verifier-v2 litesvm suites: the real .so of the program
//! (and the test-only consumer mock at zk_shielded's address, which forwards
//! finalize and expire_lease by CPI signed by the consumer PDA, as the pool
//! does), instruction builders, flows, and real VJS proofs from the v2/vjs
//! prover (its test scenarios, `v2/vjs/tests/common`).
#![allow(dead_code)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::{Arc, Mutex, OnceLock};

use litesvm::LiteSVM;
use p01_compact_v2::envelope::buffer_account_bytes;
use p01_compact_v2::layout::chunk_range;
use p01_compact_v2::params::{ProfileV61, RECORD_BYTES};
use p01_compact_v2::prover::{prove, prove_with_fault, AirProver, Fault, ProverInput, Trace, TraceLde};
use p01_compact_v2::shape::{FixedArray, Shape};
use p01_compact_v2::statement::{digest_for_proof, PublicStatement};
use p01_compact_v2::{air::AirV2, Error, Ext, EXT_BYTES};
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::VjsAir;
use sha2::{Digest, Sha256};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_instruction_error::InstructionError;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;

#[path = "../../../../v2/vjs/tests/common/mod.rs"]
pub mod vjs;

pub type S = ProfileV61;
pub const NUM_FRAGMENTS: usize = <S as Shape>::NUM_FRAGMENTS;
pub const NUM_PARTS: usize = p01_vjs::air::PHASE2_PARTS;
pub const NUM_RECEIPTS: usize = NUM_FRAGMENTS + NUM_PARTS;
/// A fragment receipt is 80 bytes; a phase-2 part receipt adds the part's
/// value, an F_p^4 element (EXT_BYTES = 32): 112 bytes.
pub fn receipt_len(f: usize) -> usize {
    if f < NUM_FRAGMENTS {
        80
    } else {
        80 + EXT_BYTES
    }
}
pub const NUM_CHUNKS: usize = <S as Shape>::NUM_CHUNKS;
pub const BUFFER_BYTES: usize = buffer_account_bytes::<S>();
pub const CU_LIMIT: u32 = 1_400_000;
/// What a program gets per transaction (SPEC-DELTA 2.2).
pub const CU_CAP: u64 = 1_399_850;
pub const LEASE_BOND: u64 = 10_000_000;

pub fn verifier_id() -> Address {
    Address::from_str("DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN").unwrap()
}
pub fn pool_id() -> Address {
    Address::from_str("GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c").unwrap()
}
pub fn system_id() -> Address {
    Address::from_str("11111111111111111111111111111111").unwrap()
}
pub fn compute_budget_id() -> Address {
    Address::from_str("ComputeBudget111111111111111111111111111111").unwrap()
}
pub fn consumer_pda() -> Address {
    Address::find_program_address(&[b"p01v2-consumer"], &pool_id()).0
}

/// The fixed submitter of the fixtures (the relayer key that signs the pool
/// transaction, and the lessee of leased buffers).
pub fn submitter() -> Keypair {
    Keypair::new_from_array([0x11; 32])
}

// ---- artifacts ---------------------------------------------------------------------

pub fn sbf_dir() -> PathBuf {
    match std::env::var("P01_SBF_OUT_DIR") {
        Ok(d) => PathBuf::from(d),
        Err(_) => PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/sbf-litesvm/deploy"),
    }
}

pub fn so_bytes(name: &str) -> Vec<u8> {
    let p = sbf_dir().join(format!("{name}.so"));
    std::fs::read(&p).unwrap_or_else(|e| panic!("add_program: {}: {e}", p.display()))
}

pub fn sha256_hex(b: &[u8]) -> String {
    Sha256::digest(b).iter().map(|x| format!("{x:02x}")).collect()
}

// ---- instruction data ---------------------------------------------------------------

pub fn disc(name: &str) -> [u8; 8] {
    let h = Sha256::digest(format!("global:{name}").as_bytes());
    let mut d = [0u8; 8];
    d.copy_from_slice(&h[..8]);
    d
}

pub fn per_flow_receipt(buffer: &Address, f: u8) -> Address {
    Address::find_program_address(&[b"p01v2-rcpt", buffer.as_ref(), &[f]], &verifier_id()).0
}
pub fn leased_receipt(buffer: &Address, nonce: u64, f: u8) -> Address {
    Address::find_program_address(&[b"p01v2-lrcpt", buffer.as_ref(), &nonce.to_le_bytes(), &[f]], &verifier_id()).0
}
pub fn lease_record(buffer: &Address) -> Address {
    Address::find_program_address(&[b"p01v2-lease", buffer.as_ref()], &verifier_id()).0
}
/// D12: the aggregate receipt of a per-flow buffer, and of a leased buffer's nonce.
pub fn per_flow_aggregate(buffer: &Address) -> Address {
    Address::find_program_address(&[b"p01v2-agg", buffer.as_ref()], &verifier_id()).0
}
pub fn leased_aggregate(buffer: &Address, nonce: u64) -> Address {
    Address::find_program_address(&[b"p01v2-lagg", buffer.as_ref(), &nonce.to_le_bytes()], &verifier_id()).0
}
/// D12 layout (program constants): discriminator 8, buffer 32, bump 1, state 32, parts' sum 32.
pub const AGGREGATE_BYTES: usize = 105;
pub const AGG_STATE: usize = 41;
pub const AGG_SUM: usize = 73;

pub fn ix_create_account(from: &Address, to: &Address, lamports: u64, space: u64, owner: &Address) -> Instruction {
    let mut data = vec![0u8, 0, 0, 0];
    data.extend_from_slice(&lamports.to_le_bytes());
    data.extend_from_slice(&space.to_le_bytes());
    data.extend_from_slice(owner.as_ref());
    Instruction { program_id: system_id(), accounts: vec![AccountMeta::new(*from, true), AccountMeta::new(*to, true)], data }
}

pub fn ix_transfer(from: &Address, to: &Address, lamports: u64) -> Instruction {
    let mut data = vec![2u8, 0, 0, 0];
    data.extend_from_slice(&lamports.to_le_bytes());
    Instruction { program_id: system_id(), accounts: vec![AccountMeta::new(*from, true), AccountMeta::new(*to, false)], data }
}

pub fn ix_cu_limit(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction { program_id: compute_budget_id(), accounts: vec![], data }
}

pub fn receipts_meta(rs: &[Address]) -> Vec<AccountMeta> {
    rs.iter().map(|r| AccountMeta::new(*r, false)).collect()
}

pub fn ix_init_buffer(authority: &Address, buffer: &Address) -> Instruction {
    let mut accounts =
        vec![AccountMeta::new(*authority, true), AccountMeta::new(*buffer, true), AccountMeta::new_readonly(system_id(), false)];
    let rs: Vec<Address> = (0..NUM_RECEIPTS as u8).map(|f| per_flow_receipt(buffer, f)).collect();
    accounts.extend(receipts_meta(&rs));
    Instruction { program_id: verifier_id(), accounts, data: disc("init_buffer").to_vec() }
}

pub fn ix_init_pool_buffer(authority: &Address, buffer: &Address) -> Instruction {
    let accounts = vec![
        AccountMeta::new(*authority, true),
        AccountMeta::new(*buffer, true),
        AccountMeta::new(lease_record(buffer), false),
        AccountMeta::new_readonly(system_id(), false),
    ];
    Instruction { program_id: verifier_id(), accounts, data: disc("init_pool_buffer").to_vec() }
}

pub fn ix_lease(lessee: &Address, buffer: &Address, next_nonce: u64, bond: u64, slots: u64) -> Instruction {
    let mut accounts = vec![
        AccountMeta::new(*lessee, true),
        AccountMeta::new(*buffer, false),
        AccountMeta::new(lease_record(buffer), false),
        AccountMeta::new_readonly(system_id(), false),
    ];
    let rs: Vec<Address> = (0..NUM_RECEIPTS as u8).map(|f| leased_receipt(buffer, next_nonce, f)).collect();
    accounts.extend(receipts_meta(&rs));
    let mut data = disc("lease").to_vec();
    data.extend_from_slice(&bond.to_le_bytes());
    data.extend_from_slice(&slots.to_le_bytes());
    Instruction { program_id: verifier_id(), accounts, data }
}

pub fn ix_write_chunk(signer: &Address, buffer: &Address, leased: bool, chunk: u8, bytes: &[u8]) -> Instruction {
    let mut accounts = vec![AccountMeta::new_readonly(*signer, true), AccountMeta::new(*buffer, false)];
    if leased {
        accounts.push(AccountMeta::new_readonly(lease_record(buffer), false));
    }
    let mut data = disc("write_chunk").to_vec();
    data.push(chunk);
    data.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    data.extend_from_slice(bytes);
    Instruction { program_id: verifier_id(), accounts, data }
}

pub fn ix_verify_fragment(payer: &Address, buffer: &Address, receipt: &Address, leased: bool, digest: &[u8; 32], f: u8) -> Instruction {
    let mut accounts =
        vec![AccountMeta::new_readonly(*payer, true), AccountMeta::new_readonly(*buffer, false), AccountMeta::new(*receipt, false)];
    if leased {
        accounts.push(AccountMeta::new_readonly(lease_record(buffer), false));
    }
    let mut data = disc("verify_fragment").to_vec();
    data.extend_from_slice(digest);
    data.push(f);
    Instruction { program_id: verifier_id(), accounts, data }
}

pub fn ix_verify_part(payer: &Address, buffer: &Address, receipt: &Address, leased: bool, limbs: &[u64; 40], submitter: &[u8; 32], part: u8) -> Instruction {
    let mut accounts =
        vec![AccountMeta::new_readonly(*payer, true), AccountMeta::new_readonly(*buffer, false), AccountMeta::new(*receipt, false)];
    if leased {
        accounts.push(AccountMeta::new_readonly(lease_record(buffer), false));
    }
    let mut data = disc("verify_phase2_part").to_vec();
    for l in limbs {
        data.extend_from_slice(&l.to_le_bytes());
    }
    data.extend_from_slice(submitter);
    data.push(part);
    Instruction { program_id: verifier_id(), accounts, data }
}

/// D12: aggregate_receipts(payer = authority or lessee, buffer, aggregate, system; rem: receipts, then the lease record).
pub fn ix_aggregate(payer: &Address, buffer: &Address, aggregate: &Address, receipts: &[Address], lease: Option<&Address>) -> Instruction {
    let mut accounts = vec![
        AccountMeta::new(*payer, true),
        AccountMeta::new_readonly(*buffer, false),
        AccountMeta::new(*aggregate, false),
        AccountMeta::new_readonly(system_id(), false),
    ];
    accounts.extend(receipts_meta(receipts));
    if let Some(l) = lease {
        accounts.push(AccountMeta::new_readonly(*l, false));
    }
    Instruction { program_id: verifier_id(), accounts, data: disc("aggregate_receipts").to_vec() }
}

pub fn finalize_data(circuit: u16, limbs: &[u64; 40]) -> Vec<u8> {
    let mut data = disc("finalize").to_vec();
    data.extend_from_slice(&circuit.to_le_bytes());
    for l in limbs {
        data.extend_from_slice(&l.to_le_bytes());
    }
    data
}

/// The verifier's finalize accounts (in order); `receipts` is the aggregate
/// alone in an honest call (D12), anything else in a forged one.
pub fn finalize_accounts(buffer: &Address, rent_to: &Address, submitter: &Address, receipts: &[Address], lease: Option<&Address>) -> Vec<AccountMeta> {
    let mut a = vec![
        AccountMeta::new(*buffer, false),
        AccountMeta::new(*rent_to, false),
        AccountMeta::new_readonly(*submitter, true),
        AccountMeta::new_readonly(consumer_pda(), false),
    ];
    a.extend(receipts_meta(receipts));
    if let Some(l) = lease {
        a.push(AccountMeta::new(*l, false));
    }
    a
}

/// The pool's CPI through the mock: op 0 signed by the consumer PDA, op 1 not.
pub fn ix_via_pool(op: u8, inner_accounts: Vec<AccountMeta>, inner_data: &[u8]) -> Instruction {
    let mut accounts = vec![AccountMeta::new_readonly(verifier_id(), false)];
    accounts.extend(inner_accounts);
    let mut data = vec![op];
    data.extend_from_slice(inner_data);
    Instruction { program_id: pool_id(), accounts, data }
}

pub fn expire_accounts(buffer: &Address, fee_pot: &Address, receipts: &[Address]) -> Vec<AccountMeta> {
    let mut a = vec![
        AccountMeta::new_readonly(*buffer, false),
        AccountMeta::new(lease_record(buffer), false),
        AccountMeta::new(*fee_pot, false),
        AccountMeta::new_readonly(consumer_pda(), false),
    ];
    a.extend(receipts_meta(receipts));
    a
}

pub fn ix_close_per_flow(authority: &Address, buffer: &Address) -> Instruction {
    let rs: Vec<Address> = (0..NUM_RECEIPTS as u8).map(|f| per_flow_receipt(buffer, f)).collect();
    ix_close_per_flow_with(authority, buffer, &rs)
}

/// close_per_flow naming `held`: the receipts, or the aggregate once aggregated (D12).
pub fn ix_close_per_flow_with(authority: &Address, buffer: &Address, held: &[Address]) -> Instruction {
    let mut accounts = vec![AccountMeta::new(*authority, true), AccountMeta::new(*buffer, false)];
    accounts.extend(receipts_meta(held));
    Instruction { program_id: verifier_id(), accounts, data: disc("close_per_flow").to_vec() }
}

pub fn ix_probe(buffer: &Address, digest: &[u8; 32], first_q: u8, n: u8, batch: bool) -> Instruction {
    let mut data = disc("probe_queries").to_vec();
    data.extend_from_slice(digest);
    data.push(first_q);
    data.push(n);
    data.push(batch as u8);
    Instruction { program_id: verifier_id(), accounts: vec![AccountMeta::new_readonly(*buffer, false)], data }
}

// ---- the rig ------------------------------------------------------------------------

#[derive(Debug)]
pub struct Sent {
    pub cu: u64,
    pub ret: Vec<u8>,
    pub size: usize,
    pub accounts: usize,
}

#[derive(Debug)]
pub struct Failed {
    pub err: TransactionError,
    pub logs: Vec<String>,
}

impl Failed {
    /// The Anchor custom code of the failing instruction, if any.
    pub fn code(&self) -> Option<u32> {
        match &self.err {
            TransactionError::InstructionError(_, InstructionError::Custom(c)) => Some(*c),
            _ => None,
        }
    }
}

/// Anchor error codes of the program (6000 + the VerifierError index).
pub mod code {
    pub const BAD_ACCOUNT: u32 = 6000;
    pub const NOT_FRESH: u32 = 6001;
    pub const NOT_AUTHORITY: u32 = 6002;
    pub const NOT_LESSEE: u32 = 6003;
    pub const EXPIRED: u32 = 6004;
    pub const NOT_EXPIRED: u32 = 6005;
    pub const NOT_LEASED: u32 = 6006;
    pub const NOT_FREE: u32 = 6007;
    pub const BOND: u32 = 6008;
    pub const DURATION: u32 = 6009;
    pub const CHUNKS: u32 = 6010;
    pub const CHUNK_INDEX: u32 = 6011;
    pub const RECEIPT: u32 = 6012;
    pub const RECEIPT_STATE: u32 = 6013;
    pub const WRONG_BUFFER: u32 = 6014;
    pub const CONSUMER: u32 = 6015;
    pub const RENT_TO: u32 = 6016;
    pub const CIRCUIT: u32 = 6017;
    pub const PROOF_LENGTH: u32 = 6018;
    pub const PROOF_HEADER: u32 = 6019;
    pub const NON_CANONICAL: u32 = 6020;
    pub const TRANSCRIPT: u32 = 6021;
    pub const MERKLE: u32 = 6022;
    pub const TERMINAL: u32 = 6023;
    pub const DEEP: u32 = 6024;
    pub const FRAGMENT: u32 = 6025;
    pub const PUBLIC_INPUTS: u32 = 6026;
    pub const PHASE2: u32 = 6027;
    pub const AIR: u32 = 6028;
    pub const RECEIPTS: u32 = 6029;
    pub const INTERNAL: u32 = 6030;
    /// D12: the aggregate receipt (appended after INTERNAL).
    pub const AGGREGATE: u32 = 6031;
    /// Anchor ErrorCode::AccountNotSigner.
    pub const ANCHOR_NOT_SIGNER: u32 = 3010;
}

pub struct Rig {
    pub svm: LiteSVM,
    pub payer: Keypair,
    slot: u64,
}

impl Rig {
    pub fn new() -> Self {
        Self::with_verifier("p01_stark_verifier_v2")
    }

    pub fn with_verifier(name: &str) -> Self {
        let mut svm = svm_gates(LiteSVM::new().with_transaction_history(0));
        let v = so_bytes(name);
        svm.add_program(verifier_id(), &v).expect("add_program verifier");
        let m = so_bytes("p01_v2_consumer_mock");
        svm.add_program(pool_id(), &m).expect("add_program consumer mock");
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 1_000_000_000_000).expect("airdrop");
        svm.airdrop(&submitter().pubkey(), 1_000_000_000_000).expect("airdrop");
        svm.warp_to_slot(1_000);
        Rig { svm, payer, slot: 1_000 }
    }

    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<Sent, Failed> {
        let mut all = vec![ix_cu_limit(CU_LIMIT)];
        all.extend_from_slice(ixs);
        let payer = self.payer.pubkey();
        let msg = Message::new(&all, Some(&payer));
        let mut ss: Vec<&Keypair> = vec![&self.payer];
        ss.extend_from_slice(signers);
        self.svm.expire_blockhash();
        let tx = Transaction::new(&ss, msg.clone(), self.svm.latest_blockhash());
        let size = 1 + 64 * tx.signatures.len() + msg.serialize().len();
        let accounts = msg.account_keys.len();
        match self.svm.send_transaction(tx) {
            Ok(m) => Ok(Sent { cu: m.compute_units_consumed, ret: m.return_data.data, size, accounts }),
            Err(f) => Err(Failed { err: f.err, logs: f.meta.logs }),
        }
    }

    pub fn must(&mut self, ixs: &[Instruction], signers: &[&Keypair], what: &str) -> Sent {
        match self.send(ixs, signers) {
            Ok(s) => s,
            Err(f) => panic!("{what} failed: {:?}\n{:#?}", f.err, &f.logs[f.logs.len().saturating_sub(12)..]),
        }
    }

    /// Expect a refusal with the program's custom `code`.
    pub fn refused(&mut self, ixs: &[Instruction], signers: &[&Keypair], code: u32, what: &str) -> Failed {
        match self.send(ixs, signers) {
            Ok(_) => panic!("{what}: accepted, expected code {code}"),
            Err(f) => {
                assert_eq!(f.code(), Some(code), "{what}: {:?}\n{:#?}", f.err, &f.logs[f.logs.len().saturating_sub(8)..]);
                f
            }
        }
    }

    pub fn slot(&self) -> u64 {
        self.slot
    }

    pub fn warp(&mut self, slot: u64) {
        self.slot = slot;
        self.svm.warp_to_slot(slot);
    }

    pub fn balance(&self, a: &Address) -> u64 {
        self.svm.get_balance(a).unwrap_or(0)
    }

    pub fn data(&self, a: &Address) -> Option<Vec<u8>> {
        self.svm.get_account(a).map(|x| x.data)
    }

    pub fn owner(&self, a: &Address) -> Option<Address> {
        self.svm.get_account(a).filter(|x| x.lamports > 0).map(|x| x.owner)
    }

    pub fn fund(&mut self, kp: &Keypair, lamports: u64) {
        self.svm.airdrop(&kp.pubkey(), lamports).expect("airdrop");
    }

    // ---- flows ----

    /// Tx A: CreateAccount + init_buffer (the per-flow buffer).
    pub fn create_per_flow(&mut self, authority: &Keypair) -> (Keypair, Sent) {
        let buf = Keypair::new();
        let rent = self.svm.minimum_balance_for_rent_exemption(BUFFER_BYTES);
        let ixs = [
            ix_create_account(&authority.pubkey(), &buf.pubkey(), rent, BUFFER_BYTES as u64, &verifier_id()),
            ix_init_buffer(&authority.pubkey(), &buf.pubkey()),
        ];
        let s = self.must(&ixs, &[authority, &buf], "create per-flow buffer");
        (buf, s)
    }

    /// CreateAccount + init_pool_buffer (a protocol-owned buffer).
    pub fn create_pool_buffer(&mut self, authority: &Keypair) -> Address {
        let buf = Keypair::new();
        let rent = self.svm.minimum_balance_for_rent_exemption(BUFFER_BYTES);
        let ixs = [
            ix_create_account(&authority.pubkey(), &buf.pubkey(), rent, BUFFER_BYTES as u64, &verifier_id()),
            ix_init_pool_buffer(&authority.pubkey(), &buf.pubkey()),
        ];
        self.must(&ixs, &[authority, &buf], "create pool buffer");
        buf.pubkey()
    }

    pub fn lease_nonce(&self, buffer: &Address) -> u64 {
        let d = self.data(&lease_record(buffer)).expect("lease record");
        u64::from_le_bytes(d[72..80].try_into().unwrap())
    }

    pub fn lease_state(&self, buffer: &Address) -> u8 {
        self.data(&lease_record(buffer)).expect("lease record")[96]
    }

    pub fn try_lease(&mut self, lessee: &Keypair, buffer: &Address, bond: u64, slots: u64) -> Result<Sent, Failed> {
        let n = self.lease_nonce(buffer) + 1;
        self.send(&[ix_lease(&lessee.pubkey(), buffer, n, bond, slots)], &[lessee])
    }

    pub fn lease(&mut self, lessee: &Keypair, buffer: &Address) -> (u64, Sent) {
        let n = self.lease_nonce(buffer) + 1;
        let s = self.must(&[ix_lease(&lessee.pubkey(), buffer, n, LEASE_BOND, 150)], &[lessee], "lease");
        (n, s)
    }

    /// The 46 WriteChunk transactions (order-free): returns each one's (cu, size).
    pub fn write_all(&mut self, signer: &Keypair, buffer: &Address, leased: bool, payload: &[u8]) -> Vec<Sent> {
        let mut out = Vec::new();
        // Reverse order on purpose: the writes are order-free.
        for c in (0..NUM_CHUNKS).rev() {
            let (a, b) = chunk_range::<S>(c);
            let ix = ix_write_chunk(&signer.pubkey(), buffer, leased, c as u8, &payload[a..b]);
            out.push(self.must(&[ix], &[signer], &format!("write chunk {c}")));
        }
        out
    }

    /// The 8 fragments and the 3 phase-2 parts (one slot stage): each one's Sent.
    pub fn verify_all(&mut self, buffer: &Address, receipts: &[Address], leased: bool, fl: &Flow) -> Vec<Sent> {
        let payer = Keypair::new();
        self.fund(&payer, 1_000_000_000);
        let mut out: Vec<Sent> = (0..NUM_FRAGMENTS)
            .map(|f| {
                let ix = ix_verify_fragment(&payer.pubkey(), buffer, &receipts[f], leased, &fl.digest, f as u8);
                self.must(&[ix], &[&payer], &format!("verify fragment {f}"))
            })
            .collect();
        // The parts are signed by the buffer authority (per-flow) or the live
        // lessee (leased): `submitter()` in every test buffer.
        let part_signer = submitter();
        for k in 0..NUM_PARTS {
            let ix = ix_verify_part(&part_signer.pubkey(), buffer, &receipts[NUM_FRAGMENTS + k], leased, &fl.limbs, &fl.submitter, k as u8);
            out.push(self.must(&[ix], &[&part_signer], &format!("verify phase-2 part {k}")));
        }
        out
    }

    /// Rent of the receipts of one flow.
    pub fn receipts_rent(&self) -> u64 {
        (0..NUM_RECEIPTS).map(|f| self.svm.minimum_balance_for_rent_exemption(receipt_len(f))).sum()
    }

    /// D12: rent of one aggregate receipt.
    pub fn aggregate_rent(&self) -> u64 {
        self.svm.minimum_balance_for_rent_exemption(AGGREGATE_BYTES)
    }

    /// D12: the aggregation of `buffer`'s receipts by `signer`; returns the aggregate's address with the outcome.
    pub fn try_aggregate(&mut self, signer: &Keypair, buffer: &Address, receipts: &[Address], lease: Option<(u64, &Address)>) -> (Address, Result<Sent, Failed>) {
        let agg = match lease {
            None => per_flow_aggregate(buffer),
            Some((n, _)) => leased_aggregate(buffer, n),
        };
        let ix = ix_aggregate(&signer.pubkey(), buffer, &agg, receipts, lease.map(|(_, l)| l));
        (agg, self.send(&[ix], &[signer]))
    }

    /// D12: the honest aggregation by `submitter()` (the authority of the per-flow test buffers, the lessee of the
    /// leased ones); returns the aggregate.
    pub fn aggregate(&mut self, buffer: &Address, receipts: &[Address], lease: Option<(u64, &Address)>) -> Address {
        let sub = submitter();
        let (agg, r) = self.try_aggregate(&sub, buffer, receipts, lease);
        r.unwrap_or_else(|f| panic!("aggregate: {:?}\n{:#?}", f.err, &f.logs[f.logs.len().saturating_sub(12)..]));
        agg
    }

    pub fn try_finalize(
        &mut self,
        op: u8,
        buffer: &Address,
        rent_to: &Address,
        submitter: &Keypair,
        receipts: &[Address],
        lease: Option<&Address>,
        circuit: u16,
        limbs: &[u64; 40],
    ) -> Result<Sent, Failed> {
        let ix = ix_via_pool(op, finalize_accounts(buffer, rent_to, &submitter.pubkey(), receipts, lease), &finalize_data(circuit, limbs));
        self.send(&[ix], &[submitter])
    }
}

// ---- fixtures ----------------------------------------------------------------------

/// A real VJS proof with its payload (proof ‖ record 0 ‖ record 1), limbs and digest.
#[derive(Clone)]
pub struct Flow {
    pub name: String,
    pub submitter: [u8; 32],
    pub proof: Vec<u8>,
    pub limbs: [u64; 40],
    pub digest: [u8; 32],
    pub payload: Vec<u8>,
}

pub fn records(tag: &str) -> Vec<u8> {
    let mut v = Vec::with_capacity(2 * RECORD_BYTES);
    let mut i = 0u32;
    while v.len() < 2 * RECORD_BYTES {
        v.extend_from_slice(&Sha256::digest(format!("record-{tag}-{i}").as_bytes()));
        i += 1;
    }
    v.truncate(2 * RECORD_BYTES);
    v
}

pub fn limbs_of(st: &PublicStatement<S>) -> [u64; 40] {
    let mut l = [0u64; 40];
    l.copy_from_slice(st.limbs.as_ref());
    l
}

fn assemble(name: &str, proof: Vec<u8>, st: &PublicStatement<S>, deployment: &[u8; 32], submitter: &[u8; 32]) -> Flow {
    assert_eq!(proof.len(), S::PROOF_BYTES);
    let digest = digest_for_proof::<S, H>(&proof, st, deployment, submitter).expect("digest");
    let mut payload = proof.clone();
    payload.extend_from_slice(&records(name));
    assert_eq!(payload.len(), S::PAYLOAD_BYTES);
    Flow { name: name.to_string(), submitter: *submitter, proof, limbs: limbs_of(st), digest, payload }
}

pub fn scenario(name: &str) -> vjs::Scenario {
    match name {
        "payment" | "payment-b" | "deploy-other" | "submitter-other" | "final-poly" | "phase2-offset" => vjs::payment(),
        "merge" => vjs::merge(),
        "envelope_creation" => vjs::envelope_creation(),
        "envelope_draw" => vjs::envelope_draw(),
        "envelope_draw_two" => vjs::two_envelopes(1),
        "envelope_take_back" => vjs::envelope_take_back(),
        other => panic!("no scenario {other}"),
    }
}

/// q + 1 at every point: a low-degree composition the plain VJS AIR refuses at
/// phase 2 only (every fragment accepts it).
pub struct OffsetVjs;
impl AirV2 for OffsetVjs {
    type Shape = S;
    const CIRCUIT_ID: u16 = <VjsAir<S> as AirV2>::CIRCUIT_ID;
    const NUM_PUBLIC_INPUTS: usize = <VjsAir<S> as AirV2>::NUM_PUBLIC_INPUTS;
    const NUM_CONSTRAINTS: usize = <VjsAir<S> as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(
        z: Ext,
        cur: &<S as Shape>::Cols,
        next: &<S as Shape>::Cols,
        alphas: &<S as Shape>::Alphas,
        pi: &<S as Shape>::PiFelts,
    ) -> Result<Ext, Error> {
        Ok(<VjsAir<S> as AirV2>::quotient_at_z(z, cur, next, alphas, pi)? + Ext::ONE)
    }
}
impl AirProver for OffsetVjs {
    const WITNESS_ROWS: usize = <VjsAir<S> as AirProver>::WITNESS_ROWS;
    fn rows_hold(trace: &Trace, pi: &<S as Shape>::PiFelts) -> bool {
        <VjsAir<S> as AirProver>::rows_hold(trace, pi)
    }
    fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &<S as Shape>::Alphas, pi: &<S as Shape>::PiFelts) -> Vec<Ext> {
        let mut q = <VjsAir<S> as AirProver>::composition_on_lde(lde, alphas, pi);
        for v in q.iter_mut() {
            *v += Ext::ONE;
        }
        q
    }
}

fn build_flow(name: &str) -> Flow {
    let sc = scenario(name);
    let b = vjs::honest(&sc);
    let st = vjs::statement::<S>(&b.public);
    let pool = pool_id().to_bytes();
    let sub = submitter().pubkey().to_bytes();
    let other = [0x0Au8; 32];
    let (deployment, subm) = match name {
        "deploy-other" => (other, sub),
        "submitter-other" => (pool, other),
        _ => (pool, sub),
    };
    let input = ProverInput { trace: &b.trace, public_inputs: &st, deployment: &deployment, submitter: &subm };
    let mut rng = vjs::rng(&format!("wp6-{name}"));
    let t = std::time::Instant::now();
    let proof = match name {
        "final-poly" => {
            prove_with_fault::<VjsAir<S>, H, _>(&input, &mut rng, Fault::FinalPolyCoeff { index: 5, delta: Ext::ONE })
        }
        "phase2-offset" => prove::<OffsetVjs, H, _>(&input, &mut rng),
        _ => prove::<VjsAir<S>, H, _>(&input, &mut rng),
    }
    .unwrap_or_else(|e| panic!("prove {name}: {e:?}"));
    eprintln!("[fixture] {name}: proved in {} ms (test profile)", t.elapsed().as_millis());
    assemble(name, proof, &st, &deployment, &subm)
}

pub fn flow(name: &str) -> Arc<Flow> {
    static CACHE: OnceLock<Mutex<HashMap<String, Arc<OnceLock<Arc<Flow>>>>>> = OnceLock::new();
    let cell = {
        let mut m = CACHE.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
        m.entry(name.to_string()).or_insert_with(|| Arc::new(OnceLock::new())).clone()
    };
    cell.get_or_init(|| Arc::new(build_flow(name))).clone()
}

/// Receipt addresses of a flow.
pub fn per_flow_receipts(buffer: &Address) -> Vec<Address> {
    (0..NUM_RECEIPTS as u8).map(|f| per_flow_receipt(buffer, f)).collect()
}
pub fn leased_receipts(buffer: &Address, nonce: u64) -> Vec<Address> {
    (0..NUM_RECEIPTS as u8).map(|f| leased_receipt(buffer, nonce, f)).collect()
}

/// [LEAN 2026-10-10] The VM feature gates the CU is measured under. Unset: litesvm's
/// default, its mainnet list of 2026-07-27, where virtual_address_space_adjustments,
/// account_data_direct_mapping and direct_account_pointers_in_program_input are all off,
/// as on mainnet. P01_SVM_GATES=mainnet turns the three off explicitly; =devnet turns
/// them on, as on devnet. The environments are rebuilt before any program is added.
pub fn svm_gates(svm: LiteSVM) -> LiteSVM {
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

/// Append one measurement line to $P01_V2_MEASURE (if set) and to stderr.
pub fn measure(line: &str) {
    eprintln!("[measure] {line}");
    if let Ok(p) = std::env::var("P01_V2_MEASURE") {
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
            let _ = writeln!(f, "{line}");
        }
    }
}

pub fn fixed<T: Copy, A: FixedArray<T>>(a: &A) -> &[T] {
    a.as_ref()
}
