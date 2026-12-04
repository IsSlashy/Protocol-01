//! Post-quantum signature checks on Solana, for Spout's leveraged buy quote. Two verifiers:
//!
//! Tag 0, Styx WOTS: one Styx WOTS signature (W=16, 64 message chains and 3 checksum chains,
//! SHA-256, same chain rule as specter-sdk `wotsVerify`) and a Merkle path from the signer's
//! public key hash to a stored root, so one root can stand for 2^h one-time keys. Unlike
//! `wotsVerify`, the public key is not sent: the program finishes each chain from the signature
//! and hashes the result. Data: tag, message digest (32), root (32), leaf index (u32 LE),
//! height h (u8). Buffer: signature (67 x 32) then the path (h x 32).
//!
//! Tag 1, LMS (RFC 8554, LMS_SHA256_M32_H5..H25 with LMOTS_SHA256_N32_W4): the standard
//! version, with every chain step keyed by the tree id I, the leaf q, the chain i and the step j,
//! and a randomizer C in the message hash. Data: tag, I (16), root T[1] (32), then the message
//! itself (the quote). Buffer: the LMS signature as RFC 8554 section 5.4 lays it out.
//!
//! In both, the buffer is an account the signature was written to first, in chunks, as
//! p01_stark_verifier_v2 `write_chunk` does for proofs: it does not fit a 1,232-byte transaction.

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
pub const WOTS_DATA_LEN: usize = 1 + 32 + 32 + 4 + 1;

pub const TAG_STYX_WOTS: u8 = 0;
pub const TAG_LMS: u8 = 1;

// RFC 8554 section 4.1 and 5.1: type codes and domain separators.
pub const LMOTS_SHA256_N32_W4: u32 = 3;
pub const D_PBLC: [u8; 2] = [0x80, 0x80];
pub const D_MESG: [u8; 2] = [0x81, 0x81];
pub const D_LEAF: [u8; 2] = [0x82, 0x82];
pub const D_INTR: [u8; 2] = [0x83, 0x83];
/// q (4), LM-OTS type (4), C (32), y (67 x 32), LMS type (4); the path follows.
pub const LMS_PATH_OFFSET: usize = 4 + 4 + 32 + SIG_LEN + 4;

/// Tree height for an LMS_SHA256_M32_Hx type code (RFC 8554 table 2).
pub fn lms_height(lms_type: u32) -> Option<usize> {
    match lms_type {
        5 => Some(5),
        6 => Some(10),
        7 => Some(15),
        8 => Some(20),
        9 => Some(25),
        _ => None,
    }
}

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

/// LM-OTS W4 coefficients of Q || Cksm(Q) (RFC 8554 section 4.4): 64 nibbles of Q, then the
/// 16-bit checksum sum(15 - coef) shifted left by ls = 4, read as three more nibbles.
pub fn lmots_coefs(q_digest: &[u8; 32]) -> [u8; CHAINS] {
    let mut c = [0u8; CHAINS];
    let mut sum: u16 = 0;
    for i in 0..MSG_CHAINS {
        let b = q_digest[i / 2];
        let n = if i % 2 == 0 { b >> 4 } else { b & 15 };
        c[i] = n;
        sum += (MAX_STEP - n) as u16;
    }
    let ck = (sum << 4).to_be_bytes();
    c[64] = ck[0] >> 4;
    c[65] = ck[0] & 15;
    c[66] = ck[1] >> 4;
    c
}

pub fn process_instruction(_program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let buffer = accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    let buf = buffer.try_borrow_data()?;
    match data.first() {
        Some(&TAG_STYX_WOTS) => verify_styx_wots(&data[1..], &buf),
        Some(&TAG_LMS) => verify_lms(&data[1..], &buf),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn verify_styx_wots(data: &[u8], buf: &[u8]) -> ProgramResult {
    if data.len() != WOTS_DATA_LEN - 1 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let msg: [u8; 32] = data[0..32].try_into().unwrap();
    let root = &data[32..64];
    let mut index = u32::from_le_bytes(data[64..68].try_into().unwrap());
    let height = data[68] as usize;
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

fn verify_lms(data: &[u8], sig: &[u8]) -> ProgramResult {
    if data.len() < 16 + 32 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let id = &data[0..16];
    let root = &data[16..48];
    let message = &data[48..];
    if sig.len() < LMS_PATH_OFFSET {
        return Err(ProgramError::AccountDataTooSmall);
    }
    let q = u32::from_be_bytes(sig[0..4].try_into().unwrap());
    if u32::from_be_bytes(sig[4..8].try_into().unwrap()) != LMOTS_SHA256_N32_W4 {
        return Err(ProgramError::InvalidArgument);
    }
    let c = &sig[8..40];
    let y = &sig[40..40 + SIG_LEN];
    let lms_type = u32::from_be_bytes(sig[LMS_PATH_OFFSET - 4..LMS_PATH_OFFSET].try_into().unwrap());
    let height = lms_height(lms_type).ok_or(ProgramError::InvalidArgument)?;
    if sig.len() < LMS_PATH_OFFSET + height * N || (q as u64) >= (1u64 << height) {
        return Err(ProgramError::InvalidArgument);
    }
    let path = &sig[LMS_PATH_OFFSET..LMS_PATH_OFFSET + height * N];
    let q_be = q.to_be_bytes();

    // Q = H(I || u32str(q) || D_MESG || C || message); the message is the quote itself.
    let q_digest = hashv(&[id, &q_be, &D_MESG, c, message]).to_bytes();
    let coefs = lmots_coefs(&q_digest);

    // Each step hashes I || u32str(q) || u16str(i) || u8str(j) || tmp, kept contiguous so the
    // syscall charges one slice: 85 + 55 / 2 CU.
    let mut step = [0u8; 16 + 4 + 2 + 1 + 32];
    step[0..16].copy_from_slice(id);
    step[16..20].copy_from_slice(&q_be);
    let mut kc_input = Vec::with_capacity(16 + 4 + 2 + SIG_LEN);
    kc_input.extend_from_slice(id);
    kc_input.extend_from_slice(&q_be);
    kc_input.extend_from_slice(&D_PBLC);
    for (i, &a) in coefs.iter().enumerate() {
        step[20..22].copy_from_slice(&(i as u16).to_be_bytes());
        step[23..55].copy_from_slice(&y[i * N..(i + 1) * N]);
        for j in a..MAX_STEP {
            step[22] = j;
            let next = hashv(&[&step]).to_bytes();
            step[23..55].copy_from_slice(&next);
        }
        kc_input.extend_from_slice(&step[23..55]);
    }
    let kc = hashv(&[&kc_input]).to_bytes();

    // Leaf H(I || u32str(r) || D_LEAF || Kc) with r = 2^h + q, then up the authentication path.
    let mut node_num: u32 = (1u32 << height) + q;
    let mut leaf = [0u8; 16 + 4 + 2 + 32];
    leaf[0..16].copy_from_slice(id);
    leaf[16..20].copy_from_slice(&node_num.to_be_bytes());
    leaf[20..22].copy_from_slice(&D_LEAF);
    leaf[22..54].copy_from_slice(&kc);
    let mut tmp = hashv(&[&leaf]).to_bytes();
    let mut inner = [0u8; 16 + 4 + 2 + 64];
    inner[0..16].copy_from_slice(id);
    inner[20..22].copy_from_slice(&D_INTR);
    for level in 0..height {
        let sibling = &path[level * N..(level + 1) * N];
        inner[16..20].copy_from_slice(&(node_num / 2).to_be_bytes());
        if node_num % 2 == 1 {
            inner[22..54].copy_from_slice(sibling);
            inner[54..86].copy_from_slice(&tmp);
        } else {
            inner[22..54].copy_from_slice(&tmp);
            inner[54..86].copy_from_slice(sibling);
        }
        tmp = hashv(&[&inner]).to_bytes();
        node_num /= 2;
    }
    if tmp.as_slice() != root {
        return Err(ProgramError::InvalidArgument);
    }
    Ok(())
}
