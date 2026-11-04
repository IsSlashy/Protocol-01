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
            // V61: 61 queries in fragments of QUERIES_PER_FRAGMENT, the last one shorter.
            let (q0, q1) = p01_compact_v2::shape::fragment_queries::<S>(f);
            let (c, _) = send_raw(&mut rig, &[ix_probe(&buf, &fl.digest, q0 as u8, (q1 - q0) as u8, batch)], &[]).expect("probe");
            worst = worst.max(c);
        }
        measure(&format!(
            "fragment work batch={batch}: worst of {NUM_FRAGMENTS} = {worst} CU = {:.1}% of {CU_CAP}, x1.46 = {:.1}%",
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
        "phase 2 (probe, tx total {total} CU): digest {:?} | replay | OOD+felts | AIR identity at z | then the pieces: periodic | resets | 1/Z_T | transitions | 48 event denominators | each event row; CU per step {:?}; total {:.1}% of {CU_CAP}",
        steps.first(),
        steps,
        100.0 * total as f64 / CU_CAP as f64
    ));
}

/// WP10c repair (verifier mustFix 1): the deployed verify_fragment on a LEASED
/// buffer (the relayer's path: lease record + leased receipt, both address
/// checks) keeps the WP6 margin rule, worst fragment x 1.46 under the
/// 1,399,850 cap (958,801 CU), with room for the proof-to-proof spread seen in
/// the floods: the fixture's worst fragment was below the flood maxima by up to
/// PROOF_SPREAD (litesvm floods t33..t39 and the verifier's t01: 958,475 to
/// 959,048; live devnet 959,243), so the fixture must stay that far under.
#[test]
fn leased_verify_fragment_keeps_the_wp6_margin_with_the_proof_spread() {
    const MARGIN_CAP: u64 = CU_CAP * 100 / 146;
    const PROOF_SPREAD: u64 = 1_000;
    let mut rig = Rig::new();
    let sub = submitter();
    let owner = Keypair::new();
    rig.fund(&owner, 10_000_000_000);
    let buf = rig.create_pool_buffer(&owner);
    let (mut worst, mut worst_part, mut worst_agg) = (0u64, 0u64, 0u64);
    for name in ["payment", "merge", "envelope_creation", "envelope_draw"] {
        let fl = flow(name);
        let (nonce, _) = rig.lease(&sub, &buf);
        rig.write_all(&sub, &buf, true, &fl.payload);
        let rs = leased_receipts(&buf, nonce);
        let frags = rig.verify_all(&buf, &rs, true, &fl);
        let w = frags[..NUM_FRAGMENTS].iter().map(|s| s.cu).max().unwrap();
        measure(&format!("leased verify_fragment {name}: worst of {NUM_FRAGMENTS} = {w} CU (tx total, cu-limit ix included)"));
        worst = worst.max(w);
        let parts: Vec<u64> = frags[NUM_FRAGMENTS..].iter().map(|s| s.cu).collect();
        measure(&format!("leased verify_phase2_part {name}: CU per part {parts:?} (tx total, cu-limit ix included)"));
        worst_part = worst_part.max(*parts.iter().max().unwrap());
        // D12: the aggregation on the leased path (lease record, 20 leased receipts, the leased aggregate)
        let lr = lease_record(&buf);
        let (agg, a) = rig.try_aggregate(&sub, &buf, &rs, Some((nonce, &lr)));
        let a = a.unwrap_or_else(|f| panic!("{name} aggregate: {:?} {:#?}", f.err, f.logs));
        measure(&format!("leased aggregate_receipts {name}: {} CU (tx total, cu-limit ix included), size {} B, accounts {}", a.cu, a.size, a.accounts));
        worst_agg = worst_agg.max(a.cu);
        rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &[agg], Some(&lr), 8, &fl.limbs)
            .unwrap_or_else(|f| panic!("{name}: {:?} {:#?}", f.err, f.logs));
    }
    measure(&format!("leased verify_fragment worst {worst} CU; margin cap {MARGIN_CAP}; room {}", MARGIN_CAP as i64 - worst as i64));
    measure(&format!("leased verify_phase2_part worst {worst_part} CU; margin cap {MARGIN_CAP}; room {}", MARGIN_CAP as i64 - worst_part as i64));
    measure(&format!("leased aggregate_receipts worst {worst_agg} CU; margin cap {MARGIN_CAP}; room {}", MARGIN_CAP as i64 - worst_agg as i64));
    // D12: the aggregation keeps the same rule.
    assert!(worst_agg + PROOF_SPREAD <= MARGIN_CAP, "aggregate_receipts {worst_agg} + spread {PROOF_SPREAD} over the WP6 margin cap {MARGIN_CAP}");
    // Lane ext4: the parts keep the same rule as the fragments.
    assert!(worst_part + PROOF_SPREAD <= MARGIN_CAP, "verify_phase2_part {worst_part} + spread {PROOF_SPREAD} over the WP6 margin cap {MARGIN_CAP}");
    assert!(worst + PROOF_SPREAD <= MARGIN_CAP, "verify_fragment {worst} + spread {PROOF_SPREAD} over the WP6 margin cap {MARGIN_CAP}");
}
