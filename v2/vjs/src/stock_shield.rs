//! Public statement for an allocation of a previously funded 1 SOL stock note.
//! The consumer supplies its own pool address, authenticated inventory checkpoint, signed
//! recharge and clock slot. A relayer-supplied root or slot does not establish seniority.

use crate::stock_transfer::{stock_operation, stock_scope, Digest, StockTransferStatement, FACE};
use p01_transcript_v2::Sha256;

#[derive(Clone, Copy)]
pub struct InventoryCheckpoint {
    pub slot: u64,
    pub root: Digest,
}

pub struct StockShield<'a> {
    pub pool: &'a [u8; 32],
    pub era: u64,
    pub checkpoint: InventoryCheckpoint,
    pub deposit_payer: &'a [u8; 32],
    /// Net collateral, excluding protocol charges and network fees.
    pub principal_lamports: u64,
    /// The separately funded stock note replacing the lot allocated to the depositor.
    pub replacement: Digest,
    /// Already checked by the receiving wallet against its own opening before authorizing payment.
    pub successor: Digest,
    /// Hash of the actual encrypted delivery record.
    pub delivery_hash: [u8; 32],
}

#[derive(Debug, PartialEq, Eq)]
pub enum ShieldError {
    WrongPrincipal,
    StockNotOlder,
    RepeatedCommitment,
}

fn encode_digest(value: Digest) -> [u8; 32] {
    let mut bytes = [0; 32];
    for (chunk, limb) in bytes.chunks_exact_mut(8).zip(value) {
        chunk.copy_from_slice(&limb.as_u64().to_le_bytes());
    }
    bytes
}

impl StockShield<'_> {
    /// Constructs the proof statement from the operation being authorized. Building a statement
    /// neither debits funds nor consumes a nullifier. The consumer must do both atomically with
    /// verification, validation of the replacement stock, and insertion of the two distinct outputs.
    pub fn statement<H: Sha256>(
        &self,
        nullifier: Digest,
        execution_slot: u64,
    ) -> Result<StockTransferStatement, ShieldError> {
        if self.principal_lamports != FACE {
            return Err(ShieldError::WrongPrincipal);
        }
        if self.checkpoint.slot >= execution_slot {
            return Err(ShieldError::StockNotOlder);
        }
        if self.successor == self.replacement {
            return Err(ShieldError::RepeatedCommitment);
        }
        let scope = stock_scope::<H>(self.pool, self.era);
        // Fixed-width fields. Do not bind the future execution slot: only the authenticated
        // snapshot is chosen before proving, and it must predate actual settlement on chain.
        let mut encoding = [0; 32 * 6 + 8 * 2];
        let mut rest: &mut [u8] = &mut encoding;
        for field in [
            &encode_digest(scope)[..],
            &self.checkpoint.slot.to_le_bytes(),
            &encode_digest(self.checkpoint.root),
            self.deposit_payer,
            &self.principal_lamports.to_le_bytes(),
            &encode_digest(self.replacement),
            &encode_digest(self.successor),
            &self.delivery_hash,
        ] {
            let (dest, tail) = rest.split_at_mut(field.len());
            dest.copy_from_slice(field);
            rest = tail;
        }
        Ok(StockTransferStatement {
            prior_root: self.checkpoint.root,
            nullifier,
            successor: self.successor,
            scope,
            operation: stock_operation::<H>(&encoding),
        })
    }
}
