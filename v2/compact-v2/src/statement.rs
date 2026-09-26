//! Public inputs of C6v2 (insert) and C7v2 (spend), and the salted statement
//! digest that seeds the transcript (p01-transcript-v2 SPEC §1).
//!
//! The note-tree values are Poseidon2 digests (p01-poseidon2): 4 canonical
//! felts each. Both circuits encode to PI_FELTS = 16 felts, so the consuming
//! instruction carries the same number of bytes for either operation.

use crate::params::{AIR_ID, CIRCUIT_INSERT, CIRCUIT_SPEND, PI_FELTS, VERSION};
use crate::Error;
use p01_ext3::Felt;
use p01_poseidon2::hash::Digest;
use p01_transcript_v2::{statement_digest, Sha256, Statement};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PublicInputs {
    /// C6v2: append `commitment` at `leaf_index`, moving the root from
    /// `old_root` to `new_root` (the whole depth-22 path is in the circuit).
    Insert { commitment: Digest, old_root: Digest, new_root: Digest, leaf_index: u32 },
    /// C7v2: spend a note of the tree with root `root`. `pool_tag` must equal
    /// the tag stored for the pool, byte for byte (WP2 F1); `bind` binds the
    /// recipient and the operation data (WP5 / WP8 define it).
    Spend { nullifier: Digest, root: Digest, pool_tag: Digest, bind: Digest },
}

impl PublicInputs {
    pub fn circuit_id(&self) -> u16 {
        match self {
            PublicInputs::Insert { .. } => CIRCUIT_INSERT,
            PublicInputs::Spend { .. } => CIRCUIT_SPEND,
        }
    }

    /// 16 u64 limbs: Insert = C ‖ old_root ‖ new_root ‖ leaf_index ‖ 0 0 0;
    /// Spend = N ‖ root ‖ pool_tag ‖ bind.
    pub fn to_limbs(&self) -> [u64; PI_FELTS] {
        let mut out = [0u64; PI_FELTS];
        let parts: [[u64; 4]; 4] = match self {
            PublicInputs::Insert { commitment, old_root, new_root, leaf_index } => {
                [commitment.limbs(), old_root.limbs(), new_root.limbs(), [*leaf_index as u64, 0, 0, 0]]
            }
            PublicInputs::Spend { nullifier, root, pool_tag, bind } => {
                [nullifier.limbs(), root.limbs(), pool_tag.limbs(), bind.limbs()]
            }
        };
        for (i, p) in parts.iter().enumerate() {
            out[4 * i..4 * i + 4].copy_from_slice(p);
        }
        out
    }

    pub fn to_felts(&self) -> Result<[Felt; PI_FELTS], Error> {
        let limbs = self.to_limbs();
        let mut out = [Felt::ZERO; PI_FELTS];
        for (o, l) in out.iter_mut().zip(limbs.iter()) {
            *o = Felt::from_canonical(*l).ok_or(Error::PublicInputs)?;
        }
        Ok(out)
    }

    pub fn to_bytes(&self) -> [u8; PI_FELTS * 8] {
        let mut out = [0u8; PI_FELTS * 8];
        for (i, l) in self.to_limbs().iter().enumerate() {
            out[8 * i..8 * i + 8].copy_from_slice(&l.to_le_bytes());
        }
        out
    }
}

/// The digest the transcript starts from. `deployment` is the consuming
/// program id; `submitter` is the key that must sign the consuming
/// transaction; `salt` is the proof header's salt.
pub fn digest<H: Sha256>(
    pi: &PublicInputs,
    deployment: &[u8; 32],
    submitter: &[u8; 32],
    salt: &[u8; 32],
) -> Result<[u8; 32], Error> {
    let bytes = pi.to_bytes();
    let s = Statement {
        version: VERSION,
        air_id: AIR_ID,
        circuit_id: pi.circuit_id(),
        deployment,
        submitter,
        salt,
        public_inputs: &bytes,
    };
    statement_digest::<H>(&s).map_err(Error::from)
}

/// The digest of a proof's statement, with the statement salt read from the
/// proof's header: what a client puts in the VerifyFragment instruction data
/// (SPEC §8) and what phase 2 recomputes (SPEC §9).
pub fn digest_for_proof<H: Sha256>(
    proof: &[u8],
    pi: &PublicInputs,
    deployment: &[u8; 32],
    submitter: &[u8; 32],
) -> Result<[u8; 32], Error> {
    let p = crate::proof::ProofView::new(proof)?;
    digest::<H>(pi, deployment, submitter, p.salt())
}
