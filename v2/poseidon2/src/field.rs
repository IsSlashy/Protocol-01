//! Goldilocks field, p = 2^64 - 2^32 + 1, on canonical `u64` values in [0, p).
//!
//! No `unsafe`, no heap. Uses 2^64 = 2^32 - 1 (mod p) and 2^96 = -1 (mod p).
//!
//! Inputs: `canonical`, `reduce128`, `mul` and `pow7` are total (any u64 / u128 in, the
//! canonical residue out). `add` and `sub` require canonical inputs and check that only in
//! debug builds (`debug_assert!`); they do not refuse or reduce a non-canonical value in
//! release. These are arithmetic helpers, not hashing entry points (see `SPEC.md`,
//! "Canonical inputs only").
//!
//! NO TIMING CLAIM. The source writes the conditional corrections as mask selects instead of
//! `if`, but that does not make the compiled code branch-free: the compiler may turn a mask
//! select back into a branch, and it does. rustc 1.98.1 on x86_64 (release, lto off,
//! codegen-units 1) compiles `canonical()` inside `permute_with::<22>` into data-dependent
//! forward branches (`cmp; ja` / `sub; jb`, each skipping one `mov`), and `hash_elements` also
//! has data-dependent jumps (v2-run/WP2-REPORT.md, "Timing"). So the running time may depend on
//! the data, secret inputs included. Code that needs constant time must check the compiled
//! output for each target it ships to (x86_64, wasm32, SBF).

/// The Goldilocks prime.
pub const P: u64 = 0xFFFF_FFFF_0000_0001;
/// 2^32 - 1 = 2^64 mod p.
const EPSILON: u64 = 0xFFFF_FFFF;

/// All-ones if `b`, else zero.
#[inline(always)]
const fn mask(b: bool) -> u64 {
    0u64.wrapping_sub(b as u64)
}

/// Maps any u64 to its canonical representative (one conditional subtraction, as 2^64 < 2p).
#[inline(always)]
pub const fn canonical(x: u64) -> u64 {
    let (d, borrow) = x.overflowing_sub(P);
    // borrow <=> x < p: keep x; otherwise keep x - p.
    (x & mask(borrow)) | (d & !mask(borrow))
}

/// a + b. **Precondition: a, b canonical (< p)**; on other inputs the result can be wrong
/// (`add(u64::MAX, u64::MAX)` is not the residue), so debug builds check it with
/// `debug_assert!` (verifier probe p10, round 3). Release builds do not check.
#[inline(always)]
pub const fn add(a: u64, b: u64) -> u64 {
    debug_assert!(a < P && b < P, "field::add: non-canonical input (>= p)");
    let (s, over) = a.overflowing_add(b);
    // If the u64 sum overflowed, the true sum is s + 2^64 = s + EPSILON (mod p); since
    // a + b <= 2p - 2, s <= 2^64 - 2^33, so s + EPSILON < p: no overflow, already canonical.
    // Otherwise s < 2^64 < 2p and one conditional subtraction makes it canonical.
    canonical(s.wrapping_add(EPSILON & mask(over)))
}

/// a - b. **Precondition: a, b canonical (< p)**; on other inputs the result can be
/// non-canonical (`sub(u64::MAX, 0)` returns `u64::MAX`), so debug builds check it with
/// `debug_assert!` (verifier probe p10, round 3). Release builds do not check.
#[inline(always)]
pub const fn sub(a: u64, b: u64) -> u64 {
    debug_assert!(a < P && b < P, "field::sub: non-canonical input (>= p)");
    let (d, borrow) = a.overflowing_sub(b);
    // On borrow the u64 result is d = a - b + 2^64 >= 2^32; subtract 2^64 - p = EPSILON.
    d.wrapping_sub(EPSILON & mask(borrow))
}

/// Reduces any u128 value modulo p to a canonical value.
#[inline(always)]
pub const fn reduce128(x: u128) -> u64 {
    let lo = x as u64;
    let hi = (x >> 64) as u64;
    let hi_hi = hi >> 32;
    let hi_lo = hi & EPSILON;
    // x = lo + 2^64 hi_lo + 2^96 hi_hi = lo - hi_hi + EPSILON * hi_lo (mod p)
    let (t0, borrow) = lo.overflowing_sub(hi_hi);
    // On borrow t0 = lo - hi_hi + 2^64 >= 2^64 - 2^32 + 1, so subtracting EPSILON cannot wrap.
    let t0 = t0.wrapping_sub(EPSILON & mask(borrow));
    let t1 = hi_lo.wrapping_mul(EPSILON); // <= (2^32 - 1)^2 < 2^64: exact
    let (r, carry) = t0.overflowing_add(t1);
    // On carry, r < t1 <= 2^64 - 2^33 + 1, so adding EPSILON cannot wrap.
    canonical(r.wrapping_add(EPSILON & mask(carry)))
}

/// a * b mod p, canonical. Total: correct for any u64 inputs, since `reduce128` handles the whole
/// u128 range (tested on non-canonical inputs in `tests/field.rs`).
#[inline(always)]
pub const fn mul(a: u64, b: u64) -> u64 {
    reduce128(a as u128 * b as u128)
}

/// x^7 mod p (the Poseidon2 S-box; gcd(7, p - 1) = 1): 4 multiplications. Total, like [`mul`].
#[inline(always)]
pub const fn pow7(x: u64) -> u64 {
    let x2 = mul(x, x);
    let x3 = mul(x2, x);
    let x6 = mul(x3, x3);
    mul(x6, x)
}
