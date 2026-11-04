//! Statements, and the salted statement digest that seeds the transcript
//! (p01-transcript-v2 SPEC §1).
//!
//! The verifier and the prover take a [`PublicStatement`] of the proof's
//! shape: the circuit id and the `PI_FELTS` public-input limbs (canonical
//! felts, u64 little-endian in the digest). Every statement of one shape
//! encodes to the same number of felts, so the consuming instruction carries
//! the same number of bytes for every operation of that shape.
//!
//! Profile V61: 40 felts (SPEC-DELTA-V2-VALUE §1.2 and §5.1: index 37 V_min,
//! 38 the tree index g, 39 the era; no padding left). `p01-vjs` names them; a
//! statement is built from its limbs ([`PublicStatement::new`]). The
//! `PublicInputs` of profile R (C6v2 and C7v2) went with that profile.

use crate::params::{MAX_PI_FELTS, VERSION};
use crate::shape::{FixedArray, Shape};
use crate::Error;
use crate::Felt;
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

/// The digest the transcript starts from. `deployment` is the consuming
/// program id; `submitter` is the key that must sign the consuming
/// transaction; `salt` is the proof header's salt. The air_id is the shape's
/// (4 for V61; 1, 2 and 3 were R, V48 and V36).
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
