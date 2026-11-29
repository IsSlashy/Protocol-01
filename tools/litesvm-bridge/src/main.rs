//! litesvm behind a line protocol (one JSON request per stdin line, one JSON
//! answer per stdout line). Test-only: signatures are not verified (the
//! TypeScript side decodes each wire transaction, legacy, v0 or v1, into its
//! fee payer and instructions and sends them here); everything else is the real
//! SBF execution of the loaded programs.
use std::io::{BufRead, Write};
use std::str::FromStr;

use base64::Engine;
use litesvm::LiteSVM;
use serde_json::{json, Value};
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_message::Message;
use solana_signature::Signature;
use solana_transaction::Transaction;

fn b64(s: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(s).expect("base64")
}
fn e64(b: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(b)
}
fn addr(v: &Value) -> Address {
    Address::from_str(v.as_str().expect("address")).expect("address")
}

fn handle(svm: &mut LiteSVM, r: &Value) -> Value {
    match r["op"].as_str().unwrap_or("") {
        "add_program" => {
            let so = std::fs::read(r["path"].as_str().unwrap()).expect("read .so");
            svm.add_program(addr(&r["program"]), &so).expect("add_program");
            json!({ "ok": true, "bytes": so.len() })
        }
        "airdrop" => {
            svm.airdrop(&addr(&r["to"]), r["lamports"].as_u64().unwrap()).expect("airdrop");
            json!({ "ok": true })
        }
        "set_account" => {
            let acc = Account {
                lamports: r["lamports"].as_u64().unwrap(),
                data: b64(r["data"].as_str().unwrap()),
                owner: addr(&r["owner"]),
                executable: r["executable"].as_bool().unwrap_or(false),
                rent_epoch: 0,
            };
            svm.set_account(addr(&r["key"]), acc).expect("set_account");
            json!({ "ok": true })
        }
        "get" => match svm.get_account(&addr(&r["key"])) {
            Some(a) if a.lamports > 0 || !a.data.is_empty() => json!({
                "lamports": a.lamports, "owner": a.owner.to_string(), "data": e64(&a.data), "executable": a.executable
            }),
            _ => Value::Null,
        },
        "rent" => json!({ "lamports": svm.minimum_balance_for_rent_exemption(r["len"].as_u64().unwrap() as usize) }),
        "blockhash" => json!({ "blockhash": svm.latest_blockhash().to_string() }),
        "clock" => {
            let c: Clock = svm.get_sysvar();
            json!({ "slot": c.slot, "unix": c.unix_timestamp })
        }
        "clock_set" => {
            let slot = r["slot"].as_u64().unwrap();
            svm.warp_to_slot(slot);
            let mut c: Clock = svm.get_sysvar();
            c.slot = slot;
            c.unix_timestamp = r["unix"].as_i64().unwrap();
            svm.set_sysvar(&c);
            json!({ "ok": true })
        }
        "exec" => {
            let payer = addr(&r["payer"]);
            let mut ixs = vec![];
            for ix in r["ixs"].as_array().unwrap() {
                let accounts = ix["a"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|m| {
                        let k = addr(&m[0]);
                        let (s, w) = (m[1].as_bool().unwrap(), m[2].as_bool().unwrap());
                        if w { AccountMeta::new(k, s) } else { AccountMeta::new_readonly(k, s) }
                    })
                    .collect();
                ixs.push(Instruction { program_id: addr(&ix["p"]), accounts, data: b64(ix["d"].as_str().unwrap()) });
            }
            let mut msg = Message::new(&ixs, Some(&payer));
            msg.recent_blockhash = svm.latest_blockhash();
            let n = msg.header.num_required_signatures as usize;
            let tx = Transaction { signatures: vec![Signature::default(); n], message: msg };
            let c: Clock = svm.get_sysvar();
            // Preserve the RPC message order, including keys resolved from lookup tables.
            let keys: Vec<Address> = r["balanceKeys"].as_array().into_iter().flatten().map(addr).collect();
            let balances = |vm: &LiteSVM| -> Vec<u64> {
                keys.iter().map(|key| vm.get_balance(key).unwrap_or(0)).collect()
            };
            let before = balances(svm);
            let mut result = match svm.send_transaction(tx) {
                Ok(m) => json!({ "ok": true, "logs": m.logs, "cu": m.compute_units_consumed, "slot": c.slot, "unix": c.unix_timestamp }),
                Err(f) => json!({ "ok": false, "err": format!("{:?}", f.err), "logs": f.meta.logs, "cu": f.meta.compute_units_consumed, "slot": c.slot, "unix": c.unix_timestamp }),
            };
            result["preBalances"] = json!(before);
            result["postBalances"] = json!(balances(svm));
            result
        }
        "v1_note" => v1_note(svm, r),
        op => json!({ "error": format!("unknown op {op}") }),
    }
}

// ---------------------------------------------------------------------------
// v1 notes for migrate_v1, planted exactly as programs/zk_shielded/tests/value_pool.rs
// does (v1_pool with the REAL init_denominated_pool_v3, v1_note, c7_buffer): on a
// cluster only the v1 verifier can write a C7 buffer, so the v1 proof itself is
// not run here; vp_migrate_v1 and everything after it is.
// ---------------------------------------------------------------------------
use anchor_lang::{AnchorDeserialize, AnchorSerialize, Discriminator};
use sha2::{Digest, Sha256};
use zk_shielded::state::spend_root::resolve_pool_root;
use zk_shielded::state::{DenominatedPoolV3, MerkleTreeStateV3};

const V1_VERIFIER: &str = "DGY37k3Jt7cbrfNa9rxyLZVcFB7S7A2NqtVpkh9fWQvs";
const PROOF_BUF_DISC: [u8; 8] = [71, 133, 225, 94, 9, 130, 40, 161];

fn sha(b: &[u8]) -> [u8; 32] {
    Sha256::digest(b).into()
}

fn v1_note(svm: &mut LiteSVM, r: &Value) -> Value {
    let program = addr(&r["program"]);
    let denom = r["denom"].as_u64().unwrap();
    let nf = r["nf"].as_u64().unwrap();
    let authority = addr(&r["authority"]);
    let payee = addr(&r["payee"]);
    let payer = addr(&r["payer"]);
    let pk = |a: &Address| anchor_lang::prelude::Pubkey::from(a.to_bytes());
    let mint = Address::from([0u8; 32]);
    let (p, _) = DenominatedPoolV3::pool_pda(&pk(&mint), denom, 0, &pk(&program));
    let pool = Address::from(p.to_bytes());
    let tree = Address::find_program_address(&[MerkleTreeStateV3::SEED_PREFIX, pool.as_ref()], &program).0;
    if svm.get_account(&pool).map(|a| a.data.is_empty()).unwrap_or(true) {
        let mut data = sha(b"global:init_denominated_pool_v3")[..8].to_vec();
        data.extend_from_slice(&[0u8; 32]);
        data.extend_from_slice(mint.as_ref());
        data.extend_from_slice(&denom.to_le_bytes());
        data.extend_from_slice(&1u64.to_le_bytes());
        let rent_sysvar = Address::from_str("SysvarRent111111111111111111111111111111111").unwrap();
        let accounts = vec![
            AccountMeta::new(payer, true),
            AccountMeta::new(pool, false),
            AccountMeta::new(tree, false),
            AccountMeta::new_readonly(Address::default(), false),
            AccountMeta::new_readonly(rent_sysvar, false),
        ];
        let ix = Instruction { program_id: program, accounts, data };
        let mut msg = Message::new(&[ix], Some(&payer));
        msg.recent_blockhash = svm.latest_blockhash();
        let tx = Transaction { signatures: vec![Signature::default(); 1], message: msg };
        if let Err(f) = svm.send_transaction(tx) {
            return json!({ "error": format!("init_denominated_pool_v3: {:?} {:?}", f.err, f.meta.logs) });
        }
    }
    // the note: an 11-level subtree root walked to a root the pool publishes, balance and counters as a shield leaves them
    let mut acc: Account = svm.get_account(&pool).unwrap();
    let mut sl: &[u8] = &acc.data[8..];
    let mut st = DenominatedPoolV3::deserialize(&mut sl).unwrap();
    let levels = (st.tree_depth - 11) as usize;
    let sub = 1_000_000 + nf;
    let sibs: Vec<u64> = (0..levels as u64).map(|i| 7_000 + 31 * i + nf).collect();
    let dirs: Vec<u8> = (0..levels).map(|i| (i % 2) as u8).collect();
    let root_u = resolve_pool_root(sub, &sibs, &dirs, st.tree_depth).unwrap();
    let mut root = [0u8; 32];
    root[..8].copy_from_slice(&root_u.to_le_bytes());
    st.update_root(root);
    st.total_shielded += denom;
    st.note_count += 1;
    let len = acc.data.len();
    let mut d = DenominatedPoolV3::DISCRIMINATOR.to_vec();
    st.serialize(&mut d).unwrap();
    d.resize(len, 0);
    acc.data = d;
    acc.lamports += denom;
    svm.set_account(pool, acc).unwrap();
    // a verified C7 buffer (phase 1 and 2) over (nf, subtree root, sha256(payee))
    let mut pb = [0u8; 48];
    pb[..8].copy_from_slice(&nf.to_le_bytes());
    pb[8..16].copy_from_slice(&sub.to_le_bytes());
    pb[16..48].copy_from_slice(&sha(payee.as_ref()));
    let mut b = vec![0u8; 83];
    b[..8].copy_from_slice(&PROOF_BUF_DISC);
    b[8..40].copy_from_slice(authority.as_ref());
    b[40] = 7;
    b[49] = 1;
    b[50..82].copy_from_slice(&sha(&pb));
    b[82] = 1;
    let buf = Address::new_unique();
    let rent = svm.minimum_balance_for_rent_exemption(83);
    svm.set_account(buf, Account { lamports: rent, data: b, owner: Address::from_str(V1_VERIFIER).unwrap(), executable: false, rent_epoch: 0 }).unwrap();
    json!({
        "pool": pool.to_string(), "tree": tree.to_string(), "root": e64(&root), "sub": sub,
        "sibs": sibs, "dirs": dirs, "buf": buf.to_string()
    })
}

fn main() {
    let mut svm = LiteSVM::new()
        .with_sigverify(false)
        .with_blockhash_check(false)
        .with_transaction_history(0);
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line.expect("stdin");
        if line.trim().is_empty() {
            continue;
        }
        let r: Value = serde_json::from_str(&line).expect("json");
        let id = r["id"].clone();
        let mut ans = handle(&mut svm, &r);
        ans["id"] = id;
        writeln!(out, "{}", ans).unwrap();
        out.flush().unwrap();
    }
}
