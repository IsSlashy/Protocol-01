//! Poseidon2 compute-unit probe (WP8, 2026-10-02).
//!
//! SPEC-DELTA-V2-VALUE 6.3: before anything else, measure one Poseidon2
//! permutation compiled for SBF; above about 83k CU the crank is not the
//! design and the founder chooses the batch-insert fallback. This program runs
//! the real `p01_poseidon2` code n times on operands read from instruction
//! data, so `tests/poseidon2_sbf_cu.rs` reads the cost of one operation off
//! the slope of the compute units against n.
//!
//! It checks nothing and is never deployed.
//!
//! Instruction data: `[0]` variant, `[1..5]` n (u32 LE), then the operands
//! (u64 LE felts). No accounts.

#![allow(unexpected_cfgs)]

use p01_poseidon2::hash::{hash_elements, Digest, Domain};
use p01_poseidon2::permutation::permute;
use p01_poseidon2::tree::compress;

extern "C" {
    fn sol_set_return_data(data: *const u8, length: u64);
}

/// Parse and return n. Operands: none.
pub const V_BASELINE: u8 = 0;
/// n chained permutations of a 12-felt state. Operands: 12 felts. Returns 12 felts.
pub const V_PERMUTE: u8 = 1;
/// n chained deposit leaves, S_262 over 19 felts (3 permutations each); the
/// first felt of each leaf feeds the next. Operands: 19 felts. Returns 4 felts.
pub const V_LEAF: u8 = 2;
/// n chained Merkle nodes, compress(cur, sib) (1 permutation each).
/// Operands: 8 felts (cur, sib). Returns 4 felts.
pub const V_COMPRESS: u8 = 3;

pub const ERR_ACCOUNTS: u64 = 1;
pub const ERR_SHORT_DATA: u64 = 2;
pub const ERR_UNKNOWN_VARIANT: u64 = 3;
pub const ERR_OPERAND: u64 = 4;

fn u64_at(d: &[u8], off: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[off..off + 8]);
    u64::from_le_bytes(b)
}

fn set_return(bytes: &[u8]) {
    unsafe { sol_set_return_data(bytes.as_ptr(), bytes.len() as u64) }
}

#[inline(never)]
fn permute_chain(s: &mut [u64; 12], n: u32) {
    for _ in 0..n {
        permute(s);
    }
}

#[inline(never)]
fn leaf_chain(m: &mut [u64; 19], n: u32) -> Option<Digest> {
    let mut last = None;
    for _ in 0..n {
        let d = hash_elements(Domain::sponge(262)?, &m[..]).ok()?;
        m[0] = d.limbs()[0];
        last = Some(d);
    }
    last
}

#[inline(never)]
fn compress_chain(mut cur: Digest, sib: &Digest, n: u32) -> Digest {
    for _ in 0..n {
        cur = compress(&cur, sib);
    }
    cur
}

fn digest_bytes(d: &Digest) -> [u8; 32] {
    let mut o = [0u8; 32];
    for (i, l) in d.limbs().iter().enumerate() {
        o[8 * i..8 * i + 8].copy_from_slice(&l.to_le_bytes());
    }
    o
}

fn run(data: &[u8]) -> u64 {
    if data.len() < 5 {
        return ERR_SHORT_DATA;
    }
    let variant = data[0];
    let mut nb = [0u8; 4];
    nb.copy_from_slice(&data[1..5]);
    let n = u32::from_le_bytes(nb);
    let ops = &data[5..];
    match variant {
        V_BASELINE => set_return(&(n as u64).to_le_bytes()),
        V_PERMUTE => {
            if ops.len() < 96 {
                return ERR_SHORT_DATA;
            }
            let mut s = [0u64; 12];
            for (i, x) in s.iter_mut().enumerate() {
                *x = u64_at(ops, 8 * i);
            }
            permute_chain(&mut s, n);
            let mut out = [0u8; 96];
            for (i, x) in s.iter().enumerate() {
                out[8 * i..8 * i + 8].copy_from_slice(&x.to_le_bytes());
            }
            set_return(&out);
        }
        V_LEAF => {
            if ops.len() < 19 * 8 {
                return ERR_SHORT_DATA;
            }
            let mut m = [0u64; 19];
            for (i, x) in m.iter_mut().enumerate() {
                *x = u64_at(ops, 8 * i);
            }
            match leaf_chain(&mut m, n) {
                Some(d) => set_return(&digest_bytes(&d)),
                None => {
                    if n != 0 {
                        return ERR_OPERAND;
                    }
                    set_return(&[0u8; 32]);
                }
            }
        }
        V_COMPRESS => {
            if ops.len() < 64 {
                return ERR_SHORT_DATA;
            }
            let mut a = [0u64; 4];
            let mut b = [0u64; 4];
            for i in 0..4 {
                a[i] = u64_at(ops, 8 * i);
                b[i] = u64_at(ops, 32 + 8 * i);
            }
            let (Some(cur), Some(sib)) = (Digest::from_limbs(a), Digest::from_limbs(b)) else {
                return ERR_OPERAND;
            };
            let r = compress_chain(cur, &sib, n);
            set_return(&digest_bytes(&r));
        }
        _ => return ERR_UNKNOWN_VARIANT,
    }
    0
}

/// Raw SBF entry point (`cargo-build-sbf` links with `--entry=entrypoint`).
/// With zero accounts the input is `[0..8]` num_accounts = 0, `[8..16]` the
/// instruction-data length, `[16..]` the data.
///
/// # Safety
/// `input` is the runtime's buffer; the reads stay inside its header and the
/// declared instruction data.
#[no_mangle]
pub unsafe extern "C" fn entrypoint(input: *mut u8) -> u64 {
    let num_accounts = core::ptr::read_unaligned(input as *const u64);
    if num_accounts != 0 {
        return ERR_ACCOUNTS;
    }
    let data_len = core::ptr::read_unaligned(input.add(8) as *const u64) as usize;
    let data = core::slice::from_raw_parts(input.add(16), data_len);
    run(data)
}
