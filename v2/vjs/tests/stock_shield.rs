#![cfg(feature = "stock-transfer")]

use p01_compact_v2::Felt;
use p01_transcript_v2::Sha2Backend;
use p01_vjs::stock_shield::{InventoryCheckpoint, ShieldError, StockShield};
use p01_vjs::stock_transfer::{Digest, FACE};

fn digest(n: u64) -> Digest {
    [Felt::from_canonical(n).unwrap(); 4]
}

fn purchase() -> StockShield<'static> {
    StockShield {
        pool: &[3; 32],
        era: 2,
        checkpoint: InventoryCheckpoint {
            slot: 40,
            root: digest(11),
        },
        deposit_payer: &[5; 32],
        principal_lamports: FACE,
        replacement: digest(6),
        successor: digest(12),
        delivery_hash: [7; 32],
    }
}

#[test]
fn principal_snapshot_and_distinct_outputs_are_checked_before_proving() {
    let mut p = purchase();
    for slot in [39, 40] {
        assert_eq!(
            p.statement::<Sha2Backend>(digest(14), slot).err(),
            Some(ShieldError::StockNotOlder)
        );
    }
    assert!(p.statement::<Sha2Backend>(digest(14), 41).is_ok());
    p.principal_lamports -= 1;
    assert_eq!(
        p.statement::<Sha2Backend>(digest(14), 41).err(),
        Some(ShieldError::WrongPrincipal)
    );
    p.principal_lamports = FACE;
    p.replacement = p.successor;
    assert_eq!(
        p.statement::<Sha2Backend>(digest(14), 41).err(),
        Some(ShieldError::RepeatedCommitment)
    );
}

#[test]
fn changing_either_side_of_a_shield_changes_its_statement() {
    let statement = |p: StockShield<'_>, slot| {
        p.statement::<Sha2Backend>(digest(14), slot)
            .unwrap()
            .public()
            .limbs
    };
    let original = statement(purchase(), 41);
    assert_eq!(original, statement(purchase(), 45));
    for modified in [
        StockShield {
            pool: &[8; 32],
            ..purchase()
        },
        StockShield {
            era: 3,
            ..purchase()
        },
        StockShield {
            checkpoint: InventoryCheckpoint {
                slot: 39,
                root: digest(11),
            },
            ..purchase()
        },
        StockShield {
            checkpoint: InventoryCheckpoint {
                slot: 40,
                root: digest(9),
            },
            ..purchase()
        },
        StockShield {
            deposit_payer: &[10; 32],
            ..purchase()
        },
        StockShield {
            replacement: digest(21),
            ..purchase()
        },
        StockShield {
            successor: digest(22),
            ..purchase()
        },
        StockShield {
            delivery_hash: [20; 32],
            ..purchase()
        },
    ] {
        assert_ne!(original[16..20], statement(modified, 41)[16..20]);
    }
}
