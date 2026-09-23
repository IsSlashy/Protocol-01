//! Poseidon2 permutation over Goldilocks, width 12 (Grassi, Khovratovich, Schofnegger,
//! AFRICACRYPT 2023, eprint 2023/323), S-box x^7, 8 full rounds (4 + 4) and 22 partial rounds,
//! Horizen Labs constants (see `constants.rs` and `tests/provenance.rs`).
//!
//! Order: M_E; 4 x (add constants, S-box on all lanes, M_E); 22 x (add constant and S-box on
//! lane 0, M_I); 4 x (add constants, S-box on all lanes, M_E).
//!
//! The state is `[u64; 12]` updated in place: no heap. No timing claim: the compiled code has
//! data-dependent branches (see the module doc of `field.rs`).

use crate::constants::{DIAG_M_1, EXT_FINAL, EXT_INIT, INTERNAL};
use crate::field::{add, canonical, pow7, reduce128};

pub const WIDTH: usize = 12;
pub const RATE: usize = 8;
pub const CAPACITY: usize = 4;
pub const ROUNDS_F: usize = 8;
pub const ROUNDS_P: usize = 22;

/// The constants of one Poseidon2 t = 12 instance. `RP` is the number of partial rounds, so an
/// instance with a different R_P (e.g. 23, regenerated from the Grain LFSR) needs no code change.
#[derive(Clone, Copy, Debug)]
pub struct Params<const RP: usize> {
    pub ext_init: [[u64; WIDTH]; 4],
    pub internal: [u64; RP],
    pub ext_final: [[u64; WIDTH]; 4],
    /// Diagonal of M_I - J (mu_i - 1).
    pub diag_m_1: [u64; WIDTH],
}

/// The founder-decided instance (D2): Horizen Labs POSEIDON2_GOLDILOCKS_12_PARAMS.
pub const HL_GOLDILOCKS_12: Params<ROUNDS_P> =
    Params { ext_init: EXT_INIT, internal: INTERNAL, ext_final: EXT_FINAL, diag_m_1: DIAG_M_1 };

/// M_E = circ(2 M4, M4, M4) with M4 = [[5,7,1,3],[4,6,1,1],[1,3,5,7],[1,1,4,6]] (the M4 of the
/// paper's Appendix B and of the Horizen Labs code). Input must be canonical.
///
/// Computed as y = M4 x per 4-lane block, then y_i += sum over blocks of y at lane i mod 4,
/// with lazy u128 accumulation (each output < 3 * 16 * p + 16 p < 2^70) and one reduction.
#[inline(always)]
pub fn external_linear_layer(s: &mut [u64; WIDTH]) {
    let mut y = [0u128; WIDTH];
    for b in 0..3 {
        let x0 = s[4 * b] as u128;
        let x1 = s[4 * b + 1] as u128;
        let x2 = s[4 * b + 2] as u128;
        let x3 = s[4 * b + 3] as u128;
        y[4 * b] = 5 * x0 + 7 * x1 + x2 + 3 * x3;
        y[4 * b + 1] = 4 * x0 + 6 * x1 + x2 + x3;
        y[4 * b + 2] = x0 + 3 * x1 + 5 * x2 + 7 * x3;
        y[4 * b + 3] = x0 + x1 + 4 * x2 + 6 * x3;
    }
    let mut col = [0u128; 4];
    for (l, c) in col.iter_mut().enumerate() {
        *c = y[l] + y[4 + l] + y[8 + l];
    }
    for i in 0..WIDTH {
        s[i] = reduce128(y[i] + col[i % 4]);
    }
}

/// M_I = J + diag(diag_m_1): y_i = x_i * diag_m_1[i] + sum_j x_j. Input must be canonical.
#[inline(always)]
pub fn internal_linear_layer(s: &mut [u64; WIDTH], diag_m_1: &[u64; WIDTH]) {
    let mut sum = 0u128;
    for &x in s.iter() {
        sum += x as u128;
    }
    // x * d <= (p - 1)^2 and sum < 12 p, so the u128 addition cannot overflow.
    for i in 0..WIDTH {
        s[i] = reduce128(s[i] as u128 * diag_m_1[i] as u128 + sum);
    }
}

#[inline(always)]
fn full_round(s: &mut [u64; WIDTH], rc: &[u64; WIDTH]) {
    for i in 0..WIDTH {
        s[i] = pow7(add(s[i], rc[i]));
    }
    external_linear_layer(s);
}

/// Poseidon2 with explicit constants. Inputs are reduced to canonical form before round 1.
///
/// **Exception to SPEC.md's "canonical inputs only" rule (documented, round 3):** the raw
/// permutation is defined on residues, so a lane `x >= p` acts as `x mod p` and
/// `permute([p, 0, ..]) == permute([0, 0, ..])` (verifier probe p10). It is a primitive, not a
/// hashing entry point: the hashing entry points (`Digest` decoders, the sponge, `iv`, the
/// fixed-mode constructions) refuse or cannot receive a non-canonical value, so they never
/// pass one here. Code that feeds untrusted `u64` values to `permute` directly must check them.
pub fn permute_with<const RP: usize>(params: &Params<RP>, s: &mut [u64; WIDTH]) {
    for x in s.iter_mut() {
        *x = canonical(*x);
    }
    external_linear_layer(s);
    for rc in params.ext_init.iter() {
        full_round(s, rc);
    }
    for &c in params.internal.iter() {
        s[0] = pow7(add(s[0], c));
        internal_linear_layer(s, &params.diag_m_1);
    }
    for rc in params.ext_final.iter() {
        full_round(s, rc);
    }
}

/// The p01 v2 permutation: Poseidon2 Goldilocks t = 12, R_F = 8, R_P = 22, HL constants.
/// Defined on residues (see [`permute_with`]): it reduces a lane `>= p`, it does not refuse it.
#[inline]
pub fn permute(s: &mut [u64; WIDTH]) {
    permute_with(&HL_GOLDILOCKS_12, s)
}
