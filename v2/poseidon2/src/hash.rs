//! Digest type, capacity-IV domain separation, fixed-mode constructions and the padded sponge.
//! See `SPEC.md` ("Domain separation", "Constructions", "Digest and encoding").
//!
//! The public fixed-mode entry points are exactly the three of the SPEC table: [`nullifier`],
//! [`commitment`] (capacity = a [`PoolTag`]) and `tree::compress`. There is no public fixed mode
//! with a caller-chosen capacity: such a function would accept a sponge IV and reproduce sponge
//! digests, or a fixed IV and reproduce another domain (verifier probe p07, round 2).
//!
//! ```compile_fail
//! // round 3: the generic fixed mode is not public
//! use p01_poseidon2::hash::hash_fixed;
//! ```
//!
//! ```compile_fail
//! // nor its crate-internal body
//! use p01_poseidon2::hash::fixed;
//! ```
//!
//! ```compile_fail
//! // nor the unchecked IV builder (it would bypass the table)
//! use p01_poseidon2::hash::iv_unchecked;
//! ```
//!
//! ```compile_fail
//! // nor the unchecked Digest constructor (it would admit limbs >= p)
//! let _d = p01_poseidon2::hash::Digest::from_canonical([u64::MAX; 4]);
//! ```
//!
//! ```
//! // the named constructions are
//! use p01_poseidon2::hash::{commitment, nullifier};
//! use p01_poseidon2::tree::compress;
//! ```

use crate::field::{add, P};
use crate::permutation::{permute, RATE};

/// `u64::from_le_bytes(*b"p01v2-P2")`; below p, so it is used as is.
pub const DOMAIN_TAG: u64 = u64::from_le_bytes(*b"p01v2-P2");
const _: () = assert!(DOMAIN_TAG < P);

/// One permutation, 8 input felts, no padding.
pub const MODE_FIXED: u64 = 0;
/// Variable length, 10* padding, length bound in the IV.
pub const MODE_SPONGE: u64 = 1;

/// Four canonical Goldilocks elements: a 256-bit digest (also used for 4-felt secrets and
/// blinding values). Bytes are 4 x u64 little-endian; decoding rejects limbs >= p.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, PartialOrd, Ord)]
pub struct Digest([u64; 4]);

impl Digest {
    pub const ZERO: Digest = Digest([0; 4]);

    /// `None` if any limb is not canonical (>= p).
    pub const fn from_limbs(l: [u64; 4]) -> Option<Digest> {
        if l[0] < P && l[1] < P && l[2] < P && l[3] < P {
            Some(Digest(l))
        } else {
            None
        }
    }

    pub const fn limbs(&self) -> [u64; 4] {
        self.0
    }

    pub fn to_bytes(&self) -> [u8; 32] {
        let mut out = [0u8; 32];
        for (i, l) in self.0.iter().enumerate() {
            out[8 * i..8 * i + 8].copy_from_slice(&l.to_le_bytes());
        }
        out
    }

    /// `None` if any 8-byte limb decodes to a value >= p (no silent reduction).
    pub fn from_bytes(b: &[u8; 32]) -> Option<Digest> {
        let mut l = [0u64; 4];
        for (i, limb) in l.iter_mut().enumerate() {
            let mut w = [0u8; 8];
            w.copy_from_slice(&b[8 * i..8 * i + 8]);
            *limb = u64::from_le_bytes(w);
        }
        Digest::from_limbs(l)
    }

    /// Crate-internal: the caller guarantees canonical limbs (permutation outputs).
    pub(crate) const fn from_canonical(l: [u64; 4]) -> Digest {
        Digest(l)
    }
}

/// A domain id carried in the capacity IV.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Domain(u64);

impl Domain {
    /// Fixed mode only: used by [`nullifier`]. [`hash_elements`] refuses it
    /// ([`HashError::FixedOnlyDomain`]) and `iv(NULLIFIER, _, MODE_SPONGE)` is `None`.
    pub const NULLIFIER: Domain = Domain(1);
    /// Fixed mode only: used by `tree::compress`. [`hash_elements`] refuses it
    /// ([`HashError::FixedOnlyDomain`]) and `iv(MERKLE_NODE, _, MODE_SPONGE)` is `None`.
    pub const MERKLE_NODE: Domain = Domain(2);
    /// Sponge mode.
    pub const POOL_TAG: Domain = Domain(3);
    /// Sponge mode, general purpose.
    pub const GENERIC: Domain = Domain(4);

    /// A sponge-mode domain: POOL_TAG (3), GENERIC (4), or an application id in [256, p).
    /// Ids 0, 1, 2 (fixed-mode) and 5..=255 (reserved) are refused.
    pub const fn sponge(id: u64) -> Option<Domain> {
        if id == 3 || id == 4 || (id >= 256 && id < P) {
            Some(Domain(id))
        } else {
            None
        }
    }

    pub const fn id(&self) -> u64 {
        self.0
    }
}

/// `IV(domain, len, mode) = [DOMAIN_TAG, domain, len, mode]` for the pairs of the SPEC table
/// only, else `None`:
/// * [`MODE_FIXED`]: domain [`Domain::NULLIFIER`] or [`Domain::MERKLE_NODE`], and `len == 8`;
/// * [`MODE_SPONGE`]: domain [`Domain::POOL_TAG`], [`Domain::GENERIC`] or an application id
///   (>= 256), and `len < p` (a non-canonical length would be reduced by the permutation and
///   alias another IV: `8 + p` would alias `8`);
/// * any other mode: `None`.
///
/// Round 3 (verifier probe p07): `iv(NULLIFIER, 3, SPONGE)`, `iv(MERKLE_NODE, 0, SPONGE)` and
/// `iv(POOL_TAG, 8, FIXED)` used to return `Some`. The sponge [`hash_elements`] takes its IV from
/// this function, so it follows the same table (gate WP2+WP3, 2026-09-23).
pub const fn iv(domain: Domain, len: u64, mode: u64) -> Option<[u64; 4]> {
    // A `Domain` is 1, 2, 3, 4 or in [256, p) by construction (private field).
    let fixed_domain = domain.0 == Domain::NULLIFIER.0 || domain.0 == Domain::MERKLE_NODE.0;
    let ok = match mode {
        MODE_FIXED => fixed_domain && len == RATE as u64,
        MODE_SPONGE => !fixed_domain && len < P,
        _ => false,
    };
    if ok {
        Some(iv_unchecked(domain, len, mode))
    } else {
        None
    }
}

/// Crate-internal: the caller guarantees a pair of the SPEC table (only [`iv`] and the two
/// compile-time fixed IVs below call it).
pub(crate) const fn iv_unchecked(domain: Domain, len: u64, mode: u64) -> [u64; 4] {
    [DOMAIN_TAG, domain.0, len, mode]
}

/// The two fixed-mode IVs, computed once at compile time.
pub(crate) const IV_NULLIFIER: [u64; 4] = iv_unchecked(Domain::NULLIFIER, 8, MODE_FIXED);
pub(crate) const IV_MERKLE_NODE: [u64; 4] = iv_unchecked(Domain::MERKLE_NODE, 8, MODE_FIXED);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum HashError {
    /// Input element at `index` is >= p.
    NonCanonical { index: usize },
    /// Input longer than p - 1 elements (unreachable in practice).
    TooLong,
    /// The domain is fixed-mode only ([`Domain::NULLIFIER`], [`Domain::MERKLE_NODE`]): the SPEC
    /// table has no sponge IV for it (gate WP2+WP3, 2026-09-23; verifier probe p07).
    FixedOnlyDomain,
}

/// Crate-internal fixed mode `F(cap, a, b) = P2([a, b, cap])[0..4]`, one permutation. The only
/// callers are the three constructions of the SPEC table, with a compile-time fixed IV
/// (`IV_NULLIFIER`, `IV_MERKLE_NODE`) or a [`PoolTag`]; both are canonical by construction.
///
/// Round 3: the public, checked `hash_fixed(cap, a, b)` of round 2 was removed. It accepted any
/// canonical capacity, so a sponge IV reproduced a sponge digest and a fixed IV reproduced
/// another domain (verifier probe p07). Nothing in the SPEC needs a fixed mode with a
/// caller-chosen capacity; if a later WP does, it gets a new domain id and a named function.
pub(crate) fn fixed(cap: &[u64; 4], a: &Digest, b: &Digest) -> Digest {
    let mut s = [0u64; 12];
    s[0..4].copy_from_slice(&a.0);
    s[4..8].copy_from_slice(&b.0);
    s[8..12].copy_from_slice(cap);
    permute(&mut s);
    Digest::from_canonical([s[0], s[1], s[2], s[3]])
}

/// `N = F(IV(NULLIFIER, 8, FIXED), s, rho)`.
pub fn nullifier(secret: &Digest, rho: &Digest) -> Digest {
    fixed(&IV_NULLIFIER, secret, rho)
}

/// `C = F(pool_tag, N, r)`: the capacity carries the pool tag (DESIGN-V2 section 1).
///
/// The tag is a [`PoolTag`], which only [`pool_tag`] builds, so a fixed-mode IV (or any other
/// digest) cannot be passed as the capacity (verifier probe p08, round 2):
///
/// ```
/// use p01_poseidon2::hash::{commitment, pool_tag, Digest, PoolTag};
/// let tag: PoolTag = pool_tag(&[7u8; 32]);
/// let _c: Digest = commitment(&tag, &Digest::ZERO, &Digest::ZERO);
/// ```
///
/// ```compile_fail
/// use p01_poseidon2::hash::{commitment, Digest, DOMAIN_TAG};
/// // the limbs of IV(NULLIFIER, 8, FIXED): with them, commitment(s, rho) was nullifier(s, rho)
/// let tag = Digest::from_limbs([DOMAIN_TAG, 1, 8, 0]).unwrap();
/// let _c: Digest = commitment(&tag, &Digest::ZERO, &Digest::ZERO);
/// ```
pub fn commitment(pool_tag: &PoolTag, nullifier: &Digest, r: &Digest) -> Digest {
    fixed(&pool_tag.0 .0, nullifier, r)
}

/// A pool tag: the output of [`pool_tag`], its only constructor (verifier probe p08, round 3).
///
/// A tag is a POOL_TAG-domain sponge output, so it equals a fixed-mode IV only with a preimage of
/// the sponge; the type makes sure no other digest reaches the commitment capacity. The on-chain
/// side is separate: WP5/WP8 must pin the public `pool_tag` input of C7v2 to the tag stored for
/// the pool (see `SPEC.md`, "Constructions").
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct PoolTag(Digest);

impl PoolTag {
    /// The tag as a digest (for encoding it as a public input).
    pub const fn digest(&self) -> Digest {
        self.0
    }

    pub const fn limbs(&self) -> [u64; 4] {
        self.0 .0
    }
}

/// Pool tag: sponge over the 32-byte pool id split into 8 little-endian u32 limbs.
///
/// This is the only constructor of [`PoolTag`]: its field is private and it has no `From`,
/// no decoder and no `Default`.
///
/// ```compile_fail
/// use p01_poseidon2::hash::{Digest, PoolTag};
/// let _t = PoolTag(Digest::ZERO);
/// ```
///
/// ```compile_fail
/// use p01_poseidon2::hash::{Digest, PoolTag};
/// let _t: PoolTag = Digest::ZERO.into();
/// ```
///
/// ```compile_fail
/// use p01_poseidon2::hash::PoolTag;
/// let _t = PoolTag::default();
/// ```
pub fn pool_tag(pool_id: &[u8; 32]) -> PoolTag {
    let mut limbs = [0u64; 8];
    for (i, l) in limbs.iter_mut().enumerate() {
        let mut w = [0u8; 4];
        w.copy_from_slice(&pool_id[4 * i..4 * i + 4]);
        *l = u32::from_le_bytes(w) as u64;
    }
    match hash_elements(Domain::POOL_TAG, &limbs) {
        Ok(d) => PoolTag(d),
        Err(_) => unreachable!(), // u32 limbs are always canonical
    }
}

/// Padded sponge (rate 8, capacity 4): `m || 1 || 0*` to a multiple of 8, capacity
/// `IV(domain, len, SPONGE)`, add-absorb, one squeeze of 4 felts. No heap.
///
/// The IV comes from the checked table [`iv`], so a fixed-mode-only domain is refused before any
/// input is read (gate WP2+WP3, 2026-09-23: round 3 built it unchecked, and
/// `hash_elements(NULLIFIER, [1, 2, 3])` returned a sponge digest in the nullifier domain).
/// Errors, in this order: [`HashError::FixedOnlyDomain`], [`HashError::TooLong`], then
/// [`HashError::NonCanonical`] with the lowest offending index.
///
/// ```
/// use p01_poseidon2::hash::{hash_elements, Domain, HashError};
/// assert_eq!(hash_elements(Domain::NULLIFIER, &[1, 2, 3]), Err(HashError::FixedOnlyDomain));
/// assert_eq!(hash_elements(Domain::MERKLE_NODE, &[]), Err(HashError::FixedOnlyDomain));
/// assert!(hash_elements(Domain::GENERIC, &[1, 2, 3]).is_ok());
/// ```
pub fn hash_elements(domain: Domain, input: &[u64]) -> Result<Digest, HashError> {
    let len = input.len() as u64;
    let cap = match iv(domain, len, MODE_SPONGE) {
        Some(cap) => cap,
        None if domain.0 == Domain::NULLIFIER.0 || domain.0 == Domain::MERKLE_NODE.0 => {
            return Err(HashError::FixedOnlyDomain)
        }
        // every other `Domain` is a sponge domain, so `iv` refused the length (`len >= p`)
        None => return Err(HashError::TooLong),
    };
    if let Some(index) = input.iter().position(|&x| x >= P) {
        return Err(HashError::NonCanonical { index });
    }
    let mut s = [0u64; 12];
    s[8..12].copy_from_slice(&cap);
    // `chunks_exact`, not `as_chunks` (stable only since Rust 1.88): the SBF platform-tools
    // rustc used for the verifier program may be older.
    #[allow(clippy::chunks_exact_to_as_chunks)]
    let mut chunks = input.chunks_exact(RATE);
    for block in &mut chunks {
        for i in 0..RATE {
            s[i] = add(s[i], block[i]);
        }
        permute(&mut s);
    }
    // Final block: the remainder (0..=7 felts), then the pad felt 1, then zeros.
    let rem = chunks.remainder();
    let mut last = [0u64; RATE];
    last[..rem.len()].copy_from_slice(rem);
    last[rem.len()] = 1;
    for i in 0..RATE {
        s[i] = add(s[i], last[i]);
    }
    permute(&mut s);
    Ok(Digest::from_canonical([s[0], s[1], s[2], s[3]]))
}
