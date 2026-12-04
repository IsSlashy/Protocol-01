//! Verifies one Styx WOTS signature (W=16, 64 message chains and 3 checksum chains, SHA-256,
//! same chain rule as specter-sdk `wotsVerify`) and a Merkle path from the signer's public key
//! hash to a stored root, so one root can stand for 2^h one-time keys.
//!
//! Unlike `wotsVerify`, the public key is not sent: the program finishes each chain from the
//! signature and hashes the result, which is the public key hash if the signature is valid.
//! That halves the bytes to send (2,144 instead of 4,288).
//!
//! Accounts: [buffer] holding signature (67 x 32 bytes) then the path (h x 32 bytes), as the
//! chunked upload of p01_stark_verifier_v2 would leave it.
//! Data: message digest (32), root (32), leaf index (u32 LE), height h (u8).

use solana_program::{
    account_info::AccountInfo, entrypoint::ProgramResult, hash::hashv, program_error::ProgramError,
    pubkey::Pubkey,
};

#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process_instruction);

pub const N: usize = 32;
pub const MSG_CHAINS: usize = 64;
pub const CHAINS: usize = 67;
pub const MAX_STEP: u8 = 15;
pub const SIG_LEN: usize = CHAINS * N;
pub const DATA_LEN: usize = 32 + 32 + 4 + 1;

/// The 67 chain positions for a 32-byte digest: 64 nibbles, high nibble first, then the
/// checksum sum(15 - nibble) as three nibbles (specter-sdk `extractNibbles`, `computeChecksum`).
pub fn chain_steps(msg: &[u8; 32]) -> [u8; CHAINS] {
    let mut steps = [0u8; CHAINS];
    let mut checksum: u32 = 0;
    for i in 0..MSG_CHAINS {
        let b = msg[i / 2];
        let n = if i % 2 == 0 { b >> 4 } else { b & 15 };
        steps[i] = n;
        checksum += (MAX_STEP - n) as u32;
    }
    steps[64] = ((checksum >> 8) & 15) as u8;
    steps[65] = ((checksum >> 4) & 15) as u8;
    steps[66] = (checksum & 15) as u8;
    steps
}

pub fn process_instruction(_program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() != DATA_LEN {
        return Err(ProgramError::InvalidInstructionData);
    }
    let msg: [u8; 32] = data[0..32].try_into().unwrap();
    let root = &data[32..64];
    let mut index = u32::from_le_bytes(data[64..68].try_into().unwrap());
    let height = data[68] as usize;

    let buffer = accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    let buf = buffer.try_borrow_data()?;
    if buf.len() < SIG_LEN + height * N {
        return Err(ProgramError::AccountDataTooSmall);
    }

    let steps = chain_steps(&msg);
    let mut public_key = Vec::with_capacity(SIG_LEN);
    for (i, &count) in steps.iter().enumerate() {
        let mut cur: [u8; 32] = buf[i * N..(i + 1) * N].try_into().unwrap();
        for _ in 0..count {
            cur = hashv(&[&cur]).to_bytes();
        }
        public_key.extend_from_slice(&cur);
    }
    let mut node = hashv(&[&public_key]).to_bytes();

    let path = &buf[SIG_LEN..SIG_LEN + height * N];
    for level in 0..height {
        let sibling = &path[level * N..(level + 1) * N];
        node = if index & 1 == 0 { hashv(&[&node, sibling]) } else { hashv(&[sibling, &node]) }.to_bytes();
        index >>= 1;
    }
    if node.as_slice() != root {
        return Err(ProgramError::InvalidArgument);
    }
    Ok(())
}
