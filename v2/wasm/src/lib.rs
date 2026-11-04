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
#![forbid(unsafe_code)]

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
    /// are those of one call per felt.
    fn fill_felts(&mut self, out: &mut [Felt]) {
        let mut buf = vec![0u8; 8 * out.len().min(OS_FELTS_PER_CALL)];
        for part in out.chunks_mut(OS_FELTS_PER_CALL) {
            let bytes = &mut buf[..8 * part.len()];
            getrandom::getrandom(bytes).expect("the platform CSPRNG");
            for (o, w) in part.iter_mut().zip(bytes.chunks_exact(8)) {
                let mut v = [0u8; 8];
                v.copy_from_slice(w);
                *o = match Felt::from_canonical(u64::from_le_bytes(v)) {
                    Some(x) => x,
                    None => loop {
                        getrandom::getrandom(&mut v).expect("the platform CSPRNG");
                        if let Some(x) = Felt::from_canonical(u64::from_le_bytes(v)) {
                            break x;
                        }
                    },
                };
            }
        }
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        getrandom::getrandom(out).expect("the platform CSPRNG");
    }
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

/// The blob's interface version (the TS loader refuses another).
#[wasm_bindgen]
pub fn v2_abi_version() -> u32 {
    1
}

/// Prove a VJS: witness (`codec::WITNESS_BYTES`), statement (40 felts, 320
/// bytes), deployment and submitter (32 bytes each), profile 61.
#[wasm_bindgen]
pub fn vjs_prove(witness: &[u8], public: &[u8], deployment: &[u8], submitter: &[u8], profile: u8) -> Result<Vec<u8>, JsError> {
    prove_vjs_with(witness, public, deployment, submitter, profile, &mut OsCsprng).map_err(js)
}

/// The statement with nf, cm and root derived from the witness; every other
/// field is `base`'s.
#[wasm_bindgen]
pub fn vjs_derive_public(witness: &[u8], base: &[u8]) -> Result<Vec<u8>, JsError> {
    let w = decode_witness(witness).map_err(js)?;
    let p = decode_public(base).map_err(js)?;
    Ok(encode_public(&native::derive_public(&w, &p)))
}

/// "" when the witness and statement satisfy C1 to C12, else the first failed clause.
#[wasm_bindgen]
pub fn vjs_check(witness: &[u8], public: &[u8]) -> Result<String, JsError> {
    let w = decode_witness(witness).map_err(js)?;
    let p = decode_public(public).map_err(js)?;
    Ok(match native::check(&w, &p) {
        Ok(()) => String::new(),
        Err(v) => format!("{v:?}"),
    })
}

/// Off-chain verification of a whole proof (every fragment and phase 2).
#[wasm_bindgen]
pub fn vjs_verify(proof: &[u8], public: &[u8], deployment: &[u8], submitter: &[u8], profile: u8) -> Result<bool, JsError> {
    match verify_vjs_bytes(proof, public, deployment, submitter, profile) {
        Ok(()) => Ok(true),
        Err(e) if e.starts_with("unknown profile") || e.contains("must be") || e.starts_with("non-canonical") => Err(js(e)),
        Err(_) => Ok(false),
    }
}

/// The statement digest of a proof (its header salt): VerifyFragment's data.
#[wasm_bindgen]
pub fn vjs_digest(proof: &[u8], public: &[u8], deployment: &[u8], submitter: &[u8], profile: u8) -> Result<Vec<u8>, JsError> {
    digest_vjs_bytes(proof, public, deployment, submitter, profile).map(|d| d.to_vec()).map_err(js)
}

/// Proof length of a profile (230,144 for V61).
#[wasm_bindgen]
pub fn vjs_proof_bytes(profile: u8) -> Result<u32, JsError> {
    Ok(Profile::from_code(profile).map_err(js)?.proof_bytes() as u32)
}

/// nk = S_257(sk).
#[wasm_bindgen]
pub fn p2_nk(sk: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(out4(&native::nk(&d4(sk, "sk")?)))
}

/// T1 = S_258(nk ‖ d ‖ beta).
#[wasm_bindgen]
pub fn p2_owner(nk: &[u8], d: u64, beta: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(out4(&native::owner(&d4(nk, "nk")?, felt(d, "d")?, &fixed::<12>(beta, "beta")?)))
}

/// S_260(pk ‖ o_ref ‖ t_exp): owner of an address-bound claim note.
#[wasm_bindgen]
pub fn p2_claim_owner(pk: &[u8], o_ref: &[u8], t_exp: u64) -> Result<Vec<u8>, JsError> {
    Ok(out4(&native::claim_owner(&fixed::<5>(pk, "pk")?, &d4(o_ref, "o_ref")?, felt(t_exp, "t_exp")?)))
}

/// S_265(o_S ‖ 0 ‖ o_M ‖ t_due): owner of a monthly envelope.
#[wasm_bindgen]
pub fn p2_env_owner(o_s: &[u8], o_m: &[u8], t_due: u64) -> Result<Vec<u8>, JsError> {
    Ok(out4(&native::env_owner(&d4(o_s, "o_S")?, &d4(o_m, "o_M")?, felt(t_due, "t_due")?)))
}

/// X = S_261(o ‖ psi ‖ r).
#[wasm_bindgen]
pub fn p2_note_x(o: &[u8], psi: &[u8], r: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(out4(&native::note_x(&d4(o, "o")?, &fixed::<8>(psi, "psi")?, &fixed::<8>(r, "r")?)))
}

/// L = S_262(v ‖ a ‖ tag ‖ rho ‖ X ‖ s).
#[wasm_bindgen]
pub fn p2_leaf(v: u64, a: u64, tag: u64, rho: &[u8], x: &[u8], s: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(out4(&native::leaf(felt(v, "v")?, felt(a, "a")?, felt(tag, "tag")?, &d4(rho, "rho")?, &d4(x, "X")?, &fixed::<8>(s, "s")?)))
}

/// nf of a Styx-key note: S_263(nk ‖ beta ‖ rho ‖ psi ‖ idx ‖ g ‖ era).
#[wasm_bindgen]
pub fn p2_nf_styx(nk: &[u8], beta: &[u8], rho: &[u8], psi: &[u8], idx: u64, g: u64, era: u64) -> Result<Vec<u8>, JsError> {
    Ok(out4(&native::nf_styx(
        &d4(nk, "nk")?,
        &fixed::<12>(beta, "beta")?,
        &d4(rho, "rho")?,
        &fixed::<8>(psi, "psi")?,
        felt(idx, "idx")?,
        felt(g, "g")?,
        felt(era, "era")?,
    )))
}

/// nf of an address-bound note or an envelope: S_264(L ‖ 0^12 ‖ rho ‖ psi ‖ idx ‖ g ‖ era).
#[wasm_bindgen]
pub fn p2_nf_claim(l: &[u8], rho: &[u8], psi: &[u8], idx: u64, g: u64, era: u64) -> Result<Vec<u8>, JsError> {
    Ok(out4(&native::nf_claim(
        &d4(l, "L")?,
        &d4(rho, "rho")?,
        &fixed::<8>(psi, "psi")?,
        felt(idx, "idx")?,
        felt(g, "g")?,
        felt(era, "era")?,
    )))
}

/// A Merkle node: compress(left, right).
#[wasm_bindgen]
pub fn p2_node(left: &[u8], right: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(out4(&native::node(&d4(left, "left")?, &d4(right, "right")?)))
}

/// Many Merkle nodes at once: `pairs` is n × 64 bytes (left ‖ right), the
/// result n × 32 bytes. One call per tree level keeps the boundary cost low.
#[wasm_bindgen]
pub fn p2_nodes(pairs: &[u8]) -> Result<Vec<u8>, JsError> {
    if pairs.len() % 64 != 0 {
        return Err(JsError::new("pairs must be a multiple of 64 bytes"));
    }
    let mut out = Vec::with_capacity(pairs.len() / 2);
    for p in pairs.chunks_exact(64) {
        out.extend_from_slice(&out4(&native::node(&d4(&p[..32], "left")?, &d4(&p[32..], "right")?)));
    }
    Ok(out)
}

/// The empty subtree roots ZEROS_V2[0..=22], 23 × 32 bytes.
#[wasm_bindgen]
pub fn p2_zeros() -> Vec<u8> {
    ZEROS_V2.iter().flat_map(|z| out4(&digest_felts(z))).collect()
}

/// The root from a leaf, its position and 22 siblings (704 bytes).
#[wasm_bindgen]
pub fn p2_merkle_root(leaf: &[u8], idx: u32, siblings: &[u8]) -> Result<Vec<u8>, JsError> {
    if siblings.len() != DEPTH * 32 {
        return Err(JsError::new("siblings must be 22 × 32 bytes"));
    }
    let mut s = [[Felt::ZERO; 4]; DEPTH];
    for (l, c) in siblings.chunks_exact(32).enumerate() {
        s[l] = d4(c, "sibling")?;
    }
    Ok(out4(&native::merkle_root(&d4(leaf, "leaf")?, idx, &s)))
}

impl core::fmt::Display for CodecError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            CodecError::Length { what, expected, got } => write!(f, "{what} must be {expected} bytes, got {got}"),
            CodecError::NonCanonical { offset } => write!(f, "non-canonical felt at byte {offset}"),
        }
    }
}
