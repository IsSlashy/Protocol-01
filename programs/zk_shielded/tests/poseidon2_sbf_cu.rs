//! Compute units of one Poseidon2 permutation compiled for SBF (WP8, 2026-10-02).
//!
//! SPEC-DELTA-V2-VALUE 6.3 and 13 (WP8): before anything else, measure one
//! permutation of p01-poseidon2 compiled for SBF; above about 83k CU, stop and
//! report so the founder can choose the batch-insert fallback. The frozen
//! design carries 56,623 CU from multiplies alone and about 82,669 CU with the
//! +46% warning [E, never measured].
//!
//! The probe (`tests/p2_sbf_probe`, the real `p01_poseidon2` code) runs each
//! operation n times on operands from instruction data; the cost of one is the
//! slope of the program's compute units against n. Every result is compared
//! with the host computation of the same crate, so the probe cannot price a
//! computation it skipped.
//!
//! `P01_P2_PROBE_SO` names the probe's `.so` (built with cargo-build-sbf 3.1.9);
//! there is no default path, so the test never reads a stale artifact.

use litesvm::LiteSVM;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::str::FromStr;

use p01_poseidon2::hash::{hash_elements, Digest, Domain};
use p01_poseidon2::permutation::permute;
use p01_poseidon2::tree::compress;

const V_BASELINE: u8 = 0;
const V_PERMUTE: u8 = 1;
const V_LEAF: u8 = 2;
const V_COMPRESS: u8 = 3;

/// The stop line of SPEC-DELTA-V2-VALUE 6.3 ("about 83k CU").
const STOP_LINE_CU: f64 = 83_000.0;

struct Rig {
    svm: LiteSVM,
    payer: Keypair,
    program: Address,
}

fn program_cu(logs: &[String], program_id: &Address) -> Option<u64> {
    let needle = format!("Program {program_id} consumed ");
    logs.iter().find_map(|l| {
        l.strip_prefix(&needle)
            .and_then(|rest| rest.split_whitespace().next())
            .and_then(|n| n.parse().ok())
    })
}

impl Rig {
    fn new() -> Self {
        let path = std::env::var("P01_P2_PROBE_SO").expect("P01_P2_PROBE_SO must name the probe .so");
        let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("add_program failed: cannot read {path}: {e}"));
        let mut svm = LiteSVM::new().with_transaction_history(0);
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 1_000_000_000).expect("airdrop");
        let program = Address::new_from_array([0x7Cu8; 32]);
        svm.add_program(program, &bytes).unwrap_or_else(|e| panic!("add_program failed: {e:?}"));
        Rig { svm, payer, program }
    }

    fn call(&mut self, variant: u8, n: u32, ops: &[u8]) -> (u64, Vec<u8>) {
        let mut data = vec![variant];
        data.extend_from_slice(&n.to_le_bytes());
        data.extend_from_slice(ops);
        let budget = {
            let mut d = vec![2u8];
            d.extend_from_slice(&1_400_000u32.to_le_bytes());
            Instruction {
                program_id: Address::from_str("ComputeBudget111111111111111111111111111111").unwrap(),
                accounts: vec![],
                data: d,
            }
        };
        let ix = Instruction { program_id: self.program, accounts: vec![], data };
        let msg = Message::new(&[budget, ix], Some(&self.payer.pubkey()));
        let tx = Transaction::new(&[&self.payer], msg, self.svm.latest_blockhash());
        let meta = self.svm.send_transaction(tx).unwrap_or_else(|f| panic!("probe failed: {:?} {:?}", f.err, f.meta.logs));
        let cu = program_cu(&meta.logs, &self.program).expect("a consumed line");
        (cu, meta.return_data.data)
    }
}

fn le(words: &[u64]) -> Vec<u8> {
    words.iter().flat_map(|w| w.to_le_bytes()).collect()
}

fn words(b: &[u8]) -> Vec<u64> {
    b.chunks(8).map(|c| u64::from_le_bytes(c.try_into().unwrap())).collect()
}

/// A deterministic stream of canonical felts.
fn felts(seed: u64, n: usize) -> Vec<u64> {
    let mut x = seed;
    (0..n)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x % 0xFFFF_FFFF_0000_0001
        })
        .collect()
}

/// The slope over the sweep, required linear: (cu(n_max) - cu(n_mid)) / (n_max - n_mid)
/// and the same slope from the first two points must agree within 1%.
fn slope(points: &[(u32, u64)]) -> f64 {
    let (n0, c0) = points[1];
    let (n1, c1) = points[points.len() - 2];
    let (n2, c2) = points[points.len() - 1];
    let a = (c2 as f64 - c1 as f64) / (n2 - n1) as f64;
    let b = (c2 as f64 - c0 as f64) / (n2 - n0) as f64;
    assert!((a - b).abs() <= 0.01 * a, "not linear: {a} against {b} over {points:?}");
    a
}

#[test]
fn poseidon2_on_sbf_fits_the_flush_transaction() {
    let mut rig = Rig::new();
    let (base_cu, out) = rig.call(V_BASELINE, 7, &[]);
    assert_eq!(out, 7u64.to_le_bytes());
    println!("RESULT baseline (parse + return data): {base_cu} CU");

    // Permutations.
    let s0 = felts(0x5EED_0001, 12);
    let mut points = Vec::new();
    for n in [0u32, 1, 2, 4, 8] {
        let (cu, out) = rig.call(V_PERMUTE, n, &le(&s0));
        let mut s: [u64; 12] = s0.clone().try_into().unwrap();
        for _ in 0..n {
            permute(&mut s);
        }
        assert_eq!(words(&out), s.to_vec(), "permute x{n}: the probe's state differs from the host's");
        println!("RESULT permute n={n}: {cu} CU");
        points.push((n, cu));
    }
    let per_perm = slope(&points);
    println!("RESULT one Poseidon2 permutation on SBF: {per_perm:.1} CU (stop line {STOP_LINE_CU})");

    // Deposit leaves: S_262 over 19 felts, 3 permutations each.
    let m0 = felts(0x5EED_0002, 19);
    let mut points = Vec::new();
    for n in [0u32, 1, 2, 4] {
        let (cu, out) = rig.call(V_LEAF, n, &le(&m0));
        if n > 0 {
            let mut m = m0.clone();
            let mut last = None;
            for _ in 0..n {
                let d = hash_elements(Domain::sponge(262).unwrap(), &m).unwrap();
                m[0] = d.limbs()[0];
                last = Some(d);
            }
            assert_eq!(words(&out), last.unwrap().limbs().to_vec(), "leaf x{n}");
        }
        println!("RESULT leaf S_262 n={n}: {cu} CU");
        points.push((n, cu));
    }
    let per_leaf = slope(&points);
    println!("RESULT one deposit leaf S_262 (19 felts, 3 permutations) on SBF: {per_leaf:.1} CU");

    // Merkle nodes.
    let c = felts(0x5EED_0003, 8);
    let mut points = Vec::new();
    for n in [0u32, 1, 2, 4, 8] {
        let (cu, out) = rig.call(V_COMPRESS, n, &le(&c));
        let mut cur = Digest::from_limbs(c[..4].try_into().unwrap()).unwrap();
        let sib = Digest::from_limbs(c[4..].try_into().unwrap()).unwrap();
        for _ in 0..n {
            cur = compress(&cur, &sib);
        }
        assert_eq!(words(&out), cur.limbs().to_vec(), "compress x{n}");
        println!("RESULT compress n={n}: {cu} CU");
        points.push((n, cu));
    }
    let per_node = slope(&points);
    println!("RESULT one Merkle node (compress) on SBF: {per_node:.1} CU");

    // The stop line fired on 2026-10-02 (95,461.8 CU). Founder decision
    // 2026-10-04: keep option A, the on-chain crank, as built. The bound this
    // test now holds is the one the crank depends on: FLUSH_PERMS permutations
    // of one flush transaction stay under the per-transaction compute limit
    // (the whole flush transaction is measured in the value_pool suite).
    println!(
        "RESULT stop line {STOP_LINE_CU}: {} (founder 2026-10-04: option A kept)",
        if per_perm <= STOP_LINE_CU { "under" } else { "above" }
    );
    assert!(
        per_perm * FLUSH_PERMS < TX_CU_LIMIT,
        "{FLUSH_PERMS} permutations cost {:.1} CU, not under the {TX_CU_LIMIT} CU limit of one flush transaction",
        per_perm * FLUSH_PERMS
    );
}

/// Read from the program, so the bound follows any change of it.
const FLUSH_PERMS: f64 = zk_shielded::value_pool::ix::FLUSH_PERMS as f64;
/// The per-transaction compute limit (measured on devnet 2026-09-23).
const TX_CU_LIMIT: f64 = 1_399_850.0;
