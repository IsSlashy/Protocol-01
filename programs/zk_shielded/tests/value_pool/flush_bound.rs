//! [ops-4 2026-11-04] vp_flush's compute, bounded (reports\ops-4.md).
//!
//! One flush transaction runs at most FLUSH_PERMS compressions (ctree::step's budget). What else it pays for:
//! the leaves it reads, the climb's side at each level (a right child reads and checks a frontier node, a left
//! child writes one), the batch's first call, the batch's end (queue head, kappa, the pot floor, the log), the
//! tree's finalisation, and two PDA searches (the config of the era, the tree): 1,500 CU per candidate bump,
//! so a PDA that needs f failed tries costs 1,500 x f more. The operands change one compression by at most a
//! few hundred CU (tests/flush_cu_bound.rs).
//!
//! This test runs every batch size (1 to 32 leaves) at the all-left position, at the position with the most
//! right children, and at seeded random aligned positions, checks the program's state after each transaction
//! against a port of the step machine (so the shapes in the bound are the program's), checks the PDA term to the
//! CU on the same batch in tree 0 and tree 1 (their failed tries derived from the program id under test: 0 and 3 on
//! GbVM5, 0 and 1 on 5oHDaf), measures the finalising call, and holds every transaction under FLUSH_BOUND_F0 +
//! 1,500 x (failed tries).

use super::*;

const PERMS: u64 = vp::ix::FLUSH_PERMS;
const DEPTH: u64 = vp::ctree::DEPTH as u64;
const MAX_K: u64 = vp::ctree::MAX_K;
/// The compute units of one failed bump try in find_program_address (the runtime's create_program_address cost).
const PDA_TRY: u64 = 1_500;
/// The bound of one flush transaction when both PDAs are found at bump 255 (reports\ops-4.md, section 2): the
/// model's worst shape, the last call of an 8-leaf batch climbing 13 levels as right children (1,246,008.6 CU,
/// fitted on 656 transactions 2026-11-04), plus 13 x 150 CU for the operands (one compression measured at most
/// 116.8 CU above its mean over 4,568 operand pairs, tests/flush_cu_bound.rs), rounded up.
pub const FLUSH_BOUND_F0: u64 = 1_248_000;
/// The failed bump tries the config and tree PDAs of one flush may need together while the bound keeps the 10 %
/// margin: (1,248,000 + 1,500 x 16) x 1.1 = 1,399,200 <= 1,399,850.
pub const MAX_FLUSH_PDA_TRIES: u64 = 16;
/// The per-transaction compute limit (measured on devnet 2026-09-23, tests/poseidon2_sbf_cu.rs).
const TX_LIMIT: u64 = 1_399_850;

/// One flush transaction of an aligned batch, as ctree::step runs it from phase 0.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Shape {
    /// compressions in phase 1, leaves folded, levels climbed [lv_from, lv_to)
    p1: u64,
    leaves: u64,
    lv_from: u64,
    lv_to: u64,
    first: bool,
    done: bool,
    /// leaves folded and the climb level after the call (the program's T_FOLDED, T_CLIMB)
    folded_after: u64,
}

/// The transactions of one batch of 2^k leaves (a port of ctree::step with the FLUSH_PERMS budget).
fn plan(k: u64) -> Vec<Shape> {
    let size = 1u64 << k;
    let (mut phase, mut j, mut level) = (0u8, 0u64, k);
    let mut out = vec![];
    loop {
        let mut used = 0u64;
        let mut s = Shape { p1: 0, leaves: 0, lv_from: level, lv_to: level, first: phase == 0, done: false, folded_after: 0 };
        if phase == 0 {
            phase = 1;
        }
        if phase == 1 {
            let mut stopped = false;
            while j < size {
                let need = (j.trailing_ones() as u64).min(k);
                if used + need > PERMS {
                    stopped = true;
                    break;
                }
                used += need;
                s.p1 += need;
                s.leaves += 1;
                j += 1;
            }
            s.folded_after = j;
            if stopped {
                out.push(s);
                continue;
            }
            phase = 2;
        }
        s.lv_from = level;
        while level < DEPTH && used < PERMS {
            used += 1;
            level += 1;
        }
        s.lv_to = level;
        s.folded_after = j;
        s.done = level == DEPTH;
        out.push(s);
        if s.done {
            return out;
        }
    }
}

fn right_children(start: u64, s: &Shape) -> u64 {
    (s.lv_from..s.lv_to).filter(|l| (start >> l) & 1 == 1).count() as u64
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn felt(&mut self) -> u64 {
        loop {
            let x = self.next();
            if x < 0xFFFF_FFFF_0000_0001 {
                return x;
            }
        }
    }
    fn digest(&mut self) -> [u8; 32] {
        P2Digest::from_limbs([self.felt(), self.felt(), self.felt(), self.felt()]).unwrap().to_bytes()
    }
}

fn failed_tries(seeds: &[&[u8]]) -> u64 {
    failed_tries_of(seeds, &pool_id())
}
fn failed_tries_of(seeds: &[&[u8]], program: &Address) -> u64 {
    255 - Address::find_program_address(seeds, program).1 as u64
}

/// The program id's flush PDAs, eras 0 to 3 and trees 0 to 63 (268 million leaves per era): the config and the tree
/// of one flush need at most MAX_FLUSH_PDA_TRIES failed tries together. A program id is fixed at deployment, so this
/// is a property of the key, checked before it is used: `P01_PROGRAM_ID=<address> cargo test -p zk_shielded --test
/// value_pool flush_pda` checks a new one (runbook, mainnet program keys); a random key passes with probability
/// 0.988 (reports\ops-4.md), and one that fails is replaced.
#[test]
fn value_pool_flush_pda_tries() {
    let program = std::env::var("P01_PROGRAM_ID").map(|s| Address::from_str(s.trim()).expect("P01_PROGRAM_ID: an address")).unwrap_or_else(|_| pool_id());
    let mut worst = (0u64, 0u64, 0u64);
    for era in 0..4u64 {
        let fc = failed_tries_of(&[b"p01v2-config", &era.to_le_bytes()], &program);
        for g in 0..64u32 {
            let ft = failed_tries_of(&[b"p01v2-tree", &era.to_le_bytes(), &g.to_le_bytes()], &program);
            if fc + ft > worst.0 {
                worst = (fc + ft, era, g as u64);
            }
        }
    }
    measure(&format!("flush PDAs of {program}: at most {} failed tries (era {}, tree {}), allowed {MAX_FLUSH_PDA_TRIES}", worst.0, worst.1, worst.2));
    assert!(worst.0 <= MAX_FLUSH_PDA_TRIES, "program {program}: era {} tree {} needs {} failed tries; replace the key", worst.1, worst.2, worst.0);
}

/// The tree's position and frontier, set before the batch's deposits (the queue is empty, phase 0).
fn set_position(pl: &mut Pool, g: u64, start: u64, frontier: &[[u8; 32]]) {
    let t = tree_pda(pl.era, g);
    pl.patch(&t, |d| {
        assert_eq!(rd(d, vp::T_PHASE), 0);
        for o in [vp::T_ASSIGNED, vp::T_LEAVES, vp::T_ROOT_COUNT] {
            d[o..o + 8].copy_from_slice(&start.to_le_bytes());
        }
        for (l, b) in frontier.iter().enumerate() {
            let o = vp::T_FRONTIER + 32 * l;
            d[o..o + 32].copy_from_slice(b);
        }
    });
}

/// Deposit 2^k notes, then put `leaves` in their queue entries (so two runs can hash the same data).
fn queue_batch(pl: &mut Pool, who: &Keypair, k: u64, leaves: &[[u8; 32]], rng: &mut Rng) {
    let head = rd(&pl.data(&pl.queue), vp::Q_HEAD);
    for _ in 0..(1u64 << k) {
        let x = [rng.felt(), rng.felt(), rng.felt(), rng.felt()];
        pl.deposit(who, 5_000_000, x).unwrap();
    }
    let q = pl.queue;
    pl.patch(&q, |d| {
        for (j, b) in leaves.iter().enumerate() {
            let o = vp::Q_ENTRIES + vp::Q_ENTRY * ((head + j as u64) % vp::Q_CAP) as usize;
            d[o..o + 32].copy_from_slice(b);
        }
    });
}

/// Flush one batch transaction by transaction; checks the program's state against the plan and the bound.
/// Returns the CU of each transaction.
fn flush_batch(pl: &mut Pool, g: u64, k: u64, start: u64, tag: &str) -> Vec<u64> {
    let (fc, ft) = (failed_tries(&[b"p01v2-config", &pl.era.to_le_bytes()]), failed_tries(&[b"p01v2-tree", &pl.era.to_le_bytes(), &(g as u32).to_le_bytes()]));
    let t = tree_pda(pl.era, g);
    let shapes = plan(k);
    let mut cus = vec![];
    for (i, s) in shapes.iter().enumerate() {
        let sent = pl.flush_once().unwrap_or_else(|fl| panic!("flush k {k} start {start} tx {i}: {:?} {:#?}", fl.err, &fl.logs[fl.logs.len().saturating_sub(6)..]));
        pl.svm.expire_blockhash();
        let d = pl.data(&t);
        if s.done {
            assert_eq!(rd(&d, vp::T_PHASE), 0, "k {k} tx {i}: the batch ends here");
            assert_eq!(rd(&d, vp::T_LEAVES), start + (1 << k), "k {k} tx {i}: the leaf count");
        } else {
            let phase = if s.lv_to > s.lv_from || s.folded_after == 1 << k { 2 } else { 1 };
            assert_eq!(rd(&d, vp::T_PHASE), phase, "k {k} tx {i}: the phase after the call");
            assert_eq!(rd(&d, vp::T_FOLDED), s.folded_after, "k {k} tx {i}: leaves folded");
            assert_eq!(rd(&d, vp::T_CLIMB), s.lv_to, "k {k} tx {i}: the climb level");
        }
        let fin = rd(&d, vp::T_FINAL) == 1 && s.done;
        let r = right_children(start, s);
        measure(&format!(
            "flushtx {tag} g={g} fcfg={fc} ftree={ft} k={k} start={start} tx={}/{} p1={} leaves={} levels={}..{} right={r} left={} first={} done={} fin={fin} perms={} cu={}",
            i + 1,
            shapes.len(),
            s.p1,
            s.leaves,
            s.lv_from,
            s.lv_to,
            s.lv_to - s.lv_from - r,
            s.first as u8,
            s.done as u8,
            s.p1 + s.lv_to - s.lv_from,
            sent.cu
        ));
        assert!(s.p1 + s.lv_to - s.lv_from <= PERMS);
        let bound = FLUSH_BOUND_F0 + PDA_TRY * (fc + ft);
        assert!(sent.cu <= bound, "k {k} start {start} tx {i}: {} CU above the bound {bound}", sent.cu);
        cus.push(sent.cu);
    }
    cus
}

#[test]
fn value_pool_flush_worst_case() {
    // the bound keeps the 10 % margin of fix 8 (privacy lane, 2026-11-04) up to MAX_FLUSH_PDA_TRIES failed tries
    assert!((FLUSH_BOUND_F0 + PDA_TRY * MAX_FLUSH_PDA_TRIES) * 11 / 10 <= TX_LIMIT);
    // the plan covers every batch size the crank can start, and never more than FLUSH_PERMS per call
    assert_eq!(MAX_K, 5);
    for k in 0..=MAX_K {
        let p = plan(k);
        assert_eq!(p.iter().map(|s| s.p1).sum::<u64>(), (1 << k) - 1, "k {k}: the fold");
        assert_eq!(p.iter().map(|s| s.lv_to - s.lv_from).sum::<u64>(), DEPTH - k, "k {k}: the climb");
        assert_eq!(p.iter().map(|s| s.leaves).sum::<u64>(), 1 << k);
    }

    let mut pl = fresh_pool();
    pl.check_roots = false;
    let al = depositor(&mut pl);
    let mut rng = Rng(0x0F4_2026_1104_0001);
    let mut worst = (0u64, String::new());

    // every batch size, all-left, most-right, and seeded random aligned positions
    let draws: usize = std::env::var("P01_FLUSH_DRAWS").ok().and_then(|s| s.parse().ok()).unwrap_or(6);
    for k in 0..=MAX_K {
        let top = (1u64 << DEPTH) - (1u64 << (k + 1)); // the highest start whose batch fits below 2^22 - 1
        let mut starts = vec![0u64, top];
        for _ in 0..draws {
            starts.push((rng.next() % ((top >> k) + 1)) << k);
        }
        for &start in &starts {
            let frontier: Vec<[u8; 32]> = (0..DEPTH).map(|_| rng.digest()).collect();
            let leaves: Vec<[u8; 32]> = (0..1u64 << k).map(|_| rng.digest()).collect();
            set_position(&mut pl, 0, start, &frontier);
            queue_batch(&mut pl, &al, k, &leaves, &mut rng);
            let cus = flush_batch(&mut pl, 0, k, start, "grid");
            for (i, &c) in cus.iter().enumerate() {
                if c > worst.0 {
                    worst = (c, format!("k {k} start {start} tx {}", i + 1));
                }
            }
        }
    }
    let (fc0, ft0) = (failed_tries(&[b"p01v2-config", &0u64.to_le_bytes()]), failed_tries(&[b"p01v2-tree", &0u64.to_le_bytes(), &0u32.to_le_bytes()]));
    measure(&format!("flush worst measured on tree 0 of era 0 (config {fc0}, tree {ft0} failed tries on {}): {} CU at {}", pool_id(), worst.0, worst.1));

    // the PDA term to the CU: the same batch (position, frontier, leaves) in tree 0 and in tree 1
    let same: Vec<(u64, u64, Vec<[u8; 32]>, Vec<[u8; 32]>)> = [(3u64, (1u64 << DEPTH) - 16), (3, 8), (5, 64), (0, 6)]
        .iter()
        .map(|&(k, s)| (k, s, (0..DEPTH).map(|_| rng.digest()).collect(), (0..1u64 << k).map(|_| rng.digest()).collect()))
        .collect();
    let mut on0 = vec![];
    for (k, s, fr, lv) in &same {
        set_position(&mut pl, 0, *s, fr);
        queue_batch(&mut pl, &al, *k, lv, &mut rng);
        on0.push(flush_batch(&mut pl, 0, *k, *s, "same-0"));
    }

    // close tree 0 with its last batch finalised in the flush (the only batch that can: one leaf at 2^22 - 2)
    let near = (1u64 << DEPTH) - 4;
    let fr: Vec<[u8; 32]> = (0..DEPTH).map(|_| rng.digest()).collect();
    set_position(&mut pl, 0, near, &fr);
    for i in 0..3u64 {
        let (_, _, g) = pl.deposit(&al, 5_000_000, [i + 1, 0, 0, 0]).unwrap();
        assert_eq!(g, 0);
    }
    let (_, _, g) = pl.deposit(&al, 5_000_000, [9, 0, 0, 0]).unwrap();
    assert_eq!(g, 1, "the fourth deposit closes tree 0");
    flush_batch(&mut pl, 0, 1, near, "close");
    let fin = flush_batch(&mut pl, 0, 0, near + 2, "close-final");
    assert_eq!(rd(&pl.data(&tree_pda(0, 0)), vp::T_FINAL), 1, "tree 0 finalised in the flush");
    measure(&format!("flush finalising tree 0 (one leaf at 4,194,302, 9 levels): tx cu {fin:?}"));
    flush_batch(&mut pl, 1, 0, 0, "tree1-first");

    // the failed tries of trees 0 and 1 of era 0, derived from the program id under test (the config's are the same
    // on both sides): the same batch costs exactly 1,500 CU per failed try more (or less) in tree 1. A program id
    // whose two trees need the same tries checks only that nothing else changed (a third of random ids).
    let ft1 = failed_tries(&[b"p01v2-tree", &0u64.to_le_bytes(), &1u32.to_le_bytes()]);
    let per_try = ft1 as i64 - ft0 as i64;
    measure(&format!("trees 0 and 1 of era 0 on {}: {ft0} and {ft1} failed tries; the same batch differs by {per_try} x {PDA_TRY} CU", pool_id()));
    for ((k, s, fr, lv), c0) in same.iter().zip(&on0) {
        // tree 1 holds one leaf at 0: move it to the same start
        set_position(&mut pl, 1, *s, fr);
        queue_batch(&mut pl, &al, *k, lv, &mut rng);
        let c1 = flush_batch(&mut pl, 1, *k, *s, "same-1");
        let d: Vec<i64> = c1.iter().zip(c0).map(|(a, b)| *a as i64 - *b as i64).collect();
        measure(&format!("same batch k={k} start={s}: tree 0 {c0:?}, tree 1 {c1:?}, difference {d:?}"));
        for x in d {
            assert_eq!(x, PDA_TRY as i64 * per_try, "the tree PDA's failed tries cost 1,500 CU each, nothing else changed");
        }
    }
}
