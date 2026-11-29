#![cfg(all(feature = "prover", feature = "stock-transfer"))]

use p01_compact_v2::prover::{prove, AirProver, ProverInput};
use p01_compact_v2::test_air::HashDrbg;
use p01_compact_v2::verify::verify_proof;
use p01_compact_v2::Felt;
use p01_poseidon2::{hash::Digest as TreeDigest, tree};
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::layout::DEPTH;
use p01_vjs::stock_shield::{InventoryCheckpoint, StockShield};
use p01_vjs::stock_transfer::prover::{
    allocated_commitment, build, owner_key, stock_commitment, StockTransferWitness,
};
use p01_vjs::stock_transfer::{stock_scope, Digest, StockTransferAir, FACE};
use p01_vjs::VjsAirV61;
use std::time::Instant;

fn limbs(d: u64) -> Digest {
    [d, d + 1, d + 2, d + 3].map(Felt::from_u64_reduced)
}

fn witness() -> StockTransferWitness {
    StockTransferWitness {
        spending_key: limbs(20),
        lot_serial: limbs(30),
        old_blind: limbs(40),
        new_owner: owner_key(limbs(50)),
        new_blind: limbs(60),
        index: 0x2a5a51,
        siblings: core::array::from_fn(|i| tree::ZEROS_V2[i].limbs().map(Felt::from_u64_reduced)),
    }
}

fn root(leaf: Digest, w: &StockTransferWitness) -> Digest {
    let to_tree = |x: Digest| TreeDigest::from_limbs(x.map(|f| f.as_u64())).unwrap();
    tree::root_from_path(&to_tree(leaf), w.index, &w.siblings.map(to_tree))
        .unwrap()
        .limbs()
        .map(Felt::from_u64_reduced)
}

#[test]
fn real_stock_proof_is_bound_to_checkpoint_deposit_and_successor() {
    let w = witness();
    let (pool, payer) = ([11; 32], [12; 32]);
    let scope = stock_scope::<H>(&pool, 7);
    let leaf = stock_commitment(w.lot_serial, scope, owner_key(w.spending_key), w.old_blind);
    let allocation = allocated_commitment(w.lot_serial, scope, w.new_owner, w.new_blind);
    let mut shield = StockShield {
        pool: &pool,
        era: 7,
        checkpoint: InventoryCheckpoint {
            slot: 120,
            root: root(leaf, &w),
        },
        deposit_payer: &payer,
        principal_lamports: FACE,
        replacement: limbs(88),
        successor: allocation,
        delivery_hash: [0x77; 32],
    };
    let operation = shield.statement::<H>(limbs(0), 125).unwrap().operation;
    let (built, trace) = build(&w, scope, operation).unwrap();
    let statement = shield.statement::<H>(built.nullifier, 125).unwrap();
    assert_eq!(built, statement);
    let public = statement.public();
    let deploy = [0x23; 32];
    let submitter = [0x29; 32];
    let input = ProverInput {
        trace: &trace,
        public_inputs: &public,
        deployment: &deploy,
        submitter: &submitter,
    };
    let start = Instant::now();
    let proof = prove::<StockTransferAir, H, _>(&input, &mut HashDrbg::new([0x34; 32])).unwrap();
    let proving = start.elapsed();
    let start = Instant::now();
    verify_proof::<StockTransferAir, H>(&proof, &public, &deploy, &submitter).unwrap();
    println!(
        "stock proof: {} bytes, prove {:?}, verify {:?}",
        proof.len(),
        proving,
        start.elapsed()
    );

    for idx in [0, 4, 8, 12, 16, 20, 21] {
        let mut altered = statement.public();
        altered.limbs[idx] ^= 1;
        assert!(
            verify_proof::<StockTransferAir, H>(&proof, &altered, &deploy, &submitter).is_err(),
            "limb {idx}"
        );
    }
    shield.delivery_hash[0] ^= 1;
    let changed = shield.statement::<H>(built.nullifier, 125).unwrap();
    assert!(
        verify_proof::<StockTransferAir, H>(&proof, &changed.public(), &deploy, &submitter)
            .is_err()
    );
    assert!(verify_proof::<StockTransferAir, H>(&proof, &public, &[0; 32], &submitter).is_err());
    assert!(verify_proof::<StockTransferAir, H>(&proof, &public, &deploy, &[0; 32]).is_err());
    assert!(verify_proof::<VjsAirV61, H>(&proof, &public, &deploy, &submitter).is_err());
}

#[test]
fn consuming_the_same_stock_version_always_uses_its_single_nullifier() {
    let mut w = witness();
    let (a, _) = build(&w, limbs(0), limbs(5)).unwrap();
    w.new_blind = limbs(90);
    w.new_owner = owner_key(limbs(100));
    let (b, _) = build(&w, limbs(0), limbs(6)).unwrap();
    assert_eq!(a.prior_root, b.prior_root);
    assert_eq!(a.nullifier, b.nullifier);
    assert_ne!(a.successor, b.successor);
    // A duplicate insertion of precisely the same commitment cannot acquire a second nullifier.
    w.index ^= 1;
    let (at_other_position, _) = build(&w, limbs(0), limbs(5)).unwrap();
    assert_eq!(a.nullifier, at_other_position.nullifier);
    assert_ne!(a.prior_root, at_other_position.prior_root);
    let (in_other_scope, _) = build(&w, limbs(1), limbs(5)).unwrap();
    assert_ne!(a.nullifier, in_other_scope.nullifier);
}

#[test]
fn only_the_previous_stock_owner_can_authorize_the_preserved_serial_at_the_checkpoint() {
    let w = witness();
    let scope = limbs(0);
    let (expected, trace) = build(&w, scope, limbs(5)).unwrap();
    let pi = expected.public().to_felts().unwrap();
    assert!(StockTransferAir::rows_hold(&trace, &pi));
    let mut forged = w.clone();
    forged.spending_key = limbs(200);
    let (_, t) = build(&forged, scope, limbs(5)).unwrap();
    assert!(!StockTransferAir::rows_hold(&t, &pi));
    forged = w.clone();
    forged.lot_serial = limbs(202);
    let (changed, t) = build(&forged, scope, limbs(5)).unwrap();
    // Even without any other mismatch, the old lot and an output committing to a different
    // serial cannot satisfy the same trace.
    let mut changed_pi = expected.clone();
    changed_pi.successor = changed.successor;
    assert!(!StockTransferAir::rows_hold(
        &trace,
        &changed_pi.public().to_felts().unwrap()
    ));
    assert!(!StockTransferAir::rows_hold(&t, &pi));
    forged = w.clone();
    forged.siblings[DEPTH - 1] = limbs(204);
    let (_, t) = build(&forged, scope, limbs(5)).unwrap();
    assert!(!StockTransferAir::rows_hold(&t, &pi));
    forged = w.clone();
    forged.new_owner = owner_key(w.spending_key);
    assert!(build(&forged, scope, limbs(5)).is_err());
    forged = w.clone();
    forged.index = 1 << DEPTH;
    assert!(build(&forged, scope, limbs(5)).is_err());
    let stock_with_buyer_opening = stock_commitment(w.lot_serial, scope, w.new_owner, w.new_blind);
    assert_ne!(stock_with_buyer_opening, expected.successor);
    assert_eq!(
        allocated_commitment(w.lot_serial, scope, w.new_owner, w.new_blind),
        expected.successor
    );
}
