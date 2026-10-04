//! The SHA-256 indexed nullifier tree of one commitment tree (SD 6.7): depth
//! 26, a sentinel (0, 0, 0) at index 0, empty slots as the 32-byte zero
//! constant, a 256-entry changelog with fast-forward, the two stale-witness
//! rules, and the combined two-element insert (same gap and different gaps).
//! Pure functions over the account bytes, so the host tests run them too.

use super::{rd, rd32, wr, wr32, VpError};
use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

pub type H32 = [u8; 32];
pub const NF_DEPTH: usize = 26;
pub const CL_CAP: u64 = 256;
pub const N_G: usize = 16;
pub const N_NEXT: usize = 24;
pub const N_ROOT: usize = 32;
pub const N_FRONTIER: usize = 64;
pub const N_CL_HEAD: usize = 896;
pub const N_CL_LEN: usize = 904;
pub const N_CL: usize = 912;
pub const CL_ENTRY: usize = 8 + 32 + 32 * NF_DEPTH; // 872
pub const NFT_SIZE: usize = N_CL + CL_ENTRY * CL_CAP as usize; // 224,144
pub const NF_MAX: u64 = 1 << NF_DEPTH;

pub fn leaf_hash(value: &H32, next_index: u32, next_value: &H32) -> H32 {
    hashv(&[&[2u8][..], &value[..], &next_index.to_le_bytes()[..], &next_value[..]]).to_bytes()
}
pub fn node(l: &H32, r: &H32) -> H32 {
    hashv(&[&[3u8][..], &l[..], &r[..]]).to_bytes()
}
/// Z[0] = the 32-byte zero constant (never the hash of a zero preimage).
#[inline(never)]
pub fn zeros_boxed() -> Box<[H32; NF_DEPTH + 1]> {
    let mut v = vec![[0u8; 32]; NF_DEPTH + 1];
    for k in 0..NF_DEPTH {
        v[k + 1] = node(&v[k], &v[k]);
    }
    v.into_boxed_slice().try_into().unwrap()
}
pub fn zeros() -> [H32; NF_DEPTH + 1] {
    let mut z = [[0u8; 32]; NF_DEPTH + 1];
    for k in 0..NF_DEPTH {
        z[k + 1] = node(&z[k], &z[k]);
    }
    z
}

/// A low-leaf witness: the leaf's index and content and its 26 siblings,
/// built against the stage's root R_w.
#[derive(Clone, Copy)]
pub struct Witness {
    pub index: u64,
    pub value: H32,
    pub next_index: u64,
    pub next_value: H32,
    pub sibs: [H32; NF_DEPTH],
}

/// Parse a witness from the stage: index u64 | value 32 | next_index u64 |
/// next_value 32 | zero_mask u32 | pad u32 | the non-omitted siblings.
#[inline(never)]
pub fn parse_witness(b: &[u8], z: &[H32; NF_DEPTH + 1]) -> Result<(Box<Witness>, usize)> {
    require!(b.len() >= 88, VpError::Stage);
    let index = rd(b, 0);
    let value = rd32(b, 8);
    let next_index = rd(b, 40);
    let next_value = rd32(b, 48);
    let mask = u32::from_le_bytes(b[80..84].try_into().unwrap());
    let mut o = 88;
    let mut w = Box::new(Witness { index, value, next_index, next_value, sibs: [[0u8; 32]; NF_DEPTH] });
    for (k, s) in w.sibs.iter_mut().enumerate() {
        if (mask >> k) & 1 == 1 {
            *s = z[k];
        } else {
            require!(b.len() >= o + 32, VpError::Stage);
            *s = rd32(b, o);
            o += 32;
        }
    }
    Ok((w, o))
}

/// Serialize a witness (host side: the relayer's encoding).
pub fn encode_witness(w: &Witness, z: &[H32; NF_DEPTH + 1]) -> Vec<u8> {
    let mut v = Vec::with_capacity(88 + 32 * NF_DEPTH);
    v.extend_from_slice(&w.index.to_le_bytes());
    v.extend_from_slice(&w.value);
    v.extend_from_slice(&w.next_index.to_le_bytes());
    v.extend_from_slice(&w.next_value);
    let mut mask = 0u32;
    for k in 0..NF_DEPTH {
        if w.sibs[k] == z[k] {
            mask |= 1 << k;
        }
    }
    v.extend_from_slice(&mask.to_le_bytes());
    v.extend_from_slice(&[0u8; 4]);
    for k in 0..NF_DEPTH {
        if (mask >> k) & 1 == 0 {
            v.extend_from_slice(&w.sibs[k]);
        }
    }
    v
}

fn cl_off(seq: u64) -> usize {
    N_CL + CL_ENTRY * (seq % CL_CAP) as usize
}
fn cl_index(d: &[u8], seq: u64) -> u64 {
    rd(d, cl_off(seq))
}
fn cl_root(d: &[u8], seq: u64) -> H32 {
    rd32(d, cl_off(seq) + 8)
}
fn cl_path(d: &[u8], seq: u64, level: usize) -> H32 {
    rd32(d, cl_off(seq) + 40 + 32 * level)
}

/// Initialise an empty nullifier tree with its sentinel (0, 0, 0) at index 0.
pub fn init(d: &mut [u8], z: &[H32; NF_DEPTH + 1]) {
    wr(d, N_NEXT, 0);
    wr(d, N_CL_HEAD, 0);
    wr(d, N_CL_LEN, 0);
    let sentinel = leaf_hash(&[0u8; 32], 0, &[0u8; 32]);
    // changelog entry 0: its root (the sentinel-only root) stays a valid R_w
    append(d, &sentinel, z);
}

fn push(d: &mut [u8], index: u64, root: &H32, path: &[H32; NF_DEPTH]) {
    let head = rd(d, N_CL_HEAD);
    let o = cl_off(head);
    wr(d, o, index);
    wr32(d, o + 8, root);
    for (l, p) in path.iter().enumerate() {
        wr32(d, o + 40 + 32 * l, p);
    }
    wr(d, N_CL_HEAD, head + 1);
    let len = rd(d, N_CL_LEN);
    wr(d, N_CL_LEN, (len + 1).min(CL_CAP));
    wr32(d, N_ROOT, root);
}

/// Append a leaf hash at next_index along the frontier.
#[inline(never)]
fn append(d: &mut [u8], leaf: &H32, z: &[H32; NF_DEPTH + 1]) {
    let idx = rd(d, N_NEXT);
    let mut path = [[0u8; 32]; NF_DEPTH];
    let mut cur = *leaf;
    for l in 0..NF_DEPTH {
        path[l] = cur;
        if (idx >> l) & 1 == 1 {
            let left = rd32(d, N_FRONTIER + 32 * l);
            cur = node(&left, &cur);
        } else {
            wr32(d, N_FRONTIER + 32 * l, &cur);
            cur = node(&cur, &z[l]);
        }
    }
    push(d, idx, &cur, &path);
    wr(d, N_NEXT, idx + 1);
}

/// Rewrite the leaf at `index` (< next_index) with the siblings that are
/// current; patch the frontier nodes on its path.
#[inline(never)]
fn update(d: &mut [u8], index: u64, leaf: &H32, sibs: &[H32; NF_DEPTH]) {
    let mut path = [[0u8; 32]; NF_DEPTH];
    let mut cur = *leaf;
    for l in 0..NF_DEPTH {
        path[l] = cur;
        cur = if (index >> l) & 1 == 0 { node(&cur, &sibs[l]) } else { node(&sibs[l], &cur) };
    }
    let next = rd(d, N_NEXT);
    for (l, p) in path.iter().enumerate() {
        if (next >> l) & 1 == 1 && (index >> l) == (next >> l) - 1 {
            wr32(d, N_FRONTIER + 32 * l, p);
        }
    }
    push(d, index, &cur, &path);
}

/// Rule 1: the sequence number from which changelog entries are newer than
/// R_w (cl_head when R_w is the current root); None when R_w is unknown.
pub fn witness_start(d: &[u8], r_w: &H32) -> Option<u64> {
    let head = rd(d, N_CL_HEAD);
    if &rd32(d, N_ROOT) == r_w {
        return Some(head);
    }
    let len = rd(d, N_CL_LEN);
    let mut s = head;
    while s > head - len {
        s -= 1;
        if &cl_root(d, s) == r_w {
            return Some(s + 1);
        }
    }
    None
}

/// Rules 2 and 3, the fast-forward through every entry from `start`, and the
/// membership of the low leaf in the current root. Entries at or after
/// `exempt` were pushed by this same instruction (rule 2 skips them).
#[inline(never)]
fn check_low(d: &[u8], w: &Witness, start: u64, exempt: u64) -> Result<[H32; NF_DEPTH]> {
    let next = rd(d, N_NEXT);
    require!(w.index < next, VpError::EmptySlot);
    require!(w.next_index < NF_MAX, VpError::NotMember);
    let head = rd(d, N_CL_HEAD);
    let mut sibs = w.sibs;
    for s in start..head {
        let ci = cl_index(d, s);
        if ci == w.index {
            require!(s >= exempt, VpError::LowLeafChanged);
            return err!(VpError::LowLeafChanged);
        }
        let x = ci ^ w.index;
        let lvl = 63 - x.leading_zeros() as usize;
        sibs[lvl] = cl_path(d, s, lvl);
    }
    let mut cur = leaf_hash(&w.value, w.next_index as u32, &w.next_value);
    for l in 0..NF_DEPTH {
        cur = if (w.index >> l) & 1 == 0 { node(&cur, &sibs[l]) } else { node(&sibs[l], &cur) };
    }
    require!(cur == rd32(d, N_ROOT), VpError::NotMember);
    Ok(sibs)
}

fn in_gap(w: &Witness, lo: &H32, hi: &H32) -> bool {
    w.value < *lo && (w.next_value == [0u8; 32] || *hi < w.next_value)
}

/// The combined two-element insert of SD 6.7. `a` and `b` are the two
/// nullifiers' values (big-endian bytes); the witnesses are for the sorted
/// pair (wit_lo for the smaller value). Returns the number of changelog
/// entries pushed (3 same gap, 4 different gaps).
#[inline(never)]
pub fn insert_pair(
    d: &mut [u8],
    a: &H32,
    b: &H32,
    r_w: &H32,
    wit_lo: &Witness,
    wit_hi: &Witness,
    z: &[H32; NF_DEPTH + 1],
) -> Result<u32> {
    require!(a != b, VpError::SameNullifier);
    let (lo, hi) = if a < b { (*a, *b) } else { (*b, *a) };
    require!(lo != [0u8; 32], VpError::NotInGap);
    let start = witness_start(d, r_w).ok_or(error!(VpError::StaleRoot))?;
    let instr_start = rd(d, N_CL_HEAD);
    let next = rd(d, N_NEXT);
    require!(next + 2 <= NF_MAX, VpError::NfFull);
    if wit_lo.index == wit_hi.index {
        // same gap
        let sibs = check_low(d, wit_lo, start, instr_start)?;
        require!(in_gap(wit_lo, &lo, &hi), VpError::NotInGap);
        let low_new = leaf_hash(&wit_lo.value, next as u32, &lo);
        update(d, wit_lo.index, &low_new, &sibs);
        append(d, &leaf_hash(&lo, (next + 1) as u32, &hi), z);
        append(d, &leaf_hash(&hi, wit_lo.next_index as u32, &wit_lo.next_value), z);
        Ok(3)
    } else {
        let sibs = check_low(d, wit_lo, start, instr_start)?;
        require!(in_gap(wit_lo, &lo, &lo), VpError::NotInGap);
        update(d, wit_lo.index, &leaf_hash(&wit_lo.value, next as u32, &lo), &sibs);
        append(d, &leaf_hash(&lo, wit_lo.next_index as u32, &wit_lo.next_value), z);
        let next2 = rd(d, N_NEXT);
        let sibs = check_low(d, wit_hi, start, instr_start)?;
        require!(in_gap(wit_hi, &hi, &hi), VpError::NotInGap);
        update(d, wit_hi.index, &leaf_hash(&wit_hi.value, next2 as u32, &hi), &sibs);
        append(d, &leaf_hash(&hi, wit_hi.next_index as u32, &wit_hi.next_value), z);
        Ok(4)
    }
}

/// Host model of a nullifier tree (the relayer's copy): every leaf, to build
/// witnesses against the current root.
#[cfg(not(target_os = "solana"))]
pub mod model {
    use super::*;
    #[derive(Clone)]
    pub struct Model {
        pub leaves: Vec<(H32, u64, H32)>,
    }
    impl Default for Model {
        fn default() -> Self {
            Model { leaves: vec![([0u8; 32], 0, [0u8; 32])] }
        }
    }
    impl Model {
        fn hashes(&self) -> Vec<H32> {
            self.leaves.iter().map(|(v, n, nv)| leaf_hash(v, *n as u32, nv)).collect()
        }
        pub fn root_and_sibs(&self, index: u64) -> (H32, [H32; NF_DEPTH]) {
            let z = zeros();
            let mut level = self.hashes();
            let mut sibs = [[0u8; 32]; NF_DEPTH];
            let mut i = index as usize;
            for l in 0..NF_DEPTH {
                let sib = i ^ 1;
                sibs[l] = if sib < level.len() { level[sib] } else { z[l] };
                let mut up = Vec::with_capacity(level.len().div_ceil(2));
                for p in 0..level.len().div_ceil(2) {
                    let left = level[2 * p];
                    let right = if 2 * p + 1 < level.len() { level[2 * p + 1] } else { z[l] };
                    up.push(node(&left, &right));
                }
                level = up;
                i >>= 1;
            }
            (level[0], sibs)
        }
        pub fn root(&self) -> H32 {
            self.root_and_sibs(0).0
        }
        /// The low leaf of `nf`: the leaf with the largest value below it.
        pub fn low(&self, nf: &H32) -> u64 {
            let mut best = 0usize;
            for (i, (v, _, _)) in self.leaves.iter().enumerate() {
                if v < nf && *v >= self.leaves[best].0 {
                    best = i;
                }
            }
            best as u64
        }
        pub fn witness(&self, index: u64) -> Witness {
            let (_, sibs) = self.root_and_sibs(index);
            let (v, n, nv) = self.leaves[index as usize];
            Witness { index, value: v, next_index: n, next_value: nv, sibs }
        }
        /// Apply one sorted pair the way the program does.
        #[inline(never)]
pub fn insert_pair(&mut self, a: &H32, b: &H32) {
            let (lo, hi) = if a < b { (*a, *b) } else { (*b, *a) };
            let li = self.low(&lo) as usize;
            let hi_i = self.low(&hi) as usize;
            let next = self.leaves.len() as u64;
            if li == hi_i {
                let (v, n, nv) = self.leaves[li];
                self.leaves[li] = (v, next, lo);
                self.leaves.push((lo, next + 1, hi));
                self.leaves.push((hi, n, nv));
            } else {
                let (v, n, nv) = self.leaves[li];
                self.leaves[li] = (v, next, lo);
                self.leaves.push((lo, n, nv));
                let (v2, n2, nv2) = self.leaves[hi_i];
                self.leaves[hi_i] = (v2, next + 1, hi);
                self.leaves.push((hi, n2, nv2));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::model::Model;
    use super::*;

    fn fresh() -> Vec<u8> {
        let mut d = vec![0u8; NFT_SIZE];
        init(&mut d, &zeros());
        d
    }
    fn nf(x: u8, y: u8) -> H32 {
        let mut h = [0u8; 32];
        h[0] = x;
        h[31] = y;
        h
    }
    fn ins(d: &mut [u8], m: &mut Model, a: &H32, b: &H32) -> Result<u32> {
        let z = zeros();
        let (lo, hi) = if a < b { (*a, *b) } else { (*b, *a) };
        let wl = m.witness(m.low(&lo));
        let wh = m.witness(m.low(&hi));
        let r = m.root();
        let n = insert_pair(d, a, b, &r, &wl, &wh, &z)?;
        m.insert_pair(a, b);
        assert_eq!(rd32(d, N_ROOT), m.root());
        Ok(n)
    }

    #[test]
    fn sentinel_root_matches_model() {
        let d = fresh();
        assert_eq!(rd32(&d, N_ROOT), Model::default().root());
        assert_eq!(rd(&d, N_NEXT), 1);
    }

    #[test]
    fn same_gap_then_different_gaps_and_replays() {
        let mut d = fresh();
        let mut m = Model::default();
        // (iv) the era's first VJS: same gap on the sentinel
        assert_eq!(ins(&mut d, &mut m, &nf(9, 1), &nf(5, 1)).unwrap(), 3);
        // (v) same gap on a populated tree
        assert_eq!(ins(&mut d, &mut m, &nf(6, 0), &nf(7, 0)).unwrap(), 3);
        // (vi) different gaps
        assert_eq!(ins(&mut d, &mut m, &nf(1, 0), &nf(200, 0)).unwrap(), 4);
        // duplicate in the tree: refused (not in gap)
        let z = zeros();
        let e = ins(&mut d, &mut m.clone(), &nf(5, 1), &nf(100, 0)).unwrap_err();
        assert_eq!(e, error!(VpError::NotInGap));
        // nf_1 = nf_2
        let e = insert_pair(&mut d, &nf(50, 0), &nf(50, 0), &m.root(), &m.witness(0), &m.witness(0), &z).unwrap_err();
        assert_eq!(e, error!(VpError::SameNullifier));
    }

    #[test]
    fn rule_1_2_3_and_empty_slot() {
        let z = zeros();
        let mut d = fresh();
        let mut m = Model::default();
        let before = m.clone();
        ins(&mut d, &mut m, &nf(10, 0), &nf(20, 0)).unwrap();
        // (i) replay of the insert with its pre-insert witness: rule 2
        let w = before.witness(0);
        let e = insert_pair(&mut d, &nf(10, 0), &nf(20, 0), &before.root(), &w, &w, &z).unwrap_err();
        assert_eq!(e, error!(VpError::LowLeafChanged));
        // (viii) replay with witnesses rebuilt on the current root: not in gap
        let e = ins(&mut d, &mut m.clone(), &nf(10, 0), &nf(20, 0)).unwrap_err();
        assert_eq!(e, error!(VpError::NotInGap));
        // (iii) a root never recorded: rule 1
        let e = insert_pair(&mut d, &nf(30, 0), &nf(40, 0), &[7u8; 32], &m.witness(2), &m.witness(2), &z).unwrap_err();
        assert_eq!(e, error!(VpError::StaleRoot));
        // (ix) an empty slot opened as the low leaf (0,0,0) at next_index: rule 3
        let next = rd(&d, N_NEXT);
        let (_, sibs) = m.root_and_sibs(next);
        let forged = Witness { index: next, value: [0u8; 32], next_index: 0, next_value: [0u8; 32], sibs };
        let e = insert_pair(&mut d, &nf(10, 0), &nf(99, 0), &m.root(), &forged, &m.witness(m.low(&nf(99, 0))), &z).unwrap_err();
        assert_eq!(e, error!(VpError::EmptySlot));
    }

    #[test]
    fn concurrent_same_gap_stale_then_rebuilt() {
        // (ii) two VJS built against one root, nullifiers in one gap
        let mut d = fresh();
        let mut m = Model::default();
        ins(&mut d, &mut m, &nf(10, 0), &nf(200, 0)).unwrap();
        let snap = m.clone();
        ins(&mut d, &mut m, &nf(50, 0), &nf(60, 0)).unwrap();
        let z = zeros();
        let w = snap.witness(snap.low(&nf(70, 0)));
        let e = insert_pair(&mut d, &nf(70, 0), &nf(80, 0), &snap.root(), &w, &w, &z).unwrap_err();
        assert_eq!(e, error!(VpError::LowLeafChanged));
        // rebuilt on the current root: accepted
        ins(&mut d, &mut m, &nf(70, 0), &nf(80, 0)).unwrap();
        // an older witness on a disjoint gap is fast-forwarded: accepted
        let snap2 = m.clone();
        ins(&mut d, &mut m, &nf(90, 0), &nf(95, 0)).unwrap();
        let wl = snap2.witness(snap2.low(&nf(1, 0)));
        let wh = snap2.witness(snap2.low(&nf(250, 0)));
        insert_pair(&mut d, &nf(1, 0), &nf(250, 0), &snap2.root(), &wl, &wh, &z).unwrap();
        m.insert_pair(&nf(1, 0), &nf(250, 0));
        assert_eq!(rd32(&d, N_ROOT), m.root());
    }

    #[test]
    fn hi_witness_after_lo_insert_refused() {
        // (vii) a witness for nf_hi built on the state after nf_lo's insert
        let z = zeros();
        let mut d = fresh();
        let mut m = Model::default();
        ins(&mut d, &mut m, &nf(10, 0), &nf(200, 0)).unwrap();
        let mut after = m.clone();
        let li = after.low(&nf(5, 0)) as usize;
        let next = after.leaves.len() as u64;
        let (v, n, nv) = after.leaves[li];
        after.leaves[li] = (v, next, nf(5, 0));
        after.leaves.push((nf(5, 0), n, nv));
        let wh = after.witness(after.low(&nf(100, 0)));
        let wl = m.witness(m.low(&nf(5, 0)));
        let e = insert_pair(&mut d, &nf(5, 0), &nf(100, 0), &after.root(), &wl, &wh, &z).unwrap_err();
        assert_eq!(e, error!(VpError::StaleRoot));
    }

    #[test]
    fn changelog_depth_bounds_witness_age() {
        let z = zeros();
        let mut d = fresh();
        let mut m = Model::default();
        let old = m.clone();
        for i in 0..86u8 {
            ins(&mut d, &mut m, &nf(1 + i, 1), &nf(1 + i, 2)).unwrap();
        }
        let w = old.witness(0);
        let e = insert_pair(&mut d, &nf(250, 1), &nf(250, 2), &old.root(), &w, &w, &z).unwrap_err();
        assert_eq!(e, error!(VpError::StaleRoot));
    }
}
