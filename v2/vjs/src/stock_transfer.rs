//! Experimental 1 SOL stock allocation. This distinct circuit is not accepted by the deployed pool.
//! The checkpoint root must be an authenticated, common stock root predating the shield. Settlement
//! must atomically check the purchase, insert the nullifier and append the new commitment. No history
//! or elapsed time is proven for an arbitrary root provided by a prover.
//!
//! The old and successor commitments contain the same private lot serial and public face, a scoped
//! owner commitment and a version blind. The old owner proves knowledge of its spending secret;
//! the successor owner must differ. A buyer must independently check its own successor commitment.
//! The previous owner can recognize a serial it already knows. This claim is about authorization.
use crate::air::{periodic_into, zt_inv_at};
use crate::constraints::{periodic_at_row, Periodic};
use crate::fe::Fe;
use crate::layout::{DEPTH, SLOT_ROWS, W_C};
use crate::p2;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::shape::Shape;
use p01_compact_v2::statement::PublicStatement;
use p01_compact_v2::{Error, Ext, Felt};
use p01_poseidon2::hash::DOMAIN_TAG;
use p01_transcript_v2::Sha256;

#[cfg(feature = "prover")]
pub mod prover;
pub type Digest = [Felt; 4];
pub const FACE: u64 = 1_000_000_000;
pub const CIRCUIT: u16 = 0x5354;
pub struct StockTransferAir;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StockTransferStatement {
    pub prior_root: Digest,
    pub nullifier: Digest,
    pub successor: Digest,
    pub scope: Digest,
    pub operation: Digest,
}

impl StockTransferStatement {
    pub fn public(&self) -> PublicStatement<ProfileV61> {
        let mut limbs = [0; 40];
        for (off, d) in [
            (ROOT, self.prior_root),
            (NF, self.nullifier),
            (NEW, self.successor),
            (SCOPE, self.scope),
            (OP, self.operation),
        ] {
            limbs[off..off + 4].copy_from_slice(&d.map(|x| x.as_u64()));
        }
        limbs[AMOUNT] = FACE;
        PublicStatement::new(CIRCUIT, limbs)
    }
}

pub fn stock_scope<H: Sha256>(pool: &[u8; 32], era: u64) -> Digest {
    let hash = H::hashv(&[b"Styx/stock-transfer/scope/v1", pool, &era.to_le_bytes()]);
    core::array::from_fn(|i| {
        Felt::from_u64_reduced(u64::from_le_bytes(
            hash[8 * i..8 * i + 8].try_into().unwrap(),
        ))
    })
}

// The caller computes this over its canonical, unambiguous shield operation encoding.
pub fn stock_operation<H: Sha256>(encoding: &[u8]) -> Digest {
    let hash = H::hashv(&[b"Styx/stock-transfer/shield/v1", encoding]);
    core::array::from_fn(|i| {
        Felt::from_u64_reduced(u64::from_le_bytes(
            hash[8 * i..8 * i + 8].try_into().unwrap(),
        ))
    })
}

const ROOT: usize = 0;
const NF: usize = 4;
const NEW: usize = 8;
const SCOPE: usize = 12;
const OP: usize = 16;
const AMOUNT: usize = 20;

// Columns 0..12 are the current permutation state. These 44 registers persist through every
// witness transition; all are masked by the backend in the final 252 rows.
const SK: usize = 12;
const SERIAL: usize = 16;
const OLD_BLIND: usize = 20;
const NEW_OWNER: usize = 24;
const NEW_BLIND: usize = 28;
const OLD_OWNER: usize = 32;
const TERMS: usize = 36;
const SCOPED: usize = 40;
const OLD_BASE: usize = 44;
const OLD_LEAF: usize = 48;
const NEW_BASE: usize = 52;
const DIR: usize = 56; // per path slot
const INV: usize = 57; // 4 cells for a nonzero old/new owner difference at row zero
const PATH: usize = 8;
const USED: usize = PATH + DEPTH;
const D_OWNER: u64 = 0x5354_0101;
const D_TERMS: u64 = 0x5354_0102;
const D_SCOPE: u64 = 0x5354_0103;
const D_BASE: u64 = 0x5354_0104;
const D_STOCK_LEAF: u64 = 0x5354_0105;
const D_NULLIFIER: u64 = 0x5354_0106;
// The user's allocated successor cannot be presented as ordinary inventory stock.
const D_ALLOCATED_LEAF: u64 = 0x5354_0107;
const D_NODE: u64 = 2; // the pool's existing Poseidon2 fixed-mode tree compression

#[derive(Clone, Copy)]
enum Word {
    Zero,
    Register(usize),
    Public(usize),
    Face,
}
use Word::{Face, Public, Register, Zero};

// Each step compresses two digests into the named register or public result. The path slots
// instead check a private left/right direction and the digest from the previous level.
fn operation(slot: usize) -> (u64, Word, Word, Word) {
    match slot {
        0 => (D_OWNER, Register(SK), Zero, Register(OLD_OWNER)),
        1 => (D_TERMS, Register(SERIAL), Face, Register(TERMS)),
        2 => (D_SCOPE, Register(TERMS), Public(SCOPE), Register(SCOPED)),
        3 => (
            D_BASE,
            Register(OLD_OWNER),
            Register(SCOPED),
            Register(OLD_BASE),
        ),
        4 => (
            D_STOCK_LEAF,
            Register(OLD_BASE),
            Register(OLD_BLIND),
            Register(OLD_LEAF),
        ),
        5 => (D_NULLIFIER, Register(SK), Register(OLD_LEAF), Public(NF)),
        6 => (
            D_BASE,
            Register(NEW_OWNER),
            Register(SCOPED),
            Register(NEW_BASE),
        ),
        7 => (
            D_ALLOCATED_LEAF,
            Register(NEW_BASE),
            Register(NEW_BLIND),
            Public(NEW),
        ),
        _ => (D_NODE, Zero, Zero, Public(ROOT)),
    }
}

fn word<F: Fe>(w: Word, i: usize, row: &[F; W_C], pi: &[Felt; 40]) -> F {
    match w {
        Zero => F::zero(),
        Register(k) => row[k + i],
        Public(k) => F::felt(pi[k + i]),
        Face if i == 0 => F::felt(pi[AMOUNT]),
        Face => F::zero(),
    }
}

fn frame<F: Fe>(p: &Periodic<F>, cur: &[F; W_C], next: &[F; W_C], mut emit: impl FnMut(usize, F)) {
    let state = core::array::from_fn(|i| cur[i]);
    let first = p2::m_e(&state);
    let full = p2::full_step(&state, &p.rc);
    let part = p2::partial_step(&state, p.rc[0]);
    for i in 0..12 {
        emit(
            i,
            p.load * (next[i] - first[i])
                + p.full * (next[i] - full[i])
                + p.part * (next[i] - part[i]),
        );
    }
    for i in SK..DIR {
        emit(i, next[i] - cur[i]);
    }
}

fn boundary<F: Fe>(
    slot: usize,
    end: bool,
    cur: &[F; W_C],
    next: &[F; W_C],
    pi: &[Felt; 40],
    mut emit: impl FnMut(usize, F),
) {
    let (domain, l, r, result) = operation(slot);
    if end {
        if slot < PATH || slot + 1 == USED {
            for i in 0..4 {
                emit(i, cur[i] - word(result, i, cur, pi));
            }
        }
        if slot >= PATH && slot + 1 < USED {
            for i in 0..4 {
                emit(
                    i + 4,
                    cur[i] - (next[i] + next[DIR] * (next[4 + i] - next[i])),
                );
            }
        }
        return;
    }
    for (i, v) in [DOMAIN_TAG, domain, 8, 0].into_iter().enumerate() {
        emit(8 + i, cur[8 + i] - F::cst(v));
    }
    if slot < PATH {
        for i in 0..4 {
            emit(i, cur[i] - word(l, i, cur, pi));
            emit(4 + i, cur[4 + i] - word(r, i, cur, pi));
        }
    } else {
        emit(12, cur[DIR] * (cur[DIR] - F::one()));
        if slot == PATH {
            for i in 0..4 {
                emit(
                    i,
                    cur[OLD_LEAF + i] - (cur[i] + cur[DIR] * (cur[4 + i] - cur[i])),
                );
            }
        }
    }
    if slot == 0 {
        emit(13, F::felt(pi[AMOUNT]) - F::cst(FACE));
        let diff = (0..4).fold(F::zero(), |v, i| {
            v + (cur[NEW_OWNER + i] - cur[OLD_OWNER + i]) * cur[INV + i]
        });
        emit(14, diff - F::one());
    }
}

// Disjoint weights for transitions vs boundary checks. A boundary channel can be reused
// at distinct poles because the residue at each pole is independent.
const NB: usize = 15;
const NC: usize = DIR + NB;
const _: () = assert!(INV + 4 == W_C && NC <= ProfileV61::NUM_COMPOSITION_COEFFS);
// A periodic selector has degree at most n-n/32. The highest state transition is
// selector * (trace + periodic round constant)^7. A boundary numerator is at most
// quadratic in a trace column. No boundary next-row read reaches the mask region.
const _: () = {
    use crate::layout::{TRACE_ROWS, WITNESS_ROWS};
    let max_round_degree =
        TRACE_ROWS - TRACE_ROWS / SLOT_ROWS + 7 * (TRACE_ROWS - 1) - (WITNESS_ROWS - 1);
    let max_boundary_degree = 2 * (TRACE_ROWS - 1) - 1;
    assert!(max_round_degree < ProfileV61::COMPOSITION_DEGREE_BOUND);
    assert!(max_boundary_degree < ProfileV61::COMPOSITION_DEGREE_BOUND);
    assert!(USED * SLOT_ROWS < WITNESS_ROWS);
};

#[cfg(feature = "prover")]
fn compose<F: Fe>(
    per: &Periodic<F>,
    transition_inv: F,
    event_inv: &[[F; 2]; USED],
    cur: &[F; W_C],
    next: &[F; W_C],
    pi: &[Felt; 40],
    alpha: &[Ext; 256],
) -> Ext {
    let mut total = Ext::ZERO;
    frame(per, cur, next, |k, v| {
        total += (v * transition_inv).weigh(alpha[k])
    });
    let mut channels = [F::zero(); NB];
    for (slot, inv) in event_inv.iter().enumerate() {
        for (side, &den) in inv.iter().enumerate() {
            boundary(slot, side == 1, cur, next, pi, |k, v| {
                channels[k] = channels[k] + v * den
            });
        }
    }
    total
        + channels
            .into_iter()
            .enumerate()
            .fold(Ext::ZERO, |a, (k, v)| a + v.weigh(alpha[DIR + k]))
}

// The domain and row schedule are fixed by the circuit. Keep their powers out of the verifier.
const EVENT_ROOTS: [[Felt; 2]; USED] = {
    let mut roots = [[Felt::ZERO; 2]; USED];
    let mut i = 0;
    while i < USED {
        roots[i][0] = ProfileV61::OMEGA_TRACE.exp((i * SLOT_ROWS) as u64);
        roots[i][1] = ProfileV61::OMEGA_TRACE.exp(((i + 1) * SLOT_ROWS - 1) as u64);
        i += 1;
    }
    roots
};

#[cfg_attr(target_os = "solana", inline(never))]
fn stock_transitions(
    z: Ext,
    cur: &[Ext; W_C],
    next: &[Ext; W_C],
    alpha: &[Ext; 256],
) -> Result<Ext, Error> {
    let g = ProfileV61::OMEGA_TRACE;
    let mut per = period::<Ext>(0);
    periodic_into(z, g, &mut per)?;
    let mut total = Ext::ZERO;
    frame(&per, cur, next, |k, v| total += v * alpha[k]);
    Ok(total * zt_inv_at(z, g)?)
}

#[cfg_attr(target_os = "solana", inline(never))]
fn stock_boundaries(
    z: Ext,
    cur: &[Ext; W_C],
    next: &[Ext; W_C],
    pi: &[Felt; 40],
    alpha: &[Ext; 256],
) -> Result<Ext, Error> {
    let mut inv: [Ext; 2 * USED] =
        core::array::from_fn(|i| z - Ext::from_base(EVENT_ROOTS[i / 2][i % 2]));
    if !crate::air::batch_inv_in_place(&mut inv, Ext::inv) {
        return Err(Error::Air);
    }
    let mut channels = [Ext::ZERO; NB];
    let mut add = |slot, end, weight| {
        boundary(slot, end, cur, next, pi, |k, v| channels[k] += v * weight);
    };
    for s in 0..PATH {
        add(s, false, inv[2 * s]);
        add(s, true, inv[2 * s + 1]);
    }
    // Every middle path start has the same capacity + Boolean checks. Every non-final path
    // end has the same link constraint, evaluated on the same out-of-domain frame.
    // The first start additionally binds the leaf, the last end binds the public root.
    add(PATH, false, inv[2 * PATH]);
    let mut starts = Ext::ZERO;
    let mut links = Ext::ZERO;
    for s in PATH + 1..USED {
        starts += inv[2 * s];
    }
    for s in PATH..USED - 1 {
        links += inv[2 * s + 1];
    }
    add(PATH + 1, false, starts);
    add(PATH, true, links);
    add(USED - 1, true, inv[2 * USED - 1]);
    Ok(channels
        .iter()
        .enumerate()
        .fold(Ext::ZERO, |a, (k, v)| a + *v * alpha[DIR + k]))
}

impl AirV2 for StockTransferAir {
    type Shape = ProfileV61;
    const CIRCUIT_ID: u16 = CIRCUIT;
    const NUM_PUBLIC_INPUTS: usize = AMOUNT + 1;
    const NUM_CONSTRAINTS: usize = NC;
    fn quotient_at_z(
        z: Ext,
        cur: &[Ext; W_C],
        next: &[Ext; W_C],
        alpha: &[Ext; 256],
        pi: &[Felt; 40],
    ) -> Result<Ext, Error> {
        Ok(stock_transitions(z, cur, next, alpha)? + stock_boundaries(z, cur, next, pi, alpha)?)
    }
}

fn period<F: Fe>(row: usize) -> Periodic<F> {
    let p = periodic_at_row(row);
    Periodic {
        rc: p.rc.map(F::cst),
        load: F::cst(p.load),
        full: F::cst(p.full),
        part: F::cst(p.part),
        link: F::cst(p.link),
        acc: F::cst(p.acc),
        hold: F::cst(p.hold),
        dig: F::cst(p.dig),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "prover")]
    #[test]
    fn optimized_verifier_agrees_with_original_quotient_on_unconstrained_frames() {
        let g = ProfileV61::OMEGA_TRACE;
        for seed in [0x91, 0xe315, 0xbee97] {
            let mut stream = seed as u64;
            let mut sample = || {
                let limbs = core::array::from_fn(|_| {
                    stream = stream.wrapping_mul(6364136223846793005).wrapping_add(1);
                    Felt::from_u64_reduced(stream).as_u64()
                });
                Ext::from_canonical_u64s(limbs).unwrap()
            };
            let z = sample();
            let cur = core::array::from_fn(|_| sample());
            let next = core::array::from_fn(|_| sample());
            let alpha = core::array::from_fn(|_| sample());
            let pi = core::array::from_fn(|_| sample().coeffs()[0]);
            let mut per = period::<Ext>(0);
            periodic_into(z, g, &mut per).unwrap();
            let inv = core::array::from_fn(|s| {
                [s * SLOT_ROWS, (s + 1) * SLOT_ROWS - 1]
                    .map(|r| (z - Ext::from_base(g.exp(r as u64))).inv().unwrap())
            });
            let reference = compose(
                &per,
                zt_inv_at(z, g).unwrap(),
                &inv,
                &cur,
                &next,
                &pi,
                &alpha,
            );
            assert_eq!(
                StockTransferAir::quotient_at_z(z, &cur, &next, &alpha, &pi).unwrap(),
                reference
            );
        }
    }

    #[test]
    fn boundary_enforces_distinct_owner_exact_face_and_binary_directions() {
        let mut row = [Felt::ZERO; W_C];
        let next = row;
        let mut pi = [Felt::ZERO; 40];
        pi[AMOUNT] = Felt::from_u64_reduced(FACE);
        row[INV] = Felt::ONE;
        let checks = |slot, row: &[Felt; W_C], pi: &[Felt; 40]| {
            let mut checks = [Felt::ZERO; NB];
            boundary(slot, false, row, &next, pi, |k, value| checks[k] = value);
            checks
        };
        assert_ne!(checks(0, &row, &pi)[14], Felt::ZERO);
        row[NEW_OWNER] = Felt::ONE;
        assert_eq!(checks(0, &row, &pi)[14], Felt::ZERO);
        assert_eq!(checks(0, &row, &pi)[13], Felt::ZERO);
        pi[AMOUNT] -= Felt::ONE;
        assert_ne!(checks(0, &row, &pi)[13], Felt::ZERO);
        for (direction, valid) in [(Felt::ZERO, true), (Felt::ONE, true), (Felt::TWO, false)] {
            row[DIR] = direction;
            assert_eq!(checks(PATH, &row, &pi)[12] == Felt::ZERO, valid);
        }
    }
}
