//! `p01-v2-wasm`: what the web client of Protocol 01 v2 runs in a Web Worker.
//!
//! - The VJS prover of `p01-vjs` (profile V61, F_p^4), with an OS CSPRNG
//!   (`crypto.getRandomValues` through getrandom): no API takes a mask, a
//!   salt or a seed from its caller.
//! - The native relation (`native::check`, `native::derive_public`), so the
//!   client refuses a witness outside the relation before it proves.
//! - The Poseidon2 note hashes of SPEC-DELTA-V2-VALUE 3 and 4 (and domain 265
//!   of SPEC-DELTA-SUBSCRIPTIONS 2.2), the Merkle node and the empty subtrees,
//!   so that the client computes commitments, nullifiers and local witnesses
//!   with the circuit's own code.
//! - The off-chain verifier and the statement digest (the relayer's
//!   pre-upload check and the VerifyFragment instruction data).
//!
//! Byte encodings (`codec.rs`): every felt is a u64 little-endian limb, a
//! digest is 4 limbs (32 bytes). Decoders refuse a non-canonical limb, never
//! reduce it.
//!
//! `allow(unsafe_code)` sites: `wipe` (run2: the OS source's buffer), the
//! module `seal` (A6: the zero-on-free allocator, the stack wipe), test allocators.
#![deny(unsafe_code)]

pub mod codec;

use codec::{decode_public, decode_witness, encode_public, felts_from, CodecError};
use p01_compact_v2::params::{ProfileV61, CIRCUIT_VJS};
use p01_compact_v2::prover::{prove, Csprng, ProverInput};
use p01_compact_v2::shape::{FixedArray, Shape};
use p01_compact_v2::statement::{digest_for_proof, PublicStatement};
use p01_compact_v2::verify::verify_proof;
use p01_compact_v2::Felt;
use p01_poseidon2::tree::ZEROS_V2;
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::native::{self, digest_felts, Public, Witness, D4, DEPTH};
use p01_vjs::trace::{build, Hooks};
use p01_vjs::VjsAir;
use wasm_bindgen::prelude::*;

/// The proving profiles this blob serves: V61 (F_p^4, q = 61) only. The codes
/// 48 (V48) and 36 (V36) of the F_p^3 shapes are refused: no verifier accepts
/// their proofs any more.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Profile {
    V61,
}

impl Profile {
    pub fn from_code(code: u8) -> Result<Profile, String> {
        match code {
            61 => Ok(Profile::V61),
            c => Err(format!("unknown profile {c}: 61 (V61); 48 and 36 (F_p^3) are retired")),
        }
    }
    pub fn proof_bytes(self) -> usize {
        match self {
            Profile::V61 => ProfileV61::PROOF_BYTES,
        }
    }
}

/// The OS CSPRNG (`getrandom`): felts by rejection sampling below p, never
/// `u64 % p`.
pub struct OsCsprng;

/// Felts per `getrandom` call in [`OsCsprng::fill_felts`]: 32 KiB of bytes.
const OS_FELTS_PER_CALL: usize = 4096;

impl Csprng for OsCsprng {
    /// Every felt is 8 fresh OS bytes read as a little-endian u64 and kept
    /// when below p; a value at or above p (probability (2^32 - 1) / 2^64)
    /// is replaced by another 8 fresh bytes, as many times as needed. The
    /// bytes of up to `OS_FELTS_PER_CALL` felts come from one call (lane
    /// prover, decision D13: one call per felt cost about 35,000 calls into
    /// JavaScript per proof); the source, the rule and so the distribution
    /// are those of one call per felt. The 32 KiB byte buffer is wiped before
    /// it is freed (`fill_felts_through`).
    fn fill_felts(&mut self, out: &mut [Felt]) {
        let mut buf = vec![0u8; 8 * out.len().min(OS_FELTS_PER_CALL)];
        fill_felts_through(out, &mut buf, &mut |b: &mut [u8]| getrandom::getrandom(b).expect("the platform CSPRNG"));
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        getrandom::getrandom(out).expect("the platform CSPRNG");
    }
}

/// [`OsCsprng::fill_felts`] from the byte source `source`, through `buf`: the
/// bytes of up to `OS_FELTS_PER_CALL` felts per call of `source` (`buf` holds
/// at least 8 bytes per felt of the first part), each 8-byte word kept when
/// below p and otherwise replaced by 8 more bytes from `source`. Before it
/// returns, `buf` and the 8-byte word are wiped ([`wipe`]): they held the
/// bytes of the prover's mask rows and randomizers, and the allocator would
/// otherwise hand them, unchanged, to the next allocation.
fn fill_felts_through(out: &mut [Felt], buf: &mut [u8], source: &mut impl FnMut(&mut [u8])) {
    let mut v = [0u8; 8];
    for part in out.chunks_mut(OS_FELTS_PER_CALL) {
        let bytes = &mut buf[..8 * part.len()];
        source(bytes);
        for (o, w) in part.iter_mut().zip(bytes.chunks_exact(8)) {
            v.copy_from_slice(w);
            *o = match Felt::from_canonical(u64::from_le_bytes(v)) {
                Some(x) => x,
                None => loop {
                    source(&mut v);
                    if let Some(x) = Felt::from_canonical(u64::from_le_bytes(v)) {
                        break x;
                    }
                },
            };
        }
    }
    wipe(buf);
    wipe(&mut v);
}

/// Zeros over `buf` that the optimizer keeps: one volatile write per byte,
/// then a compiler fence, so the writes are neither removed as dead stores
/// before a free nor moved after later code. The zeroize crate is not in
/// this crate's lockfile, and no dependency is added for these lines.
#[allow(unsafe_code)]
fn wipe(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        // SAFETY: `b` is a valid, aligned and exclusive reference to one byte.
        unsafe { core::ptr::write_volatile(b, 0) };
    }
    core::sync::atomic::compiler_fence(core::sync::atomic::Ordering::SeqCst);
}

fn key32(b: &[u8], what: &str) -> Result<[u8; 32], String> {
    b.try_into().map_err(|_| format!("{what} must be 32 bytes, got {}", b.len()))
}

fn statement<S: Shape>(p: &Public) -> PublicStatement<S> {
    let limbs = p.to_limbs();
    let mut l = <S::PiLimbs as FixedArray<u64>>::filled(0);
    l.as_mut().copy_from_slice(&limbs);
    PublicStatement::new(CIRCUIT_VJS, l)
}

fn prove_shape<S: Shape>(w: &Witness, p: &Public, deployment: &[u8; 32], submitter: &[u8; 32], rng: &mut impl Csprng) -> Result<Vec<u8>, String>
where
    VjsAir<S>: p01_compact_v2::prover::AirProver<Shape = S>,
{
    let built = build(w, p, &mut Hooks::default());
    if built.public != *p {
        return Err("the trace's nf, cm or root differ from the statement".into());
    }
    let st = statement::<S>(p);
    let input = ProverInput { trace: &built.trace, public_inputs: &st, deployment, submitter };
    prove::<VjsAir<S>, H, _>(&input, rng).map_err(|e| format!("prove: {e:?}"))
}

/// Prove a VJS. Refuses a witness outside the relation (native C1 to C12)
/// before any proving work, with the name of the first failed clause.
pub fn prove_vjs_with(
    witness: &[u8],
    public: &[u8],
    deployment: &[u8],
    submitter: &[u8],
    profile: u8,
    rng: &mut impl Csprng,
) -> Result<Vec<u8>, String> {
    let profile = Profile::from_code(profile)?;
    let w = decode_witness(witness).map_err(|e| e.to_string())?;
    let p = decode_public(public).map_err(|e| e.to_string())?;
    let deployment = key32(deployment, "deployment")?;
    let submitter = key32(submitter, "submitter")?;
    native::check(&w, &p).map_err(|v| format!("witness outside the relation: {v:?}"))?;
    match profile {
        Profile::V61 => prove_shape::<ProfileV61>(&w, &p, &deployment, &submitter, rng),
    }
}

pub fn verify_vjs_bytes(proof: &[u8], public: &[u8], deployment: &[u8], submitter: &[u8], profile: u8) -> Result<(), String> {
    let profile = Profile::from_code(profile)?;
    let p = decode_public(public).map_err(|e| e.to_string())?;
    let deployment = key32(deployment, "deployment")?;
    let submitter = key32(submitter, "submitter")?;
    let r = match profile {
        Profile::V61 => verify_proof::<VjsAir<ProfileV61>, H>(proof, &statement::<ProfileV61>(&p), &deployment, &submitter),
    };
    r.map(|_| ()).map_err(|e| format!("{e:?}"))
}

pub fn digest_vjs_bytes(proof: &[u8], public: &[u8], deployment: &[u8], submitter: &[u8], profile: u8) -> Result<[u8; 32], String> {
    let profile = Profile::from_code(profile)?;
    let p = decode_public(public).map_err(|e| e.to_string())?;
    let deployment = key32(deployment, "deployment")?;
    let submitter = key32(submitter, "submitter")?;
    let r = match profile {
        Profile::V61 => digest_for_proof::<ProfileV61, H>(proof, &statement::<ProfileV61>(&p), &deployment, &submitter),
    };
    r.map_err(|e| format!("{e:?}"))
}

fn js(e: impl core::fmt::Display) -> JsError {
    JsError::new(&e.to_string())
}

fn d4(b: &[u8], what: &str) -> Result<D4, JsError> {
    let v = felts_from(b).map_err(js)?;
    v.try_into().map_err(|_| JsError::new(&format!("{what} must be 4 felts (32 bytes)")))
}

fn fixed<const N: usize>(b: &[u8], what: &str) -> Result<[Felt; N], JsError> {
    let v = felts_from(b).map_err(js)?;
    v.try_into().map_err(|_| JsError::new(&format!("{what} must be {N} felts ({} bytes)", 8 * N)))
}

fn felt(v: u64, what: &str) -> Result<Felt, JsError> {
    Felt::from_canonical(v).ok_or_else(|| JsError::new(&format!("{what} is not a canonical felt")))
}

fn out4(d: &D4) -> Vec<u8> {
    d.iter().flat_map(|x| x.as_u64().to_le_bytes()).collect()
}

// ---- wasm-bindgen surface ----------------------------------------------------

// What the blob wipes (A6): every export below that takes the caller's data
// runs its work through `seal::sealed`, and the heap zeroes what it frees.
// Declared here, below the code the threaded crate uses, so that code keeps
// its line numbers (they are in the threaded blob's panic locations).
pub mod seal;

/// The blob's interface version (the TS loader refuses another).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn v2_abi_version() -> u32 {
    1
}

/// Prove a VJS: witness (`codec::WITNESS_BYTES`), statement (40 felts, 320
/// bytes), deployment and submitter (32 bytes each), profile 61.
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn vjs_prove(witness: &[u8], public: &[u8], deployment: &[u8], submitter: &[u8], profile: u8) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| {
        let r = prove_vjs_with(witness, public, deployment, submitter, profile, &mut OsCsprng);
        seal::os_scratch();
        r
    })
    .map_err(js)
}

/// The statement with nf, cm and root derived from the witness; every other
/// field is `base`'s.
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn vjs_derive_public(witness: &[u8], base: &[u8]) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| {
        let w = decode_witness(witness).map_err(js)?;
        let p = decode_public(base).map_err(js)?;
        Ok(encode_public(&native::derive_public(&w, &p)))
    })
}

/// "" when the witness and statement satisfy C1 to C12, else the first failed clause.
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn vjs_check(witness: &[u8], public: &[u8]) -> Result<String, JsError> {
    seal::sealed(|| {
        let w = decode_witness(witness).map_err(js)?;
        let p = decode_public(public).map_err(js)?;
        Ok(match native::check(&w, &p) {
            Ok(()) => String::new(),
            Err(v) => format!("{v:?}"),
        })
    })
}

/// Off-chain verification of a whole proof (every fragment and phase 2).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn vjs_verify(proof: &[u8], public: &[u8], deployment: &[u8], submitter: &[u8], profile: u8) -> Result<bool, JsError> {
    match verify_vjs_bytes(proof, public, deployment, submitter, profile) {
        Ok(()) => Ok(true),
        Err(e) if e.starts_with("unknown profile") || e.contains("must be") || e.starts_with("non-canonical") => Err(js(e)),
        Err(_) => Ok(false),
    }
}

/// The statement digest of a proof (its header salt): VerifyFragment's data.
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn vjs_digest(proof: &[u8], public: &[u8], deployment: &[u8], submitter: &[u8], profile: u8) -> Result<Vec<u8>, JsError> {
    digest_vjs_bytes(proof, public, deployment, submitter, profile).map(|d| d.to_vec()).map_err(js)
}

/// Proof length of a profile (230,144 for V61).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn vjs_proof_bytes(profile: u8) -> Result<u32, JsError> {
    Ok(Profile::from_code(profile).map_err(js)?.proof_bytes() as u32)
}

/// nk = S_257(sk).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_nk(sk: &[u8]) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| Ok(out4(&native::nk(&d4(sk, "sk")?))))
}

/// T1 = S_258(nk ‖ d ‖ beta).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_owner(nk: &[u8], d: u64, beta: &[u8]) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| Ok(out4(&native::owner(&d4(nk, "nk")?, felt(d, "d")?, &fixed::<12>(beta, "beta")?))))
}

/// S_260(pk ‖ o_ref ‖ t_exp): owner of an address-bound claim note.
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_claim_owner(pk: &[u8], o_ref: &[u8], t_exp: u64) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| Ok(out4(&native::claim_owner(&fixed::<5>(pk, "pk")?, &d4(o_ref, "o_ref")?, felt(t_exp, "t_exp")?))))
}

/// S_265(o_S ‖ 0 ‖ o_M ‖ t_due): owner of a monthly envelope.
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_env_owner(o_s: &[u8], o_m: &[u8], t_due: u64) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| Ok(out4(&native::env_owner(&d4(o_s, "o_S")?, &d4(o_m, "o_M")?, felt(t_due, "t_due")?))))
}

/// X = S_261(o ‖ psi ‖ r).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_note_x(o: &[u8], psi: &[u8], r: &[u8]) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| Ok(out4(&native::note_x(&d4(o, "o")?, &fixed::<8>(psi, "psi")?, &fixed::<8>(r, "r")?))))
}

/// L = S_262(v ‖ a ‖ tag ‖ rho ‖ X ‖ s).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_leaf(v: u64, a: u64, tag: u64, rho: &[u8], x: &[u8], s: &[u8]) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| Ok(out4(&native::leaf(felt(v, "v")?, felt(a, "a")?, felt(tag, "tag")?, &d4(rho, "rho")?, &d4(x, "X")?, &fixed::<8>(s, "s")?))))
}

/// nf of a Styx-key note: S_263(nk ‖ beta ‖ rho ‖ psi ‖ idx ‖ g ‖ era).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_nf_styx(nk: &[u8], beta: &[u8], rho: &[u8], psi: &[u8], idx: u64, g: u64, era: u64) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| {
        Ok(out4(&native::nf_styx(
            &d4(nk, "nk")?,
            &fixed::<12>(beta, "beta")?,
            &d4(rho, "rho")?,
            &fixed::<8>(psi, "psi")?,
            felt(idx, "idx")?,
            felt(g, "g")?,
            felt(era, "era")?,
        )))
    })
}

/// nf of an address-bound note or an envelope: S_264(L ‖ 0^12 ‖ rho ‖ psi ‖ idx ‖ g ‖ era).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_nf_claim(l: &[u8], rho: &[u8], psi: &[u8], idx: u64, g: u64, era: u64) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| {
        Ok(out4(&native::nf_claim(
            &d4(l, "L")?,
            &d4(rho, "rho")?,
            &fixed::<8>(psi, "psi")?,
            felt(idx, "idx")?,
            felt(g, "g")?,
            felt(era, "era")?,
        )))
    })
}

/// A Merkle node: compress(left, right).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_node(left: &[u8], right: &[u8]) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| Ok(out4(&native::node(&d4(left, "left")?, &d4(right, "right")?))))
}

/// Many Merkle nodes at once: `pairs` is n × 64 bytes (left ‖ right), the
/// result n × 32 bytes. One call per tree level keeps the boundary cost low.
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_nodes(pairs: &[u8]) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| {
        if pairs.len() % 64 != 0 {
            return Err(JsError::new("pairs must be a multiple of 64 bytes"));
        }
        let mut out = Vec::with_capacity(pairs.len() / 2);
        for p in pairs.chunks_exact(64) {
            out.extend_from_slice(&out4(&native::node(&d4(&p[..32], "left")?, &d4(&p[32..], "right")?)));
        }
        Ok(out)
    })
}

/// The empty subtree roots ZEROS_V2[0..=22], 23 × 32 bytes.
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_zeros() -> Vec<u8> {
    ZEROS_V2.iter().flat_map(|z| out4(&digest_felts(z))).collect()
}

/// The root from a leaf, its position and 22 siblings (704 bytes).
#[cfg_attr(not(feature = "lib-only"), wasm_bindgen)]
pub fn p2_merkle_root(leaf: &[u8], idx: u32, siblings: &[u8]) -> Result<Vec<u8>, JsError> {
    seal::sealed(|| {
        if siblings.len() != DEPTH * 32 {
            return Err(JsError::new("siblings must be 22 × 32 bytes"));
        }
        let mut s = [[Felt::ZERO; 4]; DEPTH];
        for (l, c) in siblings.chunks_exact(32).enumerate() {
            s[l] = d4(c, "sibling")?;
        }
        Ok(out4(&native::merkle_root(&d4(leaf, "leaf")?, idx, &s)))
    })
}

impl core::fmt::Display for CodecError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            CodecError::Length { what, expected, got } => write!(f, "{what} must be {expected} bytes, got {got}"),
            CodecError::NonCanonical { offset } => write!(f, "non-canonical felt at byte {offset}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A deterministic byte stream: word i (8 bytes, little-endian) is
    /// u64::MAX, which is at or above p, when i % 5 == 3, and 2^32 + i
    /// otherwise; `taken` counts the words handed out.
    struct Words {
        taken: u64,
    }

    impl Words {
        fn word(i: u64) -> u64 {
            if i % 5 == 3 {
                u64::MAX
            } else {
                (1 << 32) + i
            }
        }
        fn fill(&mut self, out: &mut [u8]) {
            assert_eq!(out.len() % 8, 0);
            for w in out.chunks_exact_mut(8) {
                w.copy_from_slice(&Self::word(self.taken).to_le_bytes());
                self.taken += 1;
            }
        }
    }

    /// The felts the rule gives on that stream, written out on its own: each
    /// part's words first, then one replacement word per rejected word, in
    /// order, after the part's words.
    fn expected(len: usize) -> (Vec<Felt>, u64) {
        let mut out = Vec::with_capacity(len);
        let mut next = 0u64;
        let mut left = len;
        while left > 0 {
            let part = left.min(OS_FELTS_PER_CALL);
            let first = next;
            next += part as u64;
            for i in first..first + part as u64 {
                let mut w = Words::word(i);
                while w >= p01_compact_v2::MODULUS {
                    w = Words::word(next);
                    next += 1;
                }
                out.push(Felt::from_canonical(w).unwrap());
            }
            left -= part;
        }
        (out, next)
    }

    #[test]
    fn the_os_source_keeps_its_rule_and_wipes_its_buffer() {
        for len in [1usize, 7, 4_096, 4_097, 8_197] {
            let mut buf = vec![0u8; 8 * len.min(OS_FELTS_PER_CALL)];
            let mut out = vec![Felt::ZERO; len];
            let mut words = Words { taken: 0 };
            fill_felts_through(&mut out, &mut buf, &mut |b: &mut [u8]| words.fill(b));
            let (want, taken) = expected(len);
            assert_eq!(out, want, "len {len}: the felts of the rule");
            assert_eq!(words.taken, taken, "len {len}: the words drawn");
            assert!(buf.iter().all(|&b| b == 0), "len {len}: the byte buffer is wiped");
        }
    }

    #[test]
    fn wipe_zeroes_every_byte() {
        for len in [1usize, 7, 32_768] {
            // No zero byte before the wipe, so a byte it misses shows.
            let mut b: Vec<u8> = (1..=255u8).cycle().take(len).collect();
            wipe(&mut b);
            assert!(b.iter().all(|&x| x == 0), "{len} bytes");
        }
        wipe(&mut []);
    }

    /// This test binary's global allocator: while a thread watches a block
    /// size, every block of that size freed on that thread is counted, and
    /// counted again when it still holds a non-zero byte as it is freed. It
    /// sees what the optimizer left of the wipe in the build under test: plain
    /// stores right before a free are dead stores it may delete, volatile
    /// writes are not.
    #[allow(unsafe_code)]
    mod freed {
        use std::alloc::{GlobalAlloc, Layout, System};
        use std::cell::Cell;

        thread_local! {
            static WATCH: Cell<usize> = const { Cell::new(0) };
            static SEEN: Cell<usize> = const { Cell::new(0) };
            static DIRTY: Cell<usize> = const { Cell::new(0) };
        }

        pub struct Checking;

        // SAFETY: every call goes to the system allocator unchanged; `dealloc`
        // reads the block it is handed, valid for `l.size()` bytes until it is
        // passed on, and the thread-locals neither allocate nor drop.
        unsafe impl GlobalAlloc for Checking {
            unsafe fn alloc(&self, l: Layout) -> *mut u8 {
                unsafe { System.alloc(l) }
            }
            unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
                let watched = WATCH.try_with(|w| w.get()).unwrap_or(0);
                if watched != 0 && l.size() == watched {
                    let dirty = unsafe { core::slice::from_raw_parts(p, l.size()) }.iter().any(|&b| b != 0);
                    let _ = SEEN.try_with(|s| s.set(s.get() + 1));
                    if dirty {
                        let _ = DIRTY.try_with(|d| d.set(d.get() + 1));
                    }
                }
                unsafe { System.dealloc(p, l) }
            }
        }

        #[global_allocator]
        static CHECKING: Checking = Checking;

        /// Watch the blocks of `size` bytes freed on this thread from now on.
        pub fn watch(size: usize) {
            WATCH.with(|w| w.set(size));
            SEEN.with(|s| s.set(0));
            DIRTY.with(|d| d.set(0));
        }

        /// Stop watching: (blocks of that size freed, of which non-zero when freed).
        pub fn stop() -> (usize, usize) {
            WATCH.with(|w| w.set(0));
            (SEEN.with(|s| s.get()), DIRTY.with(|d| d.get()))
        }
    }

    #[test]
    fn the_os_source_frees_its_buffer_wiped() {
        // 4,095 felts: one byte buffer of 8 x 4,095 = 32,760 bytes, a size
        // nothing else frees on this thread meanwhile.
        let mut out = vec![Felt::ZERO; 4_095];
        let mut os = OsCsprng;
        freed::watch(8 * 4_095);
        os.fill_felts(&mut out);
        let (seen, dirty) = freed::stop();
        assert_eq!(seen, 1, "the byte buffer is freed once");
        assert_eq!(dirty, 0, "and holds only zeros when it is freed");
        assert!(out.iter().any(|f| !f.is_zero()), "felts were drawn");
    }
}
