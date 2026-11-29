//! Host witness construction. The verifier checks the same relations through the AIR quotient.

use super::*;
use crate::layout::{TRACE_ROWS, WITNESS_ROWS};
use alloc::{vec, vec::Vec};
use p01_compact_v2::ntt;
use p01_compact_v2::prover::{AirProver, Trace, TraceLde};

#[derive(Clone)]
pub struct StockTransferWitness {
    pub spending_key: Digest,
    pub lot_serial: Digest,
    pub old_blind: Digest,
    pub new_owner: Digest,
    pub new_blind: Digest,
    pub index: u32,
    pub siblings: [Digest; DEPTH],
}

fn state(domain: u64, left: Digest, right: Digest) -> [Felt; 12] {
    let mut input = [Felt::ZERO; 12];
    input[..4].copy_from_slice(&left);
    input[4..8].copy_from_slice(&right);
    input[8..].copy_from_slice(&[DOMAIN_TAG, domain, 8, 0].map(Felt::from_u64_reduced));
    input
}

fn digest(input: &[Felt; 12]) -> Digest {
    let mut lanes = input.map(|x| x.as_u64());
    p01_poseidon2::permutation::permute(&mut lanes);
    core::array::from_fn(|i| Felt::from_u64_reduced(lanes[i]))
}

fn face_word() -> Digest {
    [
        Felt::from_u64_reduced(FACE),
        Felt::ZERO,
        Felt::ZERO,
        Felt::ZERO,
    ]
}

pub fn owner_key(spending_key: Digest) -> Digest {
    digest(&state(D_OWNER, spending_key, [Felt::ZERO; 4]))
}

/// Commitment format of this circuit only. The blind must be freshly sampled by the wallet.
pub fn stock_commitment(serial: Digest, scope: Digest, owner: Digest, blind: Digest) -> Digest {
    commitment(D_STOCK_LEAF, serial, scope, owner, blind)
}

/// A user's output has a separate type from available inventory, even for an identical opening.
pub fn allocated_commitment(serial: Digest, scope: Digest, owner: Digest, blind: Digest) -> Digest {
    commitment(D_ALLOCATED_LEAF, serial, scope, owner, blind)
}

fn commitment(domain: u64, serial: Digest, scope: Digest, owner: Digest, blind: Digest) -> Digest {
    let terms = digest(&state(D_TERMS, serial, face_word()));
    let scoped = digest(&state(D_SCOPE, terms, scope));
    let base = digest(&state(D_BASE, owner, scoped));
    digest(&state(domain, base, blind))
}

pub fn tree_node(left: Digest, right: Digest) -> Digest {
    digest(&state(D_NODE, left, right))
}

pub fn build(
    w: &StockTransferWitness,
    scope: Digest,
    operation_digest: Digest,
) -> Result<(StockTransferStatement, Trace), Error> {
    if w.index >= (1u32 << DEPTH) {
        return Err(Error::Air);
    }
    let zero = [Felt::ZERO; 4];
    let mut starts = [[Felt::ZERO; 12]; USED];
    let mut slot = |idx, domain, left, right| {
        let input = state(domain, left, right);
        starts[idx] = input;
        digest(&input)
    };
    let owner = slot(0, D_OWNER, w.spending_key, zero);
    let terms = slot(1, D_TERMS, w.lot_serial, face_word());
    let scoped = slot(2, D_SCOPE, terms, scope);
    let old_base = slot(3, D_BASE, owner, scoped);
    let leaf = slot(4, D_STOCK_LEAF, old_base, w.old_blind);
    let nullifier = slot(5, D_NULLIFIER, w.spending_key, leaf);
    let new_base = slot(6, D_BASE, w.new_owner, scoped);
    let successor = slot(7, D_ALLOCATED_LEAF, new_base, w.new_blind);
    let mut root = leaf;
    for (level, sibling) in w.siblings.iter().enumerate() {
        let (left, right) = if (w.index >> level) & 1 == 0 {
            (root, *sibling)
        } else {
            (*sibling, root)
        };
        root = slot(PATH + level, D_NODE, left, right);
    }
    let mut regs = [Felt::ZERO; W_C];
    for (off, value) in [
        (SK, w.spending_key),
        (SERIAL, w.lot_serial),
        (OLD_BLIND, w.old_blind),
        (NEW_OWNER, w.new_owner),
        (NEW_BLIND, w.new_blind),
        (OLD_OWNER, owner),
        (TERMS, terms),
        (SCOPED, scoped),
        (OLD_BASE, old_base),
        (OLD_LEAF, leaf),
        (NEW_BASE, new_base),
    ] {
        regs[off..off + 4].copy_from_slice(&value);
    }
    let i = (0..4)
        .find(|&i| owner[i] != w.new_owner[i])
        .ok_or(Error::Air)?;
    regs[INV + i] = (w.new_owner[i] - owner[i]).inv().ok_or(Error::Air)?;
    let mut columns: Vec<_> = regs.iter().map(|&v| vec![v; WITNESS_ROWS]).collect();
    for s in 0..WITNESS_ROWS.div_ceil(SLOT_ROWS) {
        let start = starts.get(s).copied().unwrap_or([Felt::ZERO; 12]);
        if (PATH..USED).contains(&s) {
            columns[DIR][s * SLOT_ROWS] =
                Felt::from_u64_reduced(u64::from((w.index >> (s - PATH)) & 1));
        }
        for (r, lanes) in p2::slot_rows(&start, &[Felt::ZERO; 8]).iter().enumerate() {
            let row = s * SLOT_ROWS + r;
            if row == WITNESS_ROWS {
                break;
            }
            for (column, &v) in columns.iter_mut().zip(lanes) {
                column[row] = v;
            }
        }
    }
    let statement = StockTransferStatement {
        prior_root: root,
        nullifier,
        successor,
        scope,
        operation: operation_digest,
    };
    Ok((statement, Trace { columns }))
}

impl AirProver for StockTransferAir {
    const WITNESS_ROWS: usize = WITNESS_ROWS;

    fn rows_hold(trace: &Trace, pi: &[Felt; 40]) -> bool {
        if !trace.is_well_formed::<ProfileV61>(WITNESS_ROWS) {
            return false;
        }
        let per: [_; SLOT_ROWS] = core::array::from_fn(period::<Felt>);
        for r in 0..WITNESS_ROWS - 1 {
            let cur = core::array::from_fn(|i| trace.columns[i][r]);
            let next = core::array::from_fn(|i| trace.columns[i][r + 1]);
            let mut ok = true;
            let mut check = |_, v| ok &= v == Felt::ZERO;
            let row = r % SLOT_ROWS;
            frame(&per[row], &cur, &next, &mut check);
            if r / SLOT_ROWS < USED && (row == 0 || row == SLOT_ROWS - 1) {
                boundary(r / SLOT_ROWS, row != 0, &cur, &next, pi, &mut check);
            }
            if !ok {
                return false;
            }
        }
        true
    }

    fn composition_on_lde(
        lde: &TraceLde<'_, ProfileV61>,
        alphas: &[Ext; 256],
        pi: &[Felt; 40],
    ) -> Vec<Ext> {
        let xs = lde.points();
        let n = xs.len();
        let blowup = n / TRACE_ROWS;
        let period_len = SLOT_ROWS * blowup;
        let g = ProfileV61::OMEGA_TRACE;
        let periods: Vec<_> = xs[..period_len]
            .iter()
            .map(|&x| {
                let mut p = period::<Felt>(0);
                periodic_into(x, g, &mut p).expect("LDE coset is disjoint from trace");
                p
            })
            .collect();
        // x_p = offset*w^p and g = w^blowup. For a boundary at g^r, its inverse
        // at x_p is g^-r times the inverse for the unit boundary shifted by r*blowup.
        let unit = ntt::batch_inverse(&xs.iter().map(|&x| x - Felt::ONE).collect::<Vec<_>>())
            .expect("LDE coset is disjoint from trace");
        let boundaries = EVENT_ROOTS.map(|roots| roots.map(|x| x.inv().expect("root of unity")));
        (0..n)
            .map(|p| {
                let inv = core::array::from_fn(|s| {
                    [s * SLOT_ROWS, (s + 1) * SLOT_ROWS - 1].map(|r| {
                        let side = usize::from(r % SLOT_ROWS != 0);
                        boundaries[s][side] * unit[(p + n - r * blowup) % n]
                    })
                });
                let cur = core::array::from_fn(|i| lde.cur(i, p));
                let next = core::array::from_fn(|i| lde.next(i, p));
                compose(
                    &periods[p % period_len],
                    zt_inv_at(xs[p], g).expect("LDE coset is disjoint from trace"),
                    &inv,
                    &cur,
                    &next,
                    pi,
                    alphas,
                )
            })
            .collect()
    }
}
