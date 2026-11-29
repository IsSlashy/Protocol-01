//! ops-4 (2026-11-04): how much one Merkle compression on SBF can vary with its operands, the one input of
//! vp_flush's compute that is data and not structure.
//!
//! p01-poseidon2 states it has no constant-time claim: rustc turns its mask selects back into data-dependent
//! branches (field.rs header). So the 95,462 CU of one permutation (WP8, 2026-10-02) is a figure for one operand,
//! not a bound. This test prices `compress(cur, sib)` on the probe (`tests/p2_sbf_probe`, the real p01-poseidon2
//! code built with cargo-build-sbf) as cu(n = 1) - cu(n = 0) on the same operands, over seeded random operands,
//! the limb extremes and the flush's own right operands (ZEROS_V2), and checks the spread against the allowance
//! the flush bound uses (reports\ops-4.md).
//!
//! `P01_P2_PROBE_SO` names the probe's `.so`; `P01_V2_MEASURE` (optional) collects the figures; `P01_CU_N`
//! (optional, default 4,000) is the number of random operand pairs.

use litesvm::LiteSVM;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::io::Write;
use std::str::FromStr;

use p01_poseidon2::hash::Digest;
use p01_poseidon2::tree::{compress, ZEROS_V2};

const V_COMPRESS: u8 = 3;
const P: u64 = 0xFFFF_FFFF_0000_0001;

/// What the flush bound allows one compression above its mean cost (13 x 150 CU in FLUSH_BOUND_F0,
/// tests/value_pool/flush_bound.rs; reports\ops-4.md).
pub const COMPRESS_EXCESS_ALLOWANCE: f64 = 150.0;

struct Rig {
    svm: LiteSVM,
    payer: Keypair,
    program: Address,
}

impl Rig {
    fn new() -> Self {
        let path = std::env::var("P01_P2_PROBE_SO").expect("P01_P2_PROBE_SO must name the probe .so");
        let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("cannot read {path}: {e}"));
        let mut svm = LiteSVM::new().with_transaction_history(0);
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 1_000_000_000_000).expect("airdrop");
        let program = Address::new_from_array([0x7Cu8; 32]);
        svm.add_program(program, &bytes).unwrap_or_else(|e| panic!("add_program failed: {e:?}"));
        Rig { svm, payer, program }
    }

    /// The program's own compute units for `n` chained compressions of (a, b), and its returned limbs.
    fn compress_cu(&mut self, n: u32, a: &[u64; 4], b: &[u64; 4]) -> (u64, Vec<u64>) {
        let mut data = vec![V_COMPRESS];
        data.extend_from_slice(&n.to_le_bytes());
        for w in a.iter().chain(b.iter()) {
            data.extend_from_slice(&w.to_le_bytes());
        }
        let mut d = vec![2u8];
        d.extend_from_slice(&1_400_000u32.to_le_bytes());
        let budget = Instruction {
            program_id: Address::from_str("ComputeBudget111111111111111111111111111111").unwrap(),
            accounts: vec![],
            data: d,
        };
        let ix = Instruction { program_id: self.program, accounts: vec![], data };
        let msg = Message::new(&[budget, ix], Some(&self.payer.pubkey()));
        self.svm.expire_blockhash();
        let tx = Transaction::new(&[&self.payer], msg, self.svm.latest_blockhash());
        let meta = self.svm.send_transaction(tx).unwrap_or_else(|f| panic!("probe failed: {:?} {:?}", f.err, f.meta.logs));
        let needle = format!("Program {} consumed ", self.program);
        let cu = meta
            .logs
            .iter()
            .find_map(|l| l.strip_prefix(&needle).and_then(|r| r.split_whitespace().next()).and_then(|n| n.parse().ok()))
            .expect("a consumed line");
        let out = meta.return_data.data.chunks(8).map(|c| u64::from_le_bytes(c.try_into().unwrap())).collect();
        (cu, out)
    }

    /// One compression's compute units on (a, b), checked against the host.
    fn one(&mut self, a: &[u64; 4], b: &[u64; 4]) -> u64 {
        let (c0, _) = self.compress_cu(0, a, b);
        let (c1, out) = self.compress_cu(1, a, b);
        let want = compress(&Digest::from_limbs(*a).unwrap(), &Digest::from_limbs(*b).unwrap());
        assert_eq!(out, want.limbs().to_vec(), "the probe's compression differs from the host's");
        c1 - c0
    }
}

struct Xs(u64);
impl Xs {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn felt(&mut self) -> u64 {
        loop {
            let x = self.next();
            if x < P {
                return x;
            }
        }
    }
    fn digest(&mut self) -> [u64; 4] {
        [self.felt(), self.felt(), self.felt(), self.felt()]
    }
}

fn measure(line: &str) {
    println!("MEASURE {line}");
    if let Ok(p) = std::env::var("P01_V2_MEASURE") {
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(p).unwrap();
        writeln!(f, "{line}").unwrap();
    }
}

#[test]
fn compress_cu_spread_on_sbf() {
    let mut rig = Rig::new();
    let n: usize = std::env::var("P01_CU_N").ok().and_then(|s| s.parse().ok()).unwrap_or(4_000);
    let mut xs = Xs(0x0F4_2026_1104);
    let mut all: Vec<(u64, &'static str)> = Vec::new();
    // random operands, as the crank sees them: every node it hashes is a Poseidon2 output
    for _ in 0..n {
        let (a, b) = (xs.digest(), xs.digest());
        all.push((rig.one(&a, &b), "random"));
    }
    // the climb's left-child step: compress(node, ZEROS_V2[level]) for every level
    for lvl in 0..22 {
        for _ in 0..20 {
            let a = xs.digest();
            all.push((rig.one(&a, &ZEROS_V2[lvl].limbs()), "node, zeros"));
        }
    }
    // limb extremes: every limb from a small set of edge values, on both sides
    let edges = [0u64, 1, 2, 0xFFFF_FFFF, 0x1_0000_0000, 1 << 63, P - 2, P - 1];
    for &e in &edges {
        for &f in &edges {
            all.push((rig.one(&[e; 4], &[f; 4]), "edges"));
            all.push((rig.one(&[e, f, e, f], &[f, e, f, e]), "edges"));
        }
    }
    let cus: Vec<u64> = all.iter().map(|x| x.0).collect();
    let (min, max) = (*cus.iter().min().unwrap(), *cus.iter().max().unwrap());
    let mean = cus.iter().sum::<u64>() as f64 / cus.len() as f64;
    let var = cus.iter().map(|&c| (c as f64 - mean).powi(2)).sum::<f64>() / cus.len() as f64;
    let mut hist = std::collections::BTreeMap::new();
    for &c in &cus {
        *hist.entry(c).or_insert(0u32) += 1;
    }
    let argmax = all.iter().find(|x| x.0 == max).unwrap().1;
    measure(&format!(
        "compress on SBF over {} operand pairs ({n} random, 440 (node, ZEROS_V2), {} edges): min {min}, max {max} (from {argmax}), mean {mean:.1}, sd {:.1}, spread {}",
        cus.len(),
        2 * edges.len() * edges.len(),
        var.sqrt(),
        max - min
    ));
    measure(&format!("compress CU histogram {:?}", hist));
    assert!(
        max as f64 - mean <= COMPRESS_EXCESS_ALLOWANCE,
        "one compression costs {:.1} CU above its mean on some operands, above the {COMPRESS_EXCESS_ALLOWANCE} CU the flush bound allows",
        max as f64 - mean
    );
}
