//! Per-door batches of K distinct signers (founder decision 2026-12-07, design note
//! E1-LOTS-CONCEPTION-2026-12-07.md). NOT WIRED: `mod.rs` does not declare this module and no instruction calls it.
//! This file holds only the pure state logic of the pending-batch account, over its raw bytes, so that every rule is
//! pinned by host tests before any lamport path depends on it. The instruction handlers (deposit into a batch,
//! release by the K-th deposit, cancel, the checkpoint guard) come next and stay thin around these functions.
//!
//! The rule the account enforces: a deposit of a batched door does not enter the commitment tree alone. It waits in
//! the account until K deposits of that door by K different signers are there, then the K leaves enter the queue in
//! one instruction, at K consecutive positions of one tree. A checkpoint is refused while its root count falls
//! strictly inside such a run, so the K become spendable at the same checkpoint and never one after the other.
//!
//! Layout (B_SIZE = 10,112 bytes, a PDA of the era, small enough to be created by CPI):
//!   0   magic            8   era
//!   16  K (2..=K_MAX)    24  cancel delay, seconds
//!   32  n_dep: batched deposits accepted so far in the era (the rho of the next one)
//!   40  door mask: bit i set = door index i of the parameter block takes batched deposits
//!   48  ring count       56  reserved (zero)
//!   64  ring: RING_CAP entries of (start, end) global leaf positions, end exclusive, ascending
//!   2,112  ten door blocks of 800 bytes: count (8), then K_MAX - 1 slots of 88 bytes
//!          slot: signer 32, leaf 32, value 8, deposit fee 8, unix time of the deposit 8

use super::{rd, rd32, wr, wr32, TREE_POSITIONS};

pub const M_BAT: &[u8; 8] = b"P1V2BAT\0";
pub const S_BAT: &[u8] = b"p01v2-batch";

pub const K_MAX: usize = 10;
pub const N_DOORS: usize = 10;
pub const RING_CAP: usize = 128;

pub const B_K: usize = 16;
pub const B_CANCEL: usize = 24;
pub const B_NDEP: usize = 32;
pub const B_MASK: usize = 40;
pub const B_RING_N: usize = 48;
pub const B_RING: usize = 64;
pub const RING_ENTRY: usize = 16;
pub const B_DOORS: usize = B_RING + RING_ENTRY * RING_CAP; // 2,112
pub const SLOT: usize = 88;
pub const DOOR_BLOCK: usize = 8 + SLOT * (K_MAX - 1); // 800
pub const B_SIZE: usize = B_DOORS + DOOR_BLOCK * N_DOORS; // 10,112

pub const SL_SIGNER: usize = 0;
pub const SL_LEAF: usize = 32;
pub const SL_VALUE: usize = 64;
pub const SL_FEE: usize = 72;
pub const SL_TIME: usize = 80;

/// The cancel delay the authority may set: one hour to seven days.
pub const CANCEL_MIN: u64 = 3_600;
pub const CANCEL_MAX: u64 = 604_800;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BatchErr {
    /// K, the cancel delay or the door mask out of range
    Config,
    /// door index out of range or its mask bit is clear
    DoorClosed,
    /// this signer already waits in this door's batch
    SameSigner,
    /// the door's batch is not at K - 1 (take) or is already at K - 1 (add)
    Count,
    /// no waiting deposit of this signer in this door
    NotFound,
    /// the cancel delay has not passed
    TooEarly,
    /// the ring holds RING_CAP runs not yet passed by the root: the release waits for a flush
    RingFull,
    /// a sum or a position overflowed
    Overflow,
}

type R<T> = core::result::Result<T, BatchErr>;

fn door_off(door_i: usize) -> usize {
    B_DOORS + DOOR_BLOCK * door_i
}
fn slot_off(door_i: usize, j: usize) -> usize {
    door_off(door_i) + 8 + SLOT * j
}
fn k_of(d: &[u8]) -> usize {
    rd(d, B_K) as usize
}

/// Write the settings of a fresh, zeroed account (the caller writes magic and era).
pub fn init(d: &mut [u8], k: u64, cancel_secs: u64, door_mask: u64) -> R<()> {
    if d.len() != B_SIZE || !(2..=K_MAX as u64).contains(&k) || !(CANCEL_MIN..=CANCEL_MAX).contains(&cancel_secs) || door_mask >> N_DOORS != 0 {
        return Err(BatchErr::Config);
    }
    wr(d, B_K, k);
    wr(d, B_CANCEL, cancel_secs);
    wr(d, B_MASK, door_mask);
    Ok(())
}

/// Open or close doors. A door that still holds waiting deposits stays cancellable when closed; it only stops
/// taking new ones.
pub fn set_mask(d: &mut [u8], door_mask: u64) -> R<()> {
    if door_mask >> N_DOORS != 0 {
        return Err(BatchErr::Config);
    }
    wr(d, B_MASK, door_mask);
    Ok(())
}

pub fn door_open(d: &[u8], door_i: usize) -> bool {
    door_i < N_DOORS && (rd(d, B_MASK) >> door_i) & 1 == 1
}

/// The number of deposits waiting in a door (0 ..= K - 1).
pub fn waiting(d: &[u8], door_i: usize) -> usize {
    rd(d, door_off(door_i)) as usize
}

/// The rho the next batched deposit's leaf absorbs: (n_dep, 1, 0, 0). The second felt at 1 keeps it apart from a
/// direct deposit's rho, (queue sequence, 0, 0, 0).
pub fn next_rho(d: &[u8]) -> [u64; 4] {
    [rd(d, B_NDEP), 1, 0, 0]
}

fn has_signer(d: &[u8], door_i: usize, signer: &[u8; 32]) -> Option<usize> {
    (0..waiting(d, door_i)).find(|&j| &rd32(d, slot_off(door_i, j) + SL_SIGNER) == signer)
}

/// What one accepted deposit did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Added {
    /// stored in the door's batch at this place (0-based); it waits
    Waiting(usize),
    /// it is the K-th: nothing was stored, the caller must release the batch now with `take`
    Completes,
}

/// Accept a deposit of an open door by a signer not already waiting there. `leaf` must have been computed with
/// `next_rho` read before this call. Counts the deposit (n_dep) in both outcomes.
pub fn add(d: &mut [u8], door_i: usize, signer: &[u8; 32], leaf: &[u8; 32], value: u64, fee: u64, now: u64) -> R<Added> {
    if !door_open(d, door_i) {
        return Err(BatchErr::DoorClosed);
    }
    if has_signer(d, door_i, signer).is_some() {
        return Err(BatchErr::SameSigner);
    }
    let k = k_of(d);
    let n = waiting(d, door_i);
    if n + 1 > k {
        return Err(BatchErr::Count);
    }
    let n_dep = rd(d, B_NDEP).checked_add(1).ok_or(BatchErr::Overflow)?;
    wr(d, B_NDEP, n_dep);
    if n + 1 == k {
        return Ok(Added::Completes);
    }
    let o = slot_off(door_i, n);
    wr32(d, o + SL_SIGNER, signer);
    wr32(d, o + SL_LEAF, leaf);
    wr(d, o + SL_VALUE, value);
    wr(d, o + SL_FEE, fee);
    wr(d, o + SL_TIME, now);
    wr(d, door_off(door_i), n as u64 + 1);
    Ok(Added::Waiting(n))
}

/// A released batch: its K leaves in tree order, and the lamports the K deposits brought.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Batch {
    pub leaves: [[u8; 32]; K_MAX],
    pub n: usize,
    pub value_sum: u64,
    pub fee_sum: u64,
}

/// Take the K - 1 waiting deposits of a door together with the K-th (not stored), clear the door, and return the K
/// leaves in an order drawn from `seed` (Fisher-Yates over two seed bytes per step), so that a leaf's position in
/// the tree does not repeat the order of arrival. The arrival order stays public through the deposit logs: this only
/// keeps the tree from restating it.
pub fn take(d: &mut [u8], door_i: usize, kth_leaf: &[u8; 32], kth_value: u64, kth_fee: u64, seed: &[u8; 32]) -> R<Batch> {
    if door_i >= N_DOORS {
        return Err(BatchErr::DoorClosed);
    }
    let k = k_of(d);
    if waiting(d, door_i) + 1 != k {
        return Err(BatchErr::Count);
    }
    let mut b = Batch { leaves: [[0u8; 32]; K_MAX], n: k, value_sum: kth_value, fee_sum: kth_fee };
    for j in 0..k - 1 {
        let o = slot_off(door_i, j);
        b.leaves[j] = rd32(d, o + SL_LEAF);
        b.value_sum = b.value_sum.checked_add(rd(d, o + SL_VALUE)).ok_or(BatchErr::Overflow)?;
        b.fee_sum = b.fee_sum.checked_add(rd(d, o + SL_FEE)).ok_or(BatchErr::Overflow)?;
    }
    b.leaves[k - 1] = *kth_leaf;
    let mut i = k - 1;
    while i > 0 {
        let r = u16::from_le_bytes([seed[2 * (i - 1)], seed[2 * (i - 1) + 1]]) as usize % (i + 1);
        b.leaves.swap(i, r);
        i -= 1;
    }
    let o = door_off(door_i);
    d[o..o + DOOR_BLOCK].fill(0);
    Ok(b)
}

/// Cancel the signer's waiting deposit of a door once the delay has passed; returns (value, fee) to give back. The
/// last waiting deposit takes the freed place, so the slots stay packed.
pub fn cancel(d: &mut [u8], door_i: usize, signer: &[u8; 32], now: u64) -> R<(u64, u64)> {
    if door_i >= N_DOORS {
        return Err(BatchErr::DoorClosed);
    }
    let j = has_signer(d, door_i, signer).ok_or(BatchErr::NotFound)?;
    let o = slot_off(door_i, j);
    let due = rd(d, o + SL_TIME).checked_add(rd(d, B_CANCEL)).ok_or(BatchErr::Overflow)?;
    if now < due {
        return Err(BatchErr::TooEarly);
    }
    let out = (rd(d, o + SL_VALUE), rd(d, o + SL_FEE));
    let n = waiting(d, door_i);
    let last = slot_off(door_i, n - 1);
    if last != o {
        d.copy_within(last..last + SLOT, o);
    }
    d[last..last + SLOT].fill(0);
    wr(d, door_off(door_i), n as u64 - 1);
    Ok(out)
}

// ---------------------------------------------------------------- the ring of released runs

/// The global position of leaf `idx` of tree `g`.
pub fn position(g: u64, idx: u64) -> R<u64> {
    g.checked_mul(TREE_POSITIONS).and_then(|p| p.checked_add(idx)).ok_or(BatchErr::Overflow)
}

fn ring_n(d: &[u8]) -> usize {
    rd(d, B_RING_N) as usize
}
fn ring_at(d: &[u8], i: usize) -> (u64, u64) {
    (rd(d, B_RING + RING_ENTRY * i), rd(d, B_RING + RING_ENTRY * i + 8))
}

/// Drop the runs the root has fully passed. `floor` is a global position: every run with end <= floor goes.
/// At a release, floor = position(g, root count of the target tree g) and `same_tree_only` is true: runs of an older
/// tree are kept, because that tree may still be draining. At a checkpoint (refused while an older tree drains),
/// floor = position(current g, its root count) and every older run goes too.
pub fn ring_prune(d: &mut [u8], floor: u64, same_tree_only: bool) {
    let n = ring_n(d);
    let tree_start = floor - floor % TREE_POSITIONS;
    let mut kept = 0usize;
    for i in 0..n {
        let (s, e) = ring_at(d, i);
        let passed = e <= floor && (!same_tree_only || s >= tree_start);
        if !passed {
            if kept != i {
                wr(d, B_RING + RING_ENTRY * kept, s);
                wr(d, B_RING + RING_ENTRY * kept + 8, e);
            }
            kept += 1;
        }
    }
    for i in kept..n {
        wr(d, B_RING + RING_ENTRY * i, 0);
        wr(d, B_RING + RING_ENTRY * i + 8, 0);
    }
    wr(d, B_RING_N, kept as u64);
}

/// Record a released run [start, start + k) of one tree. The caller has pruned first.
pub fn ring_push(d: &mut [u8], start: u64, k: u64) -> R<()> {
    let end = start.checked_add(k).ok_or(BatchErr::Overflow)?;
    // a run never straddles two trees
    if k == 0 || start / TREE_POSITIONS != (end - 1) / TREE_POSITIONS {
        return Err(BatchErr::Overflow);
    }
    let n = ring_n(d);
    if n >= RING_CAP {
        return Err(BatchErr::RingFull);
    }
    wr(d, B_RING + RING_ENTRY * n, start);
    wr(d, B_RING + RING_ENTRY * n + 8, end);
    wr(d, B_RING_N, n as u64 + 1);
    Ok(())
}

/// Whether a checkpoint whose root holds every leaf below global position `pos` would cut a released run: true when
/// some run has start < pos < end.
pub fn checkpoint_cuts(d: &[u8], pos: u64) -> bool {
    (0..ring_n(d)).any(|i| {
        let (s, e) = ring_at(d, i);
        s < pos && pos < e
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn acct(k: u64, mask: u64) -> Vec<u8> {
        let mut d = vec![0u8; B_SIZE];
        init(&mut d, k, 86_400, mask).unwrap();
        d
    }
    fn who(i: u8) -> [u8; 32] {
        [i; 32]
    }
    fn leaf(i: u8) -> [u8; 32] {
        let mut l = [0xA0u8; 32];
        l[0] = i;
        l
    }
    /// fill door `di` with K - 1 deposits by signers 1.. , values 1_000 + i, fees 10 + i, times 100 + i
    fn fill(d: &mut [u8], di: usize, k: usize) {
        for i in 1..k as u8 {
            assert_eq!(add(d, di, &who(i), &leaf(i), 1_000 + i as u64, 10 + i as u64, 100 + i as u64), Ok(Added::Waiting(i as usize - 1)));
        }
    }

    #[test]
    fn layout_fits_a_cpi_created_account() {
        assert_eq!(B_DOORS, 2_112);
        assert_eq!(DOOR_BLOCK, 800);
        assert_eq!(B_SIZE, 10_112);
        assert!(B_SIZE <= 10_240);
    }

    #[test]
    fn init_bounds() {
        let mut d = vec![0u8; B_SIZE];
        assert_eq!(init(&mut d, 1, 86_400, 1), Err(BatchErr::Config));
        assert_eq!(init(&mut d, 11, 86_400, 1), Err(BatchErr::Config));
        assert_eq!(init(&mut d, 10, 3_599, 1), Err(BatchErr::Config));
        assert_eq!(init(&mut d, 10, 604_801, 1), Err(BatchErr::Config));
        assert_eq!(init(&mut d, 10, 86_400, 1 << 10), Err(BatchErr::Config));
        assert_eq!(init(&mut vec![0u8; B_SIZE - 1], 10, 86_400, 1), Err(BatchErr::Config));
        assert_eq!(init(&mut d, 10, 86_400, 0b10_0101_0001), Ok(()));
        assert_eq!(init(&mut d, 2, 3_600, 0), Ok(()));
    }

    #[test]
    fn a_closed_door_takes_nothing_and_an_open_one_does() {
        let mut d = acct(10, 0b0000_0000_0001);
        assert_eq!(add(&mut d, 1, &who(1), &leaf(1), 5, 1, 0), Err(BatchErr::DoorClosed));
        assert_eq!(add(&mut d, 10, &who(1), &leaf(1), 5, 1, 0), Err(BatchErr::DoorClosed));
        assert_eq!(rd(&d, B_NDEP), 0);
        assert_eq!(add(&mut d, 0, &who(1), &leaf(1), 5, 1, 0), Ok(Added::Waiting(0)));
        assert_eq!(rd(&d, B_NDEP), 1);
        set_mask(&mut d, 0).unwrap();
        assert_eq!(add(&mut d, 0, &who(2), &leaf(2), 5, 1, 0), Err(BatchErr::DoorClosed));
        assert_eq!(set_mask(&mut d, 1 << 10), Err(BatchErr::Config));
    }

    #[test]
    fn the_same_signer_never_counts_twice_in_one_door_but_may_wait_in_two_doors() {
        let mut d = acct(10, 0b11);
        add(&mut d, 0, &who(1), &leaf(1), 5, 1, 0).unwrap();
        assert_eq!(add(&mut d, 0, &who(1), &leaf(9), 5, 1, 0), Err(BatchErr::SameSigner));
        assert_eq!(waiting(&d, 0), 1);
        assert_eq!(rd(&d, B_NDEP), 1);
        assert_eq!(add(&mut d, 1, &who(1), &leaf(2), 5, 1, 0), Ok(Added::Waiting(0)));
    }

    #[test]
    fn the_kth_deposit_completes_and_a_repeated_signer_cannot_be_the_kth() {
        let mut d = acct(10, 1);
        fill(&mut d, 0, 10);
        assert_eq!(waiting(&d, 0), 9);
        assert_eq!(add(&mut d, 0, &who(3), &leaf(77), 5, 1, 0), Err(BatchErr::SameSigner));
        assert_eq!(next_rho(&d), [9, 1, 0, 0]);
        assert_eq!(add(&mut d, 0, &who(10), &leaf(10), 5, 1, 0), Ok(Added::Completes));
        // nothing was stored for the K-th, and it was counted
        assert_eq!(waiting(&d, 0), 9);
        assert_eq!(rd(&d, B_NDEP), 10);
    }

    #[test]
    fn take_returns_the_k_leaves_once_each_with_their_sums_and_empties_the_door() {
        for seed_byte in [0u8, 1, 7, 0x5A, 0xFF] {
            let mut d = acct(10, 0b11);
            fill(&mut d, 0, 10);
            add(&mut d, 1, &who(50), &leaf(50), 9, 9, 9).unwrap();
            assert_eq!(add(&mut d, 0, &who(10), &leaf(10), 1_010, 20, 110), Ok(Added::Completes));
            let mut seed = [seed_byte; 32];
            seed[3] = seed_byte.wrapping_mul(31).wrapping_add(5);
            seed[8] = 0x11;
            let b = take(&mut d, 0, &leaf(10), 1_010, 20, &seed).unwrap();
            assert_eq!(b.n, 10);
            let mut got: Vec<u8> = b.leaves[..10].iter().map(|l| l[0]).collect();
            got.sort();
            assert_eq!(got, (1..=10).collect::<Vec<u8>>());
            assert_eq!(b.value_sum, (1..=10u64).map(|i| 1_000 + i).sum::<u64>());
            assert_eq!(b.fee_sum, (1..=10u64).map(|i| 10 + i).sum::<u64>());
            assert_eq!(waiting(&d, 0), 0);
            assert!(d[door_off(0)..door_off(0) + DOOR_BLOCK].iter().all(|x| *x == 0));
            // the other door is untouched
            assert_eq!(waiting(&d, 1), 1);
            assert_eq!(rd32(&d, slot_off(1, 0) + SL_SIGNER), who(50));
        }
    }

    #[test]
    fn the_order_in_the_tree_depends_on_the_seed() {
        let order = |seed: [u8; 32]| {
            let mut d = acct(10, 1);
            fill(&mut d, 0, 10);
            add(&mut d, 0, &who(10), &leaf(10), 1, 1, 1).unwrap();
            take(&mut d, 0, &leaf(10), 1, 1, &seed).unwrap().leaves.map(|l| l[0])
        };
        let mut s2 = [0u8; 32];
        for (i, b) in s2.iter_mut().enumerate() {
            *b = (i as u8).wrapping_mul(37).wrapping_add(11);
        }
        assert_ne!(order([0u8; 32]), order(s2));
        // a zero seed swaps every place with place 0 in turn: not the arrival order
        assert_ne!(order([0u8; 32])[..10], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }

    #[test]
    fn take_needs_exactly_k_minus_one_waiting() {
        let mut d = acct(10, 1);
        fill(&mut d, 0, 9);
        assert_eq!(take(&mut d, 0, &leaf(10), 1, 1, &[0u8; 32]), Err(BatchErr::Count));
        assert_eq!(waiting(&d, 0), 8);
        assert_eq!(take(&mut d, 10, &leaf(10), 1, 1, &[0u8; 32]), Err(BatchErr::DoorClosed));
    }

    #[test]
    fn a_batch_of_two_works_at_the_smallest_k() {
        let mut d = acct(2, 1);
        assert_eq!(add(&mut d, 0, &who(1), &leaf(1), 7, 1, 0), Ok(Added::Waiting(0)));
        assert_eq!(add(&mut d, 0, &who(2), &leaf(2), 7, 1, 0), Ok(Added::Completes));
        let b = take(&mut d, 0, &leaf(2), 7, 1, &[1u8; 32]).unwrap();
        assert_eq!((b.n, b.value_sum, b.fee_sum), (2, 14, 2));
    }

    #[test]
    fn sums_that_overflow_are_refused() {
        let mut d = acct(2, 1);
        add(&mut d, 0, &who(1), &leaf(1), u64::MAX, 1, 0).unwrap();
        add(&mut d, 0, &who(2), &leaf(2), 1, 1, 0).unwrap();
        assert_eq!(take(&mut d, 0, &leaf(2), 1, 1, &[0u8; 32]), Err(BatchErr::Overflow));
    }

    #[test]
    fn cancel_waits_for_the_delay_and_only_gives_back_to_its_signer() {
        let mut d = acct(10, 1);
        fill(&mut d, 0, 5); // signers 1..4 at times 101..104
        assert_eq!(cancel(&mut d, 0, &who(2), 102 + 86_400 - 1), Err(BatchErr::TooEarly));
        assert_eq!(cancel(&mut d, 0, &who(9), u64::MAX), Err(BatchErr::NotFound));
        assert_eq!(cancel(&mut d, 1, &who(2), u64::MAX), Err(BatchErr::NotFound));
        assert_eq!(cancel(&mut d, 10, &who(2), u64::MAX), Err(BatchErr::DoorClosed));
        assert_eq!(waiting(&d, 0), 4);
        assert_eq!(cancel(&mut d, 0, &who(2), 102 + 86_400), Ok((1_002, 12)));
        assert_eq!(waiting(&d, 0), 3);
        // the last one (signer 4) took the freed place, the freed last slot is zero
        assert_eq!(rd32(&d, slot_off(0, 1) + SL_SIGNER), who(4));
        assert_eq!(rd(&d, slot_off(0, 1) + SL_VALUE), 1_004);
        assert!(d[slot_off(0, 3)..slot_off(0, 3) + SLOT].iter().all(|x| *x == 0));
        // gone: a second cancel finds nothing, and the signer may deposit again
        assert_eq!(cancel(&mut d, 0, &who(2), u64::MAX), Err(BatchErr::NotFound));
        assert_eq!(add(&mut d, 0, &who(2), &leaf(22), 5, 1, 0), Ok(Added::Waiting(3)));
    }

    #[test]
    fn cancel_of_the_last_and_of_the_only_slot() {
        let mut d = acct(10, 1);
        fill(&mut d, 0, 4);
        assert_eq!(cancel(&mut d, 0, &who(3), u64::MAX), Ok((1_003, 13)));
        assert_eq!(waiting(&d, 0), 2);
        assert_eq!(rd32(&d, slot_off(0, 0) + SL_SIGNER), who(1));
        assert_eq!(rd32(&d, slot_off(0, 1) + SL_SIGNER), who(2));
        cancel(&mut d, 0, &who(1), u64::MAX).unwrap();
        cancel(&mut d, 0, &who(2), u64::MAX).unwrap();
        assert_eq!(waiting(&d, 0), 0);
        assert!(d[door_off(0)..door_off(0) + DOOR_BLOCK].iter().all(|x| *x == 0));
    }

    #[test]
    fn a_closed_door_still_lets_its_waiting_deposits_out() {
        let mut d = acct(10, 1);
        fill(&mut d, 0, 3);
        set_mask(&mut d, 0).unwrap();
        assert_eq!(cancel(&mut d, 0, &who(1), u64::MAX), Ok((1_001, 11)));
    }

    #[test]
    fn a_checkpoint_is_cut_only_strictly_inside_a_run() {
        let mut d = acct(10, 1);
        ring_push(&mut d, 30, 10).unwrap();
        ring_push(&mut d, 44, 10).unwrap();
        for (pos, cut) in [(0, false), (29, false), (30, false), (31, true), (39, true), (40, false), (43, false), (44, false), (45, true), (53, true), (54, false), (99, false)] {
            assert_eq!(checkpoint_cuts(&d, pos), cut, "pos {pos}");
        }
    }

    #[test]
    fn a_run_never_straddles_two_trees() {
        let mut d = acct(10, 1);
        assert_eq!(ring_push(&mut d, TREE_POSITIONS - 5, 10), Err(BatchErr::Overflow));
        assert_eq!(ring_push(&mut d, TREE_POSITIONS - 10, 10), Ok(()));
        assert_eq!(ring_push(&mut d, TREE_POSITIONS, 10), Ok(()));
        assert_eq!(ring_push(&mut d, 5, 0), Err(BatchErr::Overflow));
        assert_eq!(ring_push(&mut d, u64::MAX - 3, 10), Err(BatchErr::Overflow));
        assert_eq!(position(1, 7), Ok(TREE_POSITIONS + 7));
        assert_eq!(position(u64::MAX, 1), Err(BatchErr::Overflow));
    }

    #[test]
    fn prune_at_a_release_keeps_the_runs_of_an_older_tree() {
        let mut d = acct(10, 1);
        ring_push(&mut d, TREE_POSITIONS - 10, 10).unwrap(); // tree 0, maybe still draining
        ring_push(&mut d, TREE_POSITIONS, 10).unwrap(); // tree 1
        ring_push(&mut d, TREE_POSITIONS + 20, 10).unwrap(); // tree 1
        // release into tree 1 whose root holds 15 leaves: the first run of tree 1 is passed, the older tree's stays
        ring_prune(&mut d, TREE_POSITIONS + 15, true);
        assert_eq!(ring_n(&d), 2);
        assert_eq!(ring_at(&d, 0), (TREE_POSITIONS - 10, TREE_POSITIONS));
        assert_eq!(ring_at(&d, 1), (TREE_POSITIONS + 20, TREE_POSITIONS + 30));
        // a checkpoint on tree 1 (never while tree 0 drains) drops the older tree's run too
        ring_prune(&mut d, TREE_POSITIONS + 15, false);
        assert_eq!(ring_n(&d), 1);
        assert_eq!(ring_at(&d, 0), (TREE_POSITIONS + 20, TREE_POSITIONS + 30));
        // freed entries are zero
        assert_eq!(ring_at(&d, 1), (0, 0));
        assert_eq!(ring_at(&d, 2), (0, 0));
    }

    #[test]
    fn prune_keeps_a_run_the_root_is_inside_and_one_it_has_not_reached() {
        let mut d = acct(10, 1);
        ring_push(&mut d, 0, 10).unwrap();
        ring_push(&mut d, 10, 10).unwrap();
        ring_push(&mut d, 30, 10).unwrap();
        ring_prune(&mut d, 14, true);
        assert_eq!(ring_n(&d), 2);
        assert!(checkpoint_cuts(&d, 14));
        ring_prune(&mut d, 20, true);
        assert_eq!(ring_n(&d), 1);
        assert!(!checkpoint_cuts(&d, 20));
        assert!(!checkpoint_cuts(&d, 30));
        assert!(checkpoint_cuts(&d, 35));
    }

    #[test]
    fn a_full_ring_refuses_the_release_and_frees_after_a_prune() {
        let mut d = acct(10, 1);
        for i in 0..RING_CAP as u64 {
            ring_push(&mut d, 10 * i, 10).unwrap();
        }
        assert_eq!(ring_push(&mut d, 10 * RING_CAP as u64, 10), Err(BatchErr::RingFull));
        ring_prune(&mut d, 10, true);
        assert_eq!(ring_n(&d), RING_CAP - 1);
        assert_eq!(ring_push(&mut d, 10 * RING_CAP as u64, 10), Ok(()));
        assert_eq!(ring_at(&d, RING_CAP - 1), (10 * RING_CAP as u64, 10 * RING_CAP as u64 + 10));
    }

    #[test]
    fn the_ring_holds_every_run_the_queue_can_hold_at_k_ten() {
        // the commitment queue holds at most 1,024 unflushed leaves: at most 102 unflushed runs of 10
        assert!(1_024 / 10 <= RING_CAP);
    }
}
