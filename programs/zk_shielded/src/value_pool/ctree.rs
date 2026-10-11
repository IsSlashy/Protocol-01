//! The commitment-tree crank (SD 7.2 flush, option A of the 6.3 note: on-chain
//! Poseidon2). One flush appends the largest aligned batch (at most 32 leaves)
//! of queued leaves to the tree they were queued for, over a state machine
//! that may span several transactions: phase 1 folds the batch into its
//! subtree root, phase 2 climbs the frontier to the depth-22 root. This is the
//! one place the founder's choice of 6.3 plugs in: option B (a batch-insert
//! proof) would replace `step` and nothing else.

use super::*;
use p01_poseidon2::hash::Digest;
use p01_poseidon2::tree::{compress, ZEROS_V2};

pub const DEPTH: usize = 22;
pub const MAX_K: u64 = 5;

pub fn dg(b: &[u8; 32]) -> Digest {
    Digest::from_bytes(b).expect("stored digests are canonical")
}

/// The batch a flush starts: the largest 2^k with 2^k <= min(32, avail) and
/// leaf_count a multiple of 2^k.
pub fn batch_k(leaf_count: u64, avail: u64) -> u64 {
    let m = avail.min(32);
    let mut k = 0;
    while k < MAX_K && (1u64 << (k + 1)) <= m && leaf_count % (1u64 << (k + 1)) == 0 {
        k += 1;
    }
    k
}

/// Run the crank on tree state `t`; `leaf(j)` is the j-th queued leaf of the
/// batch; `budget(n)` says whether n more compressions fit. Returns
/// Some(batch size) when a batch completes in this call.
pub fn step(
    t: &mut [u8],
    avail: u64,
    leaf: &dyn Fn(u64) -> [u8; 32],
    budget: &mut dyn FnMut(u64) -> bool,
) -> Result<Option<u64>> {
    let mut phase = rd(t, T_PHASE);
    if phase == 0 {
        require!(avail > 0, VpError::NothingToFlush);
        let c = rd(t, T_LEAVES);
        let k = batch_k(c, avail);
        wr(t, T_BSTART, c);
        wr(t, T_BK, k);
        wr(t, T_FOLDED, 0);
        wr(t, T_CLIMB, k);
        phase = 1;
        wr(t, T_PHASE, 1);
    }
    let k = rd(t, T_BK);
    let size = 1u64 << k;
    require!(avail >= size, VpError::NothingToFlush);
    if phase == 1 {
        let mut j = rd(t, T_FOLDED);
        while j < size {
            let need = (j.trailing_ones() as u64).min(k);
            if !budget(need) {
                wr(t, T_FOLDED, j);
                return Ok(None);
            }
            let mut node = dg(&leaf(j));
            let mut lvl = 0u64;
            while lvl < k && (j >> lvl) & 1 == 1 {
                let left = dg(&rd32(t, T_STACK + 32 * lvl as usize));
                node = compress(&left, &node);
                lvl += 1;
            }
            if lvl < k {
                wr32(t, T_STACK + 32 * lvl as usize, &node.to_bytes());
            } else {
                wr32(t, T_NODE, &node.to_bytes());
            }
            j += 1;
        }
        wr(t, T_FOLDED, j);
        // phase 2 from here on: `phase` is not read again (one line, so the line numbers below stay as deployed)
        wr(t, T_PHASE, 2);
    }
    // phase 2: climb from level k to the root
    let start = rd(t, T_BSTART);
    let mut level = rd(t, T_CLIMB);
    let mut node = dg(&rd32(t, T_NODE));
    while (level as usize) < DEPTH {
        if !budget(1) {
            wr(t, T_CLIMB, level);
            wr32(t, T_NODE, &node.to_bytes());
            return Ok(None);
        }
        let idx = start >> level;
        let fo = T_FRONTIER + 32 * level as usize;
        if idx & 1 == 1 {
            node = compress(&dg(&rd32(t, fo)), &node);
        } else {
            wr32(t, fo, &node.to_bytes());
            node = compress(&node, &ZEROS_V2[level as usize]);
        }
        level += 1;
    }
    let lc = start + size;
    wr(t, T_LEAVES, lc);
    wr(t, T_ROOT_COUNT, lc);
    wr32(t, T_ROOT, &node.to_bytes());
    wr(t, T_PHASE, 0);
    wr(t, T_CLIMB, 0);
    wr(t, T_FOLDED, 0);
    Ok(Some(size))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leafv(i: u64) -> [u8; 32] {
        Digest::from_limbs([i + 1, 7, 9, i * 3]).unwrap().to_bytes()
    }

    fn reference_root(n: u64) -> Digest {
        let mut level: Vec<Digest> = (0..n).map(|i| dg(&leafv(i))).collect();
        for l in 0..DEPTH {
            let mut up = Vec::new();
            for p in 0..level.len().div_ceil(2) {
                let r = if 2 * p + 1 < level.len() { level[2 * p + 1] } else { ZEROS_V2[l] };
                up.push(compress(&level[2 * p], &r));
            }
            if up.is_empty() {
                up.push(ZEROS_V2[l + 1]);
            }
            level = up;
        }
        level[0]
    }

    #[test]
    fn batches_match_the_reference_tree_with_any_budget() {
        for &(chunks, cap) in &[(&[1u64, 1, 2, 5, 32, 7, 40][..], 6u64), (&[3, 64, 1][..], 1000)] {
            let mut t = vec![0u8; T_SIZE];
            wr32(&mut t, T_ROOT, &ZEROS_V2[DEPTH].to_bytes());
            let mut queued = 0u64;
            for &c in chunks {
                queued += c;
                loop {
                    let lc = rd(&t, T_LEAVES);
                    let in_batch = if rd(&t, T_PHASE) == 0 { 0 } else { rd(&t, T_BSTART) };
                    let base = if rd(&t, T_PHASE) == 0 { lc } else { in_batch };
                    let avail = queued - lc;
                    if avail == 0 {
                        break;
                    }
                    let mut left = cap;
                    let mut b = |n: u64| {
                        if left >= n.max(1) {
                            left -= n.max(1);
                            true
                        } else {
                            false
                        }
                    };
                    let _ = step(&mut t, avail, &|j| leafv(base + j), &mut b).unwrap();
                }
                assert_eq!(dg(&rd32(&t, T_ROOT)), reference_root(queued), "after {queued}");
            }
        }
    }
}
