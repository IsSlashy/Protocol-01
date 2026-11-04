//! Compute units of the F_p^4 operations compiled for SBF (lane ext4, 2026-11-04).
//!
//! The lane brief: pick the fastest correct F_p^4 multiply for SBF, measured
//! in litesvm as SPEC 11 did for F_p^3 (WP0f: Karatsuba 663.17 CU, schoolbook
//! 845.10 CU, base multiply 76.93 CU). The probe (`tests/ext4_probe`, the real
//! `p01_ext4` and `p01_ext3` code) runs each operation n times in a dependent
//! chain; the cost of one is the slope of the program's compute units against
//! n. Every result is compared with the host computation of the same crates, so
//! the probe cannot price a computation it skipped.
//!
//! `P01_EXT4_PROBE_SO` names the probe's `.so` (built with cargo-build-sbf
//! 3.1.9); there is no default path, so the test never reads a stale artifact.
//! Without it the test is skipped with a message (it is a measurement, not a
//! gate of the verifier).

use litesvm::LiteSVM;
use solana_address::Address;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::str::FromStr;

use p01_ext3::{Ext3, Felt};
use p01_ext4::Ext4;

const V_BASELINE: u8 = 0;
const V_MUL: u8 = 1;
const V_MUL_SCHOOLBOOK: u8 = 2;
const V_MUL_KARATSUBA: u8 = 3;
const V_SQUARE: u8 = 4;
const V_MUL_BASE: u8 = 5;
const V_FROBENIUS: u8 = 6;
const V_INV: u8 = 7;
const V_EXT3_MUL: u8 = 8;
const V_FELT_MUL: u8 = 9;
const V_ADD: u8 = 10;
const V_MUL_WIDE: u8 = 11;
const V_SQUARE_WIDE: u8 = 12;
const V_MUL_MIXED: u8 = 13;
const V_MUL_MIXED_BASE: u8 = 14;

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
    fn new(path: &str) -> Self {
        let bytes = std::fs::read(path).unwrap_or_else(|e| panic!("cannot read {path}: {e}"));
        let mut svm = LiteSVM::new().with_transaction_history(0);
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 1_000_000_000).expect("airdrop");
        let program = Address::new_from_array([0x7Du8; 32]);
        svm.add_program(program, &bytes).unwrap_or_else(|e| panic!("add_program failed: {e:?}"));
        Rig { svm, payer, program }
    }

    fn call(&mut self, variant: u8, n: u32, ops: &[u64; 8]) -> (u64, Vec<u8>) {
        let mut data = vec![variant];
        data.extend_from_slice(&n.to_le_bytes());
        for w in ops {
            data.extend_from_slice(&w.to_le_bytes());
        }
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

/// The slope over the sweep, required linear: the slope from the second point
/// and the slope over the last two points must agree within 1%.
fn slope(points: &[(u32, u64)]) -> f64 {
    let (n0, c0) = points[1];
    let (n1, c1) = points[points.len() - 2];
    let (n2, c2) = points[points.len() - 1];
    let a = (c2 as f64 - c1 as f64) / (n2 - n1) as f64;
    let b = (c2 as f64 - c0 as f64) / (n2 - n0) as f64;
    assert!((a - b).abs() <= 0.01 * a.abs().max(1.0), "not linear: {a} against {b} over {points:?}");
    a
}

fn e4(w: &[u64]) -> Ext4 {
    Ext4::from_canonical_u64s([w[0], w[1], w[2], w[3]]).unwrap()
}

fn host(variant: u8, n: u32, ops: &[u64; 8]) -> Vec<u8> {
    let (a, b) = (e4(&ops[..4]), e4(&ops[4..]));
    let s = Felt::from_canonical(ops[4]).unwrap();
    let mut x = a;
    match variant {
        V_EXT3_MUL => {
            let mut y = Ext3::from_canonical_u64s([ops[0], ops[1], ops[2]]).unwrap();
            let c = Ext3::from_canonical_u64s([ops[4], ops[5], ops[6]]).unwrap();
            for _ in 0..n {
                y = y.mul(c);
            }
            return y.to_bytes().to_vec();
        }
        V_FELT_MUL => {
            let mut y = Felt::from_canonical(ops[0]).unwrap();
            for _ in 0..n {
                y = y.mul(s);
            }
            return y.to_le_bytes().to_vec();
        }
        _ => {}
    }
    for _ in 0..n {
        x = match variant {
            V_MUL => x.mul(b),
            V_MUL_SCHOOLBOOK => x.mul_schoolbook(b),
            V_MUL_KARATSUBA => x.mul_karatsuba(b),
            V_SQUARE => x.square(),
            V_MUL_WIDE => x.mul_wide(b),
            V_SQUARE_WIDE => x.square_wide(),
            V_MUL_MIXED => x.mul_mixed(b),
            V_MUL_MIXED_BASE => x.mul_mixed(Ext4::from_base(s)),
            V_MUL_BASE => x.mul_base(s),
            V_FROBENIUS => x.frobenius(),
            V_INV => x.add(b).inv().unwrap_or(Ext4::ONE),
            V_ADD => x.add(b),
            _ => unreachable!(),
        };
    }
    x.to_bytes().to_vec()
}

#[test]
fn ext4_operations_on_sbf() {
    let Ok(path) = std::env::var("P01_EXT4_PROBE_SO") else {
        eprintln!("SKIPPED: P01_EXT4_PROBE_SO is not set (build tests/ext4_probe with cargo-build-sbf 3.1.9)");
        return;
    };
    let mut rig = Rig::new(&path);
    let ops: [u64; 8] = [
        0x1234_5678_9abc_def0,
        0x0fed_cba9_8765_4321,
        0x1122_3344_5566_7788,
        0x99aa_bbcc_ddee_ff00,
        0xdead_beef_0bad_f00d,
        0x0123_4567_89ab_cdef,
        0x7777_8888_9999_aaaa,
        0x0f0f_0f0f_f0f0_f0f0,
    ];
    let (base_cu, out) = rig.call(V_BASELINE, 7, &ops);
    assert_eq!(out, 7u64.to_le_bytes());
    println!("RESULT baseline (parse + return data): {base_cu} CU");
    let mut results = Vec::new();
    for (variant, name, sweep) in [
        (V_FELT_MUL, "Felt mul (WP0f: 76.93)", &[0u32, 16, 32, 64, 128][..]),
        (V_EXT3_MUL, "Ext3 mul Karatsuba (WP0f: 663.17)", &[0u32, 8, 16, 32, 64][..]),
        (V_ADD, "Ext4 add", &[0u32, 16, 32, 64, 128][..]),
        (V_MUL, "Ext4 mul (the verifier's)", &[0u32, 8, 16, 32, 64][..]),
        (V_MUL_WIDE, "Ext4 mul_wide", &[0u32, 8, 16, 32, 64][..]),
        (V_MUL_SCHOOLBOOK, "Ext4 mul_schoolbook", &[0u32, 8, 16, 32, 64][..]),
        (V_MUL_KARATSUBA, "Ext4 mul_karatsuba", &[0u32, 8, 16, 32, 64][..]),
        (V_SQUARE, "Ext4 square (the verifier's)", &[0u32, 8, 16, 32, 64][..]),
        (V_SQUARE_WIDE, "Ext4 square_wide", &[0u32, 8, 16, 32, 64][..]),
        (V_MUL_BASE, "Ext4 mul_base", &[0u32, 16, 32, 64, 128][..]),
        (V_MUL_MIXED, "Ext4 mul_mixed, general operands", &[0u32, 8, 16, 32, 64][..]),
        (V_MUL_MIXED_BASE, "Ext4 mul_mixed, a base operand", &[0u32, 16, 32, 64, 128][..]),
        (V_FROBENIUS, "Ext4 frobenius", &[0u32, 16, 32, 64, 128][..]),
        (V_INV, "Ext4 inv (norm)", &[0u32, 2, 4, 8, 16][..]),
    ] {
        let mut points = Vec::new();
        for &n in sweep {
            let (cu, out) = rig.call(variant, n, &ops);
            assert_eq!(out, host(variant, n, &ops), "{name} x{n}: the probe's value differs from the host's");
            println!("RESULT {name} n={n}: {cu} CU");
            points.push((n, cu));
        }
        let per = slope(&points);
        println!("RESULT one {name}: {per:.2} CU");
        results.push((name, per));
    }
    println!("SUMMARY (CU per operation, slope of a dependent chain, litesvm 0.15.1, cargo-build-sbf 3.1.9):");
    for (name, per) in &results {
        println!("SUMMARY {name:<40} {per:>10.2}");
    }
}
