//! Statements, and the salted statement digest that seeds the transcript
//! (p01-transcript-v2 SPEC §1).
//!
//! The verifier and the prover take a [`PublicStatement`] of the proof's
//! shape: the circuit id and the `PI_FELTS` public-input limbs (canonical
//! felts, u64 little-endian in the digest). Every statement of one shape
//! encodes to the same number of felts, so the consuming instruction carries
//! the same number of bytes for every operation of that shape.
//!
//! - Profile R: [`PublicInputs`] names the fields of C6v2 (insert) and C7v2
//!   (spend), whose note-tree values are Poseidon2 digests (p01-poseidon2),
//!   4 canonical felts each, 16 felts in all.
//! - Profiles V48 and V36: 40 felts (SPEC-DELTA-V2-VALUE §1.2 and §5.1:
//!   index 37 V_min, 38 the tree index g, 39 the era; no padding left). WP5
//!   names them; until then a V48 or V36 statement is built from its limbs
//!   ([`PublicStatement::new`]).

use crate::params::{ProfileR, CIRCUIT_INSERT, CIRCUIT_SPEND, MAX_PI_FELTS, VERSION};
use crate::shape::{FixedArray, Shape};
use crate::Error;
use p01_ext3::Felt;
use p01_poseidon2::hash::Digest;
use p01_transcript_v2::{statement_digest, Sha256, Statement};

/// One statement of shape `S`, as the verifier and the prover take it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PublicStatement<S: Shape> {
    pub circuit_id: u16,
    /// `S::PI_FELTS` limbs; each must be canonical (< p), and the slots past
    /// the AIR's public inputs must be zero.
    pub limbs: S::PiLimbs,
}

impl<S: Shape> PublicStatement<S> {
    pub fn new(circuit_id: u16, limbs: S::PiLimbs) -> Self {
        PublicStatement { circuit_id, limbs }
    }

    /// The limbs as felts; refuses a non-canonical limb.
    pub fn to_felts(&self) -> Result<S::PiFelts, Error> {
        let mut out = S::PiFelts::filled(Felt::ZERO);
        for (o, l) in out.as_mut().iter_mut().zip(self.limbs.as_ref().iter()) {
            *o = Felt::from_canonical(*l).ok_or(Error::PublicInputs)?;
        }
        Ok(out)
    }
}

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
    pub fn to_limbs(&self) -> [u64; 16] {
        let mut out = [0u64; 16];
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

    pub fn to_felts(&self) -> Result<[Felt; 16], Error> {
        self.statement().to_felts()
    }

    pub fn to_bytes(&self) -> [u8; 16 * 8] {
        let mut out = [0u8; 16 * 8];
        for (i, l) in self.to_limbs().iter().enumerate() {
            out[8 * i..8 * i + 8].copy_from_slice(&l.to_le_bytes());
        }
        out
    }

    /// The profile-R statement the prover and the verifier take.
    pub fn statement(&self) -> PublicStatement<ProfileR> {
        PublicStatement { circuit_id: self.circuit_id(), limbs: self.to_limbs() }
    }
}

/// The digest the transcript starts from. `deployment` is the consuming
/// program id; `submitter` is the key that must sign the consuming
/// transaction; `salt` is the proof header's salt. The air_id is the shape's
/// (1 for R, 2 for V48, 3 for V36).
pub fn digest<S: Shape, H: Sha256>(
    st: &PublicStatement<S>,
    deployment: &[u8; 32],
    submitter: &[u8; 32],
    salt: &[u8; 32],
) -> Result<[u8; 32], Error> {
    let mut buf = [0u8; 8 * MAX_PI_FELTS];
    for (i, l) in st.limbs.as_ref().iter().enumerate() {
        buf[8 * i..8 * i + 8].copy_from_slice(&l.to_le_bytes());
    }
    let s = Statement {
        version: VERSION,
        air_id: S::AIR_ID,
        circuit_id: st.circuit_id,
        deployment,
        submitter,
        salt,
        public_inputs: &buf[..8 * S::PI_FELTS],
    };
    statement_digest::<H>(&s).map_err(Error::from)
}

/// The digest of a proof's statement, with the statement salt read from the
/// proof's header: what a client puts in the VerifyFragment instruction data
/// (SPEC §8) and what phase 2 recomputes (SPEC §9).
pub fn digest_for_proof<S: Shape, H: Sha256>(
    proof: &[u8],
    st: &PublicStatement<S>,
    deployment: &[u8; 32],
    submitter: &[u8; 32],
) -> Result<[u8; 32], Error> {
    let p = crate::proof::ProofView::<S>::new(proof)?;
    digest::<S, H>(st, deployment, submitter, p.salt())
}
