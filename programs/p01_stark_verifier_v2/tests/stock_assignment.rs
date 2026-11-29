//! Runs the experimental, read-only proof checker on Solana bytecode. No customer funds are used.
#![cfg(feature = "stock-assignment")]

mod common;
use common::*;
use p01_compact_v2::prover::{prove, ProverInput};
use p01_compact_v2::shape::Shape;
use p01_compact_v2::statement::digest_for_proof;
use p01_compact_v2::Felt;
use p01_transcript_v2::{Sha256, Sha2Backend as H};
use p01_vjs::native::digest_felts;
use p01_vjs::stock_shield::{InventoryCheckpoint, StockShield};
use p01_vjs::stock_transfer::prover::{
    allocated_commitment, build, owner_key, stock_commitment, tree_node, StockTransferWitness,
};
use p01_vjs::stock_transfer::{stock_scope, Digest, StockTransferAir, CIRCUIT, FACE};
use solana_instruction::{AccountMeta, Instruction};
use solana_signer::Signer;

fn sample(n: u64) -> Digest {
    [Felt::from_canonical(n).unwrap(); 4]
}

#[test]
fn inspect_one_sol_purchase_from_a_previous_inventory_snapshot() {
    let mut rig = Rig::new();
    let relay = submitter();
    let pool = pool_id().to_bytes();
    let scope = stock_scope::<H>(&pool, 2);
    let buyer_secret = sample(16);
    let stock = StockTransferWitness {
        spending_key: sample(21),
        lot_serial: sample(5),
        old_blind: sample(8),
        new_owner: owner_key(buyer_secret),
        new_blind: sample(11),
        index: 0,
        siblings: core::array::from_fn(|n| digest_felts(&p01_poseidon2::tree::ZEROS_V2[n])),
    };
    let before = stock_commitment(
        stock.lot_serial,
        scope,
        owner_key(stock.spending_key),
        stock.old_blind,
    );
    let root = stock
        .siblings
        .iter()
        .fold(before, |child, sibling| tree_node(child, *sibling));
    // The buyer recomputes the output with its own key. The proof tests the stock owner's opening.
    let successor = allocated_commitment(
        stock.lot_serial,
        scope,
        owner_key(buyer_secret),
        stock.new_blind,
    );
    let delivery = records("stock delivery fixture");
    let purchase = StockShield {
        pool: &pool,
        era: 2,
        checkpoint: InventoryCheckpoint {
            root,
            slot: rig.slot() - 1,
        },
        deposit_payer: &[42; 32],
        principal_lamports: FACE,
        replacement: stock_commitment(sample(55), scope, owner_key(sample(78)), sample(9)),
        successor,
        delivery_hash: H::hashv(&[&delivery]),
    };
    let operation = purchase
        .statement::<H>(sample(0), rig.slot())
        .unwrap()
        .operation;
    let (built, trace) = build(&stock, scope, operation).unwrap();
    let st = purchase
        .statement::<H>(built.nullifier, rig.slot())
        .unwrap()
        .public();
    assert_eq!(built.public().limbs, st.limbs);
    let submitter_key = relay.pubkey().to_bytes();
    let input = ProverInput {
        trace: &trace,
        public_inputs: &st,
        deployment: &pool,
        submitter: &submitter_key,
    };
    let proof =
        prove::<StockTransferAir, H, _>(&input, &mut vjs::rng("stock assignment SBF")).unwrap();
    let digest = digest_for_proof::<S, H>(&proof, &st, &pool, &submitter_key).unwrap();
    let (buffer, _) = rig.create_per_flow(&relay);
    let buffer = buffer.pubkey();
    let mut payload = proof;
    payload.extend_from_slice(&delivery);
    assert_eq!(payload.len(), S::PAYLOAD_BYTES);
    rig.write_all(&relay, &buffer, false, &payload);
    let receipts = per_flow_receipts(&buffer);
    let inspect = |limbs: [u64; 40]| {
        let mut accounts = vec![
            AccountMeta::new_readonly(relay.pubkey(), true),
            AccountMeta::new_readonly(buffer, false),
        ];
        accounts.extend(
            receipts[..NUM_FRAGMENTS]
                .iter()
                .map(|a| AccountMeta::new_readonly(*a, false)),
        );
        let mut data = disc("verify_stock_assignment").to_vec();
        for limb in limbs {
            data.extend_from_slice(&limb.to_le_bytes());
        }
        Instruction {
            program_id: verifier_id(),
            accounts,
            data,
        }
    };
    assert!(rig.send(&[inspect(st.limbs)], &[&relay]).is_err());
    for (i, receipt) in receipts[..NUM_FRAGMENTS].iter().enumerate() {
        let ix = ix_verify_fragment(&relay.pubkey(), &buffer, receipt, false, &digest, i as u8);
        rig.must(&[ix], &[&relay], "check stock proof fragment");
    }
    let checked = rig.must(&[inspect(st.limbs)], &[&relay], "check stock assignment");
    assert_eq!(checked.ret, [&CIRCUIT.to_le_bytes()[..], &digest].concat());
    assert!(checked.cu < CU_CAP);
    let changed = StockShield {
        deposit_payer: &[77; 32],
        ..purchase
    };
    let changed = changed
        .statement::<H>(built.nullifier, rig.slot())
        .unwrap()
        .public();
    assert!(rig.send(&[inspect(changed.limbs)], &[&relay]).is_err());
    rig.must(
        &[ix_close_per_flow(&relay.pubkey(), &buffer)],
        &[&relay],
        "close proof buffer and receipts",
    );
    eprintln!(
        "stock assignment proof verified in {} CU after {} fragments",
        checked.cu, NUM_FRAGMENTS
    );
}
