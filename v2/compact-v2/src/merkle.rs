//! Merkle commitments (SPEC.md §4). SHA-256, because it is a syscall on SBF:
//! a node costs 161 CU and a path level 168.4 CU (WP0f, litesvm). One Poseidon2
//! permutation is 736 u64 multiplies (WP2), ~57k CU at the measured 76.9 CU
//! each [D], so Poseidon2 is kept for the note tree inside the circuit.
//!
//! - trace and quotient leaf = SHA256(0x00 ‖ tree_id ‖ salt ‖ lo ‖ hi), with a
//!   32-byte salt per leaf (SPEC §4, §12.5); FRI leaf = SHA256(0x00 ‖ tree_id ‖
//!   lo ‖ hi), unsalted (the decoupling lemma gives the FRI trees the honest
//!   law in the simulation, SPEC §12.5). lo / hi are the values at pair
//!   positions j and j + size/2, in their wire encoding;
//! - node = SHA256(0x01 ‖ left ‖ right) (v1's tags, `stark/src/compact.rs:39-62`);
//! - the tree stops CAP_HEIGHT levels below the root; the commitment is the 32
//!   nodes of that level, in index order (1,024 bytes).

use crate::params::{CAP_NODES, NODE_BYTES};
use p01_transcript_v2::Sha256;

pub const LEAF_TAG: u8 = 0x00;
pub const NODE_TAG: u8 = 0x01;

/// Domain separator of the prover's leaf-salt derivation, 16 bytes.
pub const LEAF_SALT_DS: &[u8; 16] = b"P01/v2/leaf-salt";

/// Tree identifiers, hashed into every leaf.
pub mod tree_id {
    pub const TRACE: u8 = 0;
    pub const QUOTIENT: u8 = 1;
    /// Committed FRI layer i (1..=4) -> 2..=5.
    pub const fn fri(i: usize) -> u8 {
        1 + i as u8
    }
}

/// Leaf of an unsalted tree (the committed FRI layers).
#[inline]
pub fn leaf_hash<H: Sha256>(tree: u8, lo: &[u8], hi: &[u8]) -> [u8; 32] {
    H::hashv(&[&[LEAF_TAG, tree], lo, hi])
}

/// Leaf of a salted tree (trace, quotient). `salt` is the 32 bytes the proof
/// carries next to the opened values; the verifier never checks it otherwise.
#[inline]
pub fn salted_leaf_hash<H: Sha256>(tree: u8, salt: &[u8], lo: &[u8], hi: &[u8]) -> [u8; 32] {
    H::hashv(&[&[LEAF_TAG, tree], salt, lo, hi])
}

/// Prover side: the salt of leaf `index` of tree `tree`,
/// SHA256("P01/v2/leaf-salt" ‖ seed ‖ tree_id ‖ u32le(index)). `seed` is 32
/// fresh CSPRNG bytes per proof, never published and never reused. In the
/// random-oracle model this costs q_H · 2^-256 on top of the leaf term of
/// SPEC §12.5; drawing every salt from the CSPRNG instead is equivalent.
#[inline]
pub fn leaf_salt<H: Sha256>(seed: &[u8; 32], tree: u8, index: u32) -> [u8; 32] {
    H::hashv(&[LEAF_SALT_DS, seed, &[tree], &index.to_le_bytes()])
}

#[inline]
pub fn node_hash<H: Sha256>(left: &[u8; 32], right: &[u8; 32]) -> [u8; 32] {
    H::hashv(&[&[NODE_TAG], left, right])
}

/// Walk from a leaf hash at pair index `index` up `path.len() / 32` levels and
/// compare with the cap node the walk ends on. `path` holds the siblings,
/// starting at the leaf level. The caller passes fixed-length slices from `layout`.
pub fn verify_to_cap<H: Sha256>(leaf: [u8; 32], index: usize, path: &[u8], cap: &[u8]) -> bool {
    let (siblings, rest) = path.as_chunks::<NODE_BYTES>();
    if !rest.is_empty() || cap.len() != CAP_NODES * NODE_BYTES {
        return false;
    }
    let mut cur = leaf;
    let mut idx = index;
    for s in siblings {
        cur = if idx & 1 == 0 { node_hash::<H>(&cur, s) } else { node_hash::<H>(s, &cur) };
        idx >>= 1;
    }
    if idx >= CAP_NODES {
        return false;
    }
    cap[idx * NODE_BYTES..(idx + 1) * NODE_BYTES] == cur
}

/// Prover side: a tree over leaf hashes, kept down to the cap level.
#[cfg(feature = "alloc")]
pub struct CapTree {
    /// levels[0] = leaf hashes; the last level has CAP_NODES nodes.
    levels: alloc::vec::Vec<alloc::vec::Vec<[u8; 32]>>,
}

#[cfg(feature = "alloc")]
impl CapTree {
    /// `leaves.len()` must be a power of two and at least CAP_NODES.
    pub fn build<H: Sha256>(leaves: alloc::vec::Vec<[u8; 32]>) -> Self {
        assert!(leaves.len().is_power_of_two() && leaves.len() >= CAP_NODES);
        let mut levels = alloc::vec![leaves];
        loop {
            let prev = &levels[levels.len() - 1];
            if prev.len() == CAP_NODES {
                break;
            }
            let next: alloc::vec::Vec<[u8; 32]> =
                crate::par_map_slice!(grain 256; [] prev.as_chunks::<2>().0 => |p| node_hash::<H>(&p[0], &p[1]));
            levels.push(next);
        }
        CapTree { levels }
    }

    /// Number of leaves.
    pub fn leaves(&self) -> usize {
        self.levels[0].len()
    }

    /// Siblings on a path from a leaf to the cap.
    pub fn path_len(&self) -> usize {
        self.levels.len() - 1
    }

    /// The cap nodes, in index order.
    pub fn cap(&self) -> &[[u8; 32]] {
        &self.levels[self.levels.len() - 1]
    }

    /// The commitment: CAP_NODES × 32 bytes.
    pub fn cap_bytes(&self) -> alloc::vec::Vec<u8> {
        let mut out = alloc::vec::Vec::with_capacity(CAP_NODES * NODE_BYTES);
        for n in self.cap() {
            out.extend_from_slice(n);
        }
        out
    }

    /// Siblings from leaf `index` to the cap, starting at the leaf level.
    pub fn path(&self, index: usize) -> alloc::vec::Vec<u8> {
        let mut out = alloc::vec::Vec::with_capacity(self.path_len() * NODE_BYTES);
        let mut idx = index;
        for lvl in &self.levels[..self.levels.len() - 1] {
            out.extend_from_slice(&lvl[idx ^ 1]);
            idx >>= 1;
        }
        out
    }
}
