//! Poseidon2 (p01-poseidon2: width 12, x^7, 8 full and 22 partial rounds,
//! Horizen Labs constants) as the rows of one 32-row slot, for any [`Fe`].
//!
//! Row 0 holds the state before the block and the block; row 1 is
//! M_E(state + block); the transition from row r to r + 1 (r = 1..30) is one
//! round; row 31 is the permutation's output. `tests/p2_rows.rs` checks the
//! 31 transitions against `p01_poseidon2::permutation::permute`.

use crate::fe::Fe;
use crate::layout::SLOT_ROWS;
use p01_poseidon2::constants::{DIAG_M_1, EXT_FINAL, EXT_INIT, INTERNAL};
use p01_poseidon2::hash::DOMAIN_TAG;

pub const WIDTH: usize = 12;
pub const RATE: usize = 8;

/// Capacity IV of a sponge: [DOMAIN_TAG, domain, len, 1] (p01-poseidon2 SPEC).
pub const fn sponge_iv(domain: u64, len: u64) -> [u64; 4] {
    [DOMAIN_TAG, domain, len, 1]
}
/// Capacity IV of a Merkle node: [DOMAIN_TAG, 2, 8, 0] (FIXED mode).
pub const IV_MERKLE: [u64; 4] = [DOMAIN_TAG, 2, 8, 0];

/// Application domains (SPEC-DELTA-V2-VALUE 3, SPEC-DELTA-SUBSCRIPTIONS 2.2).
pub mod dom {
    pub const NK: u64 = 257;
    pub const OWNER: u64 = 258;
    pub const CLAIMOWNER: u64 = 260;
    pub const NOTEX: u64 = 261;
    pub const LEAF: u64 = 262;
    pub const NF: u64 = 263;
    pub const NF_CLAIM: u64 = 264;
    pub const ENVOWNER: u64 = 265;
}
/// Sponge input lengths, in felts.
pub mod len {
    pub const NK: u64 = 4;
    pub const OWNER: u64 = 17;
    pub const T2: u64 = 10;
    pub const NOTEX: u64 = 20;
    pub const LEAF: u64 = 19;
    pub const NF: u64 = 31;
}

/// What the transition from row r to row r + 1 of a slot does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RowKind {
    /// r = 0: absorb the block, then M_E.
    Load,
    /// A full round (constants on every lane, S-box on every lane, M_E).
    Full,
    /// A partial round (constant and S-box on lane 0, M_I).
    Partial,
    /// r = 31: the link to the next slot.
    Link,
}

pub const fn row_kind(r: usize) -> RowKind {
    match r {
        0 => RowKind::Load,
        1..=4 | 27..=30 => RowKind::Full,
        5..=26 => RowKind::Partial,
        _ => RowKind::Link,
    }
}

/// The round constant of lane k on the transition out of row r of a slot (0 on
/// the load and link rows, and on lanes 1..12 of the partial rounds).
pub const fn round_constant(r: usize, k: usize) -> u64 {
    match r {
        1..=4 => EXT_INIT[r - 1][k],
        5..=26 => {
            if k == 0 {
                INTERNAL[r - 5]
            } else {
                0
            }
        }
        27..=30 => EXT_FINAL[r - 27][k],
        _ => 0,
    }
}

/// M_E = circ(2 M4, M4, M4), M4 = [[5,7,1,3],[4,6,1,1],[1,3,5,7],[1,1,4,6]].
#[inline]
pub fn m_e<F: Fe>(x: &[F; WIDTH]) -> [F; WIDTH] {
    let c = F::cst;
    let mut y = [F::zero(); WIDTH];
    for b in 0..3 {
        let (x0, x1, x2, x3) = (x[4 * b], x[4 * b + 1], x[4 * b + 2], x[4 * b + 3]);
        y[4 * b] = c(5) * x0 + c(7) * x1 + x2 + c(3) * x3;
        y[4 * b + 1] = c(4) * x0 + c(6) * x1 + x2 + x3;
        y[4 * b + 2] = x0 + c(3) * x1 + c(5) * x2 + c(7) * x3;
        y[4 * b + 3] = x0 + x1 + c(4) * x2 + c(6) * x3;
    }
    let mut out = [F::zero(); WIDTH];
    for l in 0..4 {
        let col = y[l] + y[4 + l] + y[8 + l];
        for b in 0..3 {
            out[4 * b + l] = y[4 * b + l] + col;
        }
    }
    out
}

/// M_I = J + diag(mu - 1).
#[inline]
pub fn m_i<F: Fe>(x: &[F; WIDTH]) -> [F; WIDTH] {
    let mut sum = F::zero();
    for v in x.iter() {
        sum = sum + *v;
    }
    let mut out = [F::zero(); WIDTH];
    for i in 0..WIDTH {
        out[i] = x[i] * F::cst(DIAG_M_1[i]) + sum;
    }
    out
}

/// The expected next state of a load transition: M_E(state + block).
#[inline]
pub fn load_step<F: Fe>(s: &[F; WIDTH], block: &[F; RATE]) -> [F; WIDTH] {
    let mut t = *s;
    for k in 0..RATE {
        t[k] = t[k] + block[k];
    }
    m_e(&t)
}

/// The expected next state of a full round with constants `rc`.
#[inline]
pub fn full_step<F: Fe>(s: &[F; WIDTH], rc: &[F; WIDTH]) -> [F; WIDTH] {
    let mut t = [F::zero(); WIDTH];
    for k in 0..WIDTH {
        t[k] = crate::fe::pow7(s[k] + rc[k]);
    }
    m_e(&t)
}

/// The expected next state of a partial round with constant `c0` on lane 0.
#[inline]
pub fn partial_step<F: Fe>(s: &[F; WIDTH], c0: F) -> [F; WIDTH] {
    let mut t = *s;
    t[0] = crate::fe::pow7(s[0] + c0);
    m_i(&t)
}

/// The 32 rows of one slot from its load-row state and block (row 0 is `s0`).
pub fn slot_rows<F: Fe>(s0: &[F; WIDTH], block: &[F; RATE]) -> [[F; WIDTH]; SLOT_ROWS] {
    let mut rows = [[F::zero(); WIDTH]; SLOT_ROWS];
    rows[0] = *s0;
    rows[1] = load_step(s0, block);
    for r in 1..SLOT_ROWS - 1 {
        let rc: [F; WIDTH] = core::array::from_fn(|k| F::cst(round_constant(r, k)));
        rows[r + 1] = match row_kind(r) {
            RowKind::Full => full_step(&rows[r], &rc),
            RowKind::Partial => partial_step(&rows[r], rc[0]),
            _ => unreachable!(),
        };
    }
    rows
}
