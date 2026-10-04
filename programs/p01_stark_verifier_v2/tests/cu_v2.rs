//! CU of the verifier-v2 program, measured in litesvm on the cu-probe build of
//! the real program (`p01_stark_verifier_v2_cuprobe.so`, feature `cu-probe`:
//! the deployed instructions plus `probe_queries` and `probe_phase2`). The
//! probe runs use a 20M CU budget so a step over the 1,399,850 CU cap is
//! measured instead of cut off.

mod common;

use common::*;
use solana_compute_budget_like::ComputeBudget;
use solana_keypair::Keypair;
use solana_signer::Signer;

mod solana_compute_budget_like {
    pub use solana_compute_budget::compute_budget::ComputeBudget;
}

fn big_rig() -> (Rig, Keypair, solana_address::Address, std::sync::Arc<Flow>) {
    let fl = flow("payment");
    let mut rig = Rig::with_verifier("p01_stark_verifier_v2_cuprobe");
    let mut cb = ComputeBudget::new_with_defaults(true);
    cb.compute_unit_limit = 20_000_000;
    rig.svm = std::mem::replace(&mut rig.svm, litesvm::LiteSVM::new()).with_compute_budget(cb);
    let sub = submitter();
    let (bk, _) = rig.create_per_flow(&sub);
    let buf = bk.pubkey();
    rig.write_all(&sub, &buf, false, &fl.payload);
    (rig, sub, buf, fl)
}

/// Send without the 1.4M SetComputeUnitLimit (the rig's budget applies).
fn send_raw(rig: &mut Rig, ixs: &[solana_instruction::Instruction], signers: &[&Keypair]) -> Result<(u64, Vec<String>), Failed> {
    let payer = rig.payer.pubkey();
    let msg = solana_message::Message::new(ixs, Some(&payer));
    let mut ss: Vec<&Keypair> = vec![&rig.payer];
    ss.extend_from_slice(signers);
    rig.svm.expire_blockhash();
    let tx = solana_transaction::Transaction::new(&ss, msg, rig.svm.latest_blockhash());
    match rig.svm.send_transaction(tx) {
        Ok(m) => Ok((m.compute_units_consumed, m.logs)),
        Err(f) => Err(Failed { err: f.err, logs: f.meta.logs }),
    }
}

#[test]
fn cu_per_query_and_per_fragment_with_and_without_batch_inversion() {
    let (mut rig, _sub, buf, fl) = big_rig();
    let qpf = <S as p01_compact_v2::Shape>::QUERIES_PER_FRAGMENT;
    for batch in [false, true] {
        let mut cu = Vec::new();
        for n in 0..=qpf as u8 {
            let (c, _) = send_raw(&mut rig, &[ix_probe(&buf, &fl.digest, 0, n, batch)], &[]).expect("probe");
            cu.push(c);
        }
        let per_q: Vec<u64> = cu.windows(2).map(|w| w[1] - w[0]).collect();
        measure(&format!(
            "probe batch={batch}: fixed (replay + DEEP precompute, 0 queries) {} CU; {}-query total {}; per query {:?}; mean per query {}",
            cu[0],
            qpf,
            cu[qpf],
            per_q,
            (cu[qpf] - cu[0]) / qpf as u64
        ));
        let mut worst = 0;
        for f in 0..NUM_FRAGMENTS {
            let (c, _) = send_raw(&mut rig, &[ix_probe(&buf, &fl.digest, (f * qpf) as u8, qpf as u8, batch)], &[]).expect("probe");
            worst = worst.max(c);
        }
        measure(&format!(
            "fragment work batch={batch}: worst of 8 = {worst} CU = {:.1}% of {CU_CAP}, x1.46 = {:.1}%",
            100.0 * worst as f64 / CU_CAP as f64,
            146.0 * worst as f64 / CU_CAP as f64
        ));
    }
}

#[test]
fn cu_of_phase_2_step_by_step() {
    let (mut rig, sub, buf, fl) = big_rig();
    let mut data = disc("probe_phase2").to_vec();
    data.extend_from_slice(&sub.pubkey().to_bytes());
    for l in fl.limbs.iter() {
        data.extend_from_slice(&l.to_le_bytes());
    }
    let ix = solana_instruction::Instruction {
        program_id: verifier_id(),
        accounts: vec![solana_instruction::AccountMeta::new_readonly(buf, false)],
        data,
    };
    let (total, logs) = send_raw(&mut rig, &[ix], &[]).unwrap_or_else(|f| panic!("{:?} {:#?}", f.err, f.logs));
    let rem: Vec<u64> = logs
        .iter()
        .filter_map(|l| l.split("Program consumption: ").nth(1))
        .filter_map(|r| r.split(' ').next()?.parse().ok())
        .collect();
    let steps: Vec<u64> = rem.windows(2).map(|w| w[0] - w[1]).collect();
    measure(&format!(
        "phase 2 (probe, tx total {total} CU): digest {:?} | replay | OOD+felts | AIR identity at z, CU per step {:?}; total {:.1}% of {CU_CAP}",
        steps.first(),
        steps,
        100.0 * total as f64 / CU_CAP as f64
    ));
}
