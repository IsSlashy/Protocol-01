//! F_p^4 compute-unit probe (lane ext4, 2026-11-04).
//!
//! The lane brief asks for the fastest correct F_p^4 multiply on SBF, measured
//! in litesvm as SPEC 11 did for F_p^3 (WP0f: Karatsuba 663.17 CU against
//! 845.10 CU for schoolbook). This program runs the real `p01_ext4` code (and,
//! for calibration against WP0f, `p01_ext3`) n times in a dependent chain on
//! operands read from instruction data, so `tests/ext4_mul_cu.rs` reads the
//! cost of one operation off the slope of the compute units against n.
//!
//! It checks nothing and is never deployed.
//!
//! Instruction data: `[0]` variant, `[1..5]` n (u32 LE), then 8 operand felts
//! (u64 LE): a = felts 0..4, b = felts 4..8. No accounts. Returns the chain's
//! final value (32 bytes; 24 for F_p^3, 8 for F_p).

#![allow(unexpected_cfgs)]

use p01_ext3::{Ext3, Felt};
use p01_ext4::Ext4;

extern "C" {
    fn sol_set_return_data(data: *const u8, length: u64);
}

pub const V_BASELINE: u8 = 0;
/// x = x * b with `Ext4::mul` (the multiply the verifier runs).
pub const V_MUL: u8 = 1;
pub const V_MUL_SCHOOLBOOK: u8 = 2;
pub const V_MUL_KARATSUBA: u8 = 3;
/// x = x^2 with `Ext4::square` (the square the verifier runs).
pub const V_SQUARE: u8 = 4;
/// x = x * b0 (base scalar).
pub const V_MUL_BASE: u8 = 5;
/// x = phi(x).
pub const V_FROBENIUS: u8 = 6;
/// x = (x + b)^-1.
pub const V_INV: u8 = 7;
/// x = x * b in F_p^3 (Karatsuba, WP0f measured 663.17 CU).
pub const V_EXT3_MUL: u8 = 8;
/// x = x * b0 in F_p (WP0f measured 76.93 CU).
pub const V_FELT_MUL: u8 = 9;
/// x = x + b.
pub const V_ADD: u8 = 10;
/// x = x * b, schoolbook with exact sums.
pub const V_MUL_WIDE: u8 = 11;
/// x = x^2 with exact sums.
pub const V_SQUARE_WIDE: u8 = 12;
/// x = x * b with `mul_mixed` (the `*` operator on SBF), b not in the base field.
pub const V_MUL_MIXED: u8 = 13;
/// x = x * (b0, 0, 0, 0) with `mul_mixed`: the base-field path.
pub const V_MUL_MIXED_BASE: u8 = 14;

pub const ERR_ACCOUNTS: u64 = 1;
pub const ERR_SHORT_DATA: u64 = 2;
pub const ERR_UNKNOWN_VARIANT: u64 = 3;
pub const ERR_OPERAND: u64 = 4;

fn felt_at(d: &[u8], i: usize) -> Option<Felt> {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[8 * i..8 * i + 8]);
    Felt::from_canonical(u64::from_le_bytes(b))
}

fn set_return(bytes: &[u8]) {
    unsafe { sol_set_return_data(bytes.as_ptr(), bytes.len() as u64) }
}

macro_rules! chain {
    ($name:ident, $t:ty, |$x:ident, $b:ident| $body:expr) => {
        #[inline(never)]
        fn $name(mut $x: $t, $b: $t, n: u32) -> $t {
            for _ in 0..n {
                $x = core::hint::black_box($body);
            }
            $x
        }
    };
}

chain!(mul_chain, Ext4, |x, b| x.mul(b));
chain!(mul_schoolbook_chain, Ext4, |x, b| x.mul_schoolbook(b));
chain!(mul_karatsuba_chain, Ext4, |x, b| x.mul_karatsuba(b));
chain!(square_chain, Ext4, |x, b| { let _ = b; x.square() });
chain!(mul_wide_chain, Ext4, |x, b| x.mul_wide(b));
chain!(square_wide_chain, Ext4, |x, b| { let _ = b; x.square_wide() });
chain!(mul_mixed_chain, Ext4, |x, b| x.mul_mixed(b));
chain!(frobenius_chain, Ext4, |x, b| { let _ = b; x.frobenius() });
chain!(inv_chain, Ext4, |x, b| x.add(b).inv().unwrap_or(Ext4::ONE));
chain!(add_chain, Ext4, |x, b| x.add(b));
chain!(ext3_mul_chain, Ext3, |x, b| x.mul(b));
chain!(felt_mul_chain, Felt, |x, b| x.mul(b));

#[inline(never)]
fn mul_base_chain(mut x: Ext4, s: Felt, n: u32) -> Ext4 {
    for _ in 0..n {
        x = core::hint::black_box(x.mul_base(s));
    }
    x
}

fn run(data: &[u8]) -> u64 {
    if data.len() < 5 + 64 {
        return ERR_SHORT_DATA;
    }
    let variant = data[0];
    let mut nb = [0u8; 4];
    nb.copy_from_slice(&data[1..5]);
    let n = u32::from_le_bytes(nb);
    let ops = &data[5..];
    let mut f = [Felt::ZERO; 8];
    for (i, x) in f.iter_mut().enumerate() {
        match felt_at(ops, i) {
            Some(v) => *x = v,
            None => return ERR_OPERAND,
        }
    }
    let a = Ext4::new(f[0], f[1], f[2], f[3]);
    let b = Ext4::new(f[4], f[5], f[6], f[7]);
    let r = match variant {
        V_BASELINE => {
            set_return(&(n as u64).to_le_bytes());
            return 0;
        }
        V_MUL => mul_chain(a, b, n),
        V_MUL_SCHOOLBOOK => mul_schoolbook_chain(a, b, n),
        V_MUL_KARATSUBA => mul_karatsuba_chain(a, b, n),
        V_SQUARE => square_chain(a, b, n),
        V_MUL_BASE => mul_base_chain(a, f[4], n),
        V_FROBENIUS => frobenius_chain(a, b, n),
        V_INV => inv_chain(a, b, n),
        V_ADD => add_chain(a, b, n),
        V_MUL_WIDE => mul_wide_chain(a, b, n),
        V_SQUARE_WIDE => square_wide_chain(a, b, n),
        V_MUL_MIXED => mul_mixed_chain(a, b, n),
        V_MUL_MIXED_BASE => mul_mixed_chain(a, Ext4::from_base(f[4]), n),
        V_EXT3_MUL => {
            let r = ext3_mul_chain(Ext3::new(f[0], f[1], f[2]), Ext3::new(f[4], f[5], f[6]), n);
            set_return(&r.to_bytes());
            return 0;
        }
        V_FELT_MUL => {
            let r = felt_mul_chain(f[0], f[4], n);
            set_return(&r.to_le_bytes());
            return 0;
        }
        _ => return ERR_UNKNOWN_VARIANT,
    };
    set_return(&r.to_bytes());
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
