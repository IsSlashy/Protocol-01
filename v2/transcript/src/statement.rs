//! The salted statement digest (SPEC §1). It seeds the transcript, so every
//! challenge depends on the public inputs, the deployment and the submitter.

use crate::hash::Sha256;
use crate::Error;
use p01_ext3::Felt;

pub const STATEMENT_DS: &[u8; 16] = b"P01/v2/statement";

pub struct Statement<'a> {
    pub version: u16,
    pub air_id: u16,
    pub circuit_id: u16,
    /// The consuming program id (or any 32-byte deployment domain).
    pub deployment: &'a [u8; 32],
    /// The key that must sign the transaction consuming the proof
    /// (audit F05 / F55 / F70: a copied proof fails under another signer).
    pub submitter: &'a [u8; 32],
    /// Chosen by the prover, published with the proof.
    pub salt: &'a [u8; 32],
    /// Public inputs, each a canonical u64 little-endian (< p).
    pub public_inputs: &'a [u8],
}

pub fn statement_digest<H: Sha256>(s: &Statement<'_>) -> Result<[u8; 32], Error> {
    let pis = s.public_inputs;
    if !pis.len().is_multiple_of(8) || pis.len() / 8 > u32::MAX as usize {
        return Err(Error::PublicInputsLength { got: pis.len() });
    }
    for (i, c) in pis.as_chunks::<8>().0.iter().enumerate() {
        if Felt::from_le_bytes(c).is_err() {
            return Err(Error::NonCanonicalPublicInput { index: i });
        }
    }
    let n = (pis.len() / 8) as u32;
    Ok(H::hashv(&[
        STATEMENT_DS,
        &s.version.to_le_bytes(),
        &s.air_id.to_le_bytes(),
        &s.circuit_id.to_le_bytes(),
        s.deployment,
        s.submitter,
        s.salt,
        &n.to_le_bytes(),
        pis,
    ]))
}
