//! Shared fixtures for the end-to-end tests (feature `test-air`): public
//! inputs of both shapes, the test AIR's witness rows, honest proofs cached
//! per process so each test binary proves as little as it needs, and a
//! deterministic source whose draws a test can rewrite by index.
#![allow(dead_code)]

use core::ops::Range;
use std::sync::OnceLock;

use p01_compact_v2::params::{
    CIRCUIT_INSERT, CIRCUIT_SPEND, CONSTRAINED_COLUMNS, MASK_COLUMNS, QUOTIENT_RANDOMIZER_LEN, QUOTIENT_SEGMENTS,
    TRACE_LEN,
};
use p01_compact_v2::prover::{prove, Csprng, ProverInput, Trace};
use p01_compact_v2::statement::{digest_for_proof, PublicInputs};
use p01_compact_v2::test_air::{build_trace, HashDrbg, TestInsertAir, TestSpendAir, TEST_WITNESS_ROWS};
use p01_compact_v2::{Error, Felt};
use p01_poseidon2::hash::Digest;
use p01_transcript_v2::Sha2Backend as H;

pub const DEPLOYMENT: [u8; 32] = [0xD5; 32];
pub const SUBMITTER: [u8; 32] = [0x5B; 32];

pub fn seed(tag: &str, n: u64) -> [u8; 32] {
    use p01_transcript_v2::Sha256;
    H::hashv(&[b"compact-v2 tests", tag.as_bytes(), &n.to_le_bytes()])
}

/// A canonical Poseidon2-shaped digest derived from a label.
pub fn digest(tag: &str, n: u64) -> Digest {
    let s = seed(tag, n);
    let limbs: [u64; 4] = core::array::from_fn(|i| {
        let mut w = [0u8; 8];
        w.copy_from_slice(&s[8 * i..8 * i + 8]);
        u64::from_le_bytes(w) >> 1 // < 2^63 < p: canonical
    });
    Digest::from_limbs(limbs).expect("limbs below 2^63 are canonical")
}

pub fn spend_pi(n: u64) -> PublicInputs {
    PublicInputs::Spend {
        nullifier: digest("nullifier", n),
        root: digest("root", n),
        pool_tag: digest("pool_tag", n),
        bind: digest("bind", n),
    }
}

pub fn insert_pi(n: u64) -> PublicInputs {
    PublicInputs::Insert {
        commitment: digest("commitment", n),
        old_root: digest("old_root", n),
        new_root: digest("new_root", n),
        leaf_index: 1_000 + n as u32,
    }
}

/// The secret part of row 0 for a witness of `npi` public inputs.
pub fn secret(npi: usize, n: u64) -> Vec<Felt> {
    let mut rng = HashDrbg::new(seed("secret", n));
    let mut out = vec![Felt::ZERO; CONSTRAINED_COLUMNS - npi];
    rng.fill_felts(&mut out);
    out
}

/// The witness rows of spend witness `n` (the prover draws the mask rows).
pub fn spend_trace(n: u64) -> Trace {
    build_trace::<CIRCUIT_SPEND>(&spend_pi(n), &secret(16, n)).expect("spend witness")
}

pub fn insert_trace(n: u64) -> Trace {
    build_trace::<CIRCUIT_INSERT>(&insert_pi(n), &secret(13, n)).expect("insert witness")
}

/// The deterministic source of spend proof (`n`, `run`).
pub fn spend_rng(n: u64, run: u64) -> HashDrbg {
    HashDrbg::new(seed("spend-run", n * 1_000 + run))
}

/// A spend proof of witness `n` from any source of randomness.
pub fn prove_spend_with<R: Csprng>(n: u64, rng: &mut R) -> Result<Vec<u8>, Error> {
    let trace = spend_trace(n);
    let pi = spend_pi(n);
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    prove::<TestSpendAir, H, _>(&input, rng)
}

/// An honest spend proof of witness `n`, drawing all randomness from the
/// deterministic source seeded by (`n`, `run`).
pub fn prove_spend(n: u64, run: u64) -> Result<Vec<u8>, Error> {
    prove_spend_with(n, &mut spend_rng(n, run))
}

pub fn prove_insert(n: u64, run: u64) -> Result<Vec<u8>, Error> {
    let mut rng = HashDrbg::new(seed("insert-run", n * 1_000 + run));
    let trace = insert_trace(n);
    let pi = insert_pi(n);
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    prove::<TestInsertAir, H, _>(&input, &mut rng)
}

/// One honest spend proof per test process (witness 1, run 0).
pub fn spend_proof() -> &'static [u8] {
    static P: OnceLock<Vec<u8>> = OnceLock::new();
    P.get_or_init(|| prove_spend(1, 0).expect("honest spend proof"))
}

/// One honest insert proof per test process (witness 2, run 0).
pub fn insert_proof() -> &'static [u8] {
    static P: OnceLock<Vec<u8>> = OnceLock::new();
    P.get_or_init(|| prove_insert(2, 0).expect("honest insert proof"))
}

pub fn spend_digest(proof: &[u8]) -> [u8; 32] {
    digest_for_proof::<H>(proof, &spend_pi(1), &DEPLOYMENT, &SUBMITTER).expect("digest")
}

// ---- the felts `prove` draws, in the documented order (SPEC §6.4 step 2) ----
// Counted from felt 0, the earliest felt `prove` draws (the statement salt
// before it is bytes). For the test AIR: 31 columns × 150 mask rows, column by column;
// then R's 3 columns of 1,024 rows; then t_1..t_7, 73 coefficients of 3 felts
// each. The leaf-salt seed (bytes) follows.

/// Mask rows of the test AIR's constrained columns: column c's are
/// c·150 .. (c + 1)·150.
pub const MASK_ROW_DRAWS: Range<usize> = 0..CONSTRAINED_COLUMNS * (TRACE_LEN - TEST_WITNESS_ROWS);
/// The three coordinate columns of R.
pub const R_DRAWS: Range<usize> = MASK_ROW_DRAWS.end..MASK_ROW_DRAWS.end + MASK_COLUMNS * TRACE_LEN;
/// The chunk randomizers: t_(i+1) coefficient e, coordinate k is
/// T_DRAWS.start + 3·(73·i + e) + k.
pub const T_DRAWS: Range<usize> = R_DRAWS.end..R_DRAWS.end + 3 * (QUOTIENT_SEGMENTS - 1) * QUOTIENT_RANDOMIZER_LEN;

/// A deterministic source whose felt draw number i (counted from its
/// creation) is replaced by `f(i, v)` when i is in `range`. Every draw still
/// comes from the inner source, bytes included, so the draws after the range
/// are exactly those of the plain source. TESTS ONLY.
pub struct Rewrite<F: FnMut(usize, Felt) -> Felt> {
    inner: HashDrbg,
    range: Range<usize>,
    f: F,
    seen: usize,
}

impl<F: FnMut(usize, Felt) -> Felt> Rewrite<F> {
    pub fn new(inner: HashDrbg, range: Range<usize>, f: F) -> Self {
        Rewrite { inner, range, f, seen: 0 }
    }
    /// Felts drawn so far.
    pub fn felts_drawn(&self) -> usize {
        self.seen
    }
}

impl<F: FnMut(usize, Felt) -> Felt> Csprng for Rewrite<F> {
    fn fill_felts(&mut self, out: &mut [Felt]) {
        self.inner.fill_felts(out);
        for v in out.iter_mut() {
            if self.range.contains(&self.seen) {
                *v = (self.f)(self.seen, *v);
            }
            self.seen += 1;
        }
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        self.inner.fill_bytes(out);
    }
}
