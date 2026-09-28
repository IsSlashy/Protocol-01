//! Shared fixtures for the end-to-end tests (feature `test-air`), for each
//! proof shape: statements, the test AIR's witness rows, honest proofs cached
//! per process so each test binary proves as little as it needs, and a
//! deterministic source whose draws a test can rewrite by index.
//!
//! Profile R's statements, witnesses and seeds are the committed WP4 ones, so
//! its proofs are byte for byte WP4's (`tests/profile_r_bytes.rs`).
#![allow(dead_code)]

use core::ops::Range;
use std::sync::OnceLock;

use crate::each_shape::Expect;
use p01_compact_v2::params::{
    ProfileR, ProfileV36, ProfileV48, CIRCUIT_INSERT, CIRCUIT_SPEND, CIRCUIT_VJS, MASK_COLUMNS,
    QUOTIENT_SEGMENTS,
};
use p01_compact_v2::air::AirV2;
use p01_compact_v2::prover::{prove, AirProver, Csprng, ProverInput, Trace};
use p01_compact_v2::statement::{digest_for_proof, PublicInputs, PublicStatement};
use p01_compact_v2::shape::FixedArray;
use p01_compact_v2::test_air::{
    build_trace, test_num_pi, HashDrbg, TestAir, TestInsertAir, TestSpendAir, TEST_CIRCUIT_ALT,
};
use p01_compact_v2::{Error, Felt, Shape};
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

/// Profile R: the spend statement of witness `n`.
pub fn spend_pi(n: u64) -> PublicInputs {
    PublicInputs::Spend {
        nullifier: digest("nullifier", n),
        root: digest("root", n),
        pool_tag: digest("pool_tag", n),
        bind: digest("bind", n),
    }
}

/// Profile R: the insert statement of witness `n`.
pub fn insert_pi(n: u64) -> PublicInputs {
    PublicInputs::Insert {
        commitment: digest("commitment", n),
        old_root: digest("old_root", n),
        new_root: digest("new_root", n),
        leaf_index: 1_000 + n as u32,
    }
}

/// `len` canonical limbs derived from a label (below 2^63), for statements
/// given by their limbs.
pub fn limbs(tag: &str, n: u64, len: usize) -> Vec<u64> {
    (0..len)
        .map(|i| {
            let s = seed(tag, n * 1_000 + i as u64);
            let mut w = [0u8; 8];
            w.copy_from_slice(&s[..8]);
            u64::from_le_bytes(w) >> 1
        })
        .collect()
}

/// The secret part of row 0 for a witness of `npi` public inputs: w_c - npi felts.
pub fn secret<S: Shape>(npi: usize, n: u64) -> Vec<Felt> {
    let mut rng = HashDrbg::new(seed("secret", n));
    let mut out = vec![Felt::ZERO; S::CONSTRAINED_COLUMNS - npi];
    rng.fill_felts(&mut out);
    out
}

/// What each shape's tests prove: two circuits of the shape (the main one and
/// another), their statements, witnesses and deterministic sources.
pub trait Fixture: Expect {
    /// R: the spend-shaped test AIR (circuit 7, 16 public inputs). V48 and
    /// V36: the VJS-shaped test AIR (circuit 8, all 40 public inputs, no
    /// padding, as the VJS of SPEC-DELTA-V2-VALUE §5.1).
    type Main: AirProver<Shape = Self>;
    /// Another circuit of the same shape. R: the insert-shaped test AIR
    /// (circuit 6, 13 public inputs). V48 and V36: the test-only circuit
    /// `TEST_CIRCUIT_ALT` (36 public inputs).
    type Alt: AirProver<Shape = Self>;
    /// Labels of the deterministic sources of the two circuits' proofs.
    const MAIN_RUN: &'static str;
    const ALT_RUN: &'static str;
    fn main_pi(n: u64) -> PublicStatement<Self>;
    fn alt_pi(n: u64) -> PublicStatement<Self>;
    /// The main test AIR's witness rows for `pi`, with `secret` in the rest of row 0.
    fn build_main(pi: &PublicStatement<Self>, secret: &[Felt]) -> Result<Trace, Error>;
    fn build_alt(pi: &PublicStatement<Self>, secret: &[Felt]) -> Result<Trace, Error>;
    /// One honest main proof per test process (witness 1, run 0).
    fn main_proof() -> &'static [u8];
    /// One honest alt proof per test process (witness 2, run 0).
    fn alt_proof() -> &'static [u8];
}

impl Fixture for ProfileR {
    type Main = TestSpendAir;
    type Alt = TestInsertAir;
    const MAIN_RUN: &'static str = "spend-run";
    const ALT_RUN: &'static str = "insert-run";
    fn main_pi(n: u64) -> PublicStatement<Self> {
        spend_pi(n).statement()
    }
    fn alt_pi(n: u64) -> PublicStatement<Self> {
        insert_pi(n).statement()
    }
    fn build_main(pi: &PublicStatement<Self>, secret: &[Felt]) -> Result<Trace, Error> {
        build_trace::<ProfileR, CIRCUIT_SPEND>(pi, secret)
    }
    fn build_alt(pi: &PublicStatement<Self>, secret: &[Felt]) -> Result<Trace, Error> {
        build_trace::<ProfileR, CIRCUIT_INSERT>(pi, secret)
    }
    fn main_proof() -> &'static [u8] {
        static P: OnceLock<Vec<u8>> = OnceLock::new();
        P.get_or_init(|| prove_main::<Self>(1, 0).expect("honest main proof"))
    }
    fn alt_proof() -> &'static [u8] {
        static P: OnceLock<Vec<u8>> = OnceLock::new();
        P.get_or_init(|| prove_alt::<Self>(2, 0).expect("honest alt proof"))
    }
}

/// A statement of shape `S` and circuit `circuit` whose `used` leading limbs
/// are derived from `tag` and whose other limbs (padding) are zero.
pub fn limb_statement<S: Shape>(circuit: u16, tag: &str, n: u64, used: usize) -> PublicStatement<S> {
    let mut l = S::PiLimbs::filled(0);
    l.as_mut()[..used].copy_from_slice(&limbs(tag, n, used));
    PublicStatement::new(circuit, l)
}

/// A V48 statement of circuit `circuit` whose `used` leading limbs are
/// derived from `tag` and whose other limbs (padding) are zero.
pub fn v48_statement(circuit: u16, tag: &str, n: u64, used: usize) -> PublicStatement<ProfileV48> {
    limb_statement::<ProfileV48>(circuit, tag, n, used)
}

impl Fixture for ProfileV48 {
    type Main = TestAir<ProfileV48, CIRCUIT_VJS>;
    type Alt = TestAir<ProfileV48, TEST_CIRCUIT_ALT>;
    const MAIN_RUN: &'static str = "vjs-run";
    const ALT_RUN: &'static str = "alt-run";
    fn main_pi(n: u64) -> PublicStatement<Self> {
        v48_statement(CIRCUIT_VJS, "vjs-pi", n, test_num_pi(CIRCUIT_VJS))
    }
    fn alt_pi(n: u64) -> PublicStatement<Self> {
        v48_statement(TEST_CIRCUIT_ALT, "alt-pi", n, test_num_pi(TEST_CIRCUIT_ALT))
    }
    fn build_main(pi: &PublicStatement<Self>, secret: &[Felt]) -> Result<Trace, Error> {
        build_trace::<ProfileV48, CIRCUIT_VJS>(pi, secret)
    }
    fn build_alt(pi: &PublicStatement<Self>, secret: &[Felt]) -> Result<Trace, Error> {
        build_trace::<ProfileV48, TEST_CIRCUIT_ALT>(pi, secret)
    }
    fn main_proof() -> &'static [u8] {
        static P: OnceLock<Vec<u8>> = OnceLock::new();
        P.get_or_init(|| prove_main::<Self>(1, 0).expect("honest main proof"))
    }
    fn alt_proof() -> &'static [u8] {
        static P: OnceLock<Vec<u8>> = OnceLock::new();
        P.get_or_init(|| prove_alt::<Self>(2, 0).expect("honest alt proof"))
    }
}

/// Profile V36 (the fallback of founder decision D-V19): the same two test
/// circuits and statements as V48, since V36 proves the VJS statements with
/// fewer queries; its own deterministic sources.
impl Fixture for ProfileV36 {
    type Main = TestAir<ProfileV36, CIRCUIT_VJS>;
    type Alt = TestAir<ProfileV36, TEST_CIRCUIT_ALT>;
    const MAIN_RUN: &'static str = "v36-vjs-run";
    const ALT_RUN: &'static str = "v36-alt-run";
    fn main_pi(n: u64) -> PublicStatement<Self> {
        limb_statement::<ProfileV36>(CIRCUIT_VJS, "vjs-pi", n, test_num_pi(CIRCUIT_VJS))
    }
    fn alt_pi(n: u64) -> PublicStatement<Self> {
        limb_statement::<ProfileV36>(TEST_CIRCUIT_ALT, "alt-pi", n, test_num_pi(TEST_CIRCUIT_ALT))
    }
    fn build_main(pi: &PublicStatement<Self>, secret: &[Felt]) -> Result<Trace, Error> {
        build_trace::<ProfileV36, CIRCUIT_VJS>(pi, secret)
    }
    fn build_alt(pi: &PublicStatement<Self>, secret: &[Felt]) -> Result<Trace, Error> {
        build_trace::<ProfileV36, TEST_CIRCUIT_ALT>(pi, secret)
    }
    fn main_proof() -> &'static [u8] {
        static P: OnceLock<Vec<u8>> = OnceLock::new();
        P.get_or_init(|| prove_main::<Self>(1, 0).expect("honest main proof"))
    }
    fn alt_proof() -> &'static [u8] {
        static P: OnceLock<Vec<u8>> = OnceLock::new();
        P.get_or_init(|| prove_alt::<Self>(2, 0).expect("honest alt proof"))
    }
}

/// The main witness rows for `pi`, with the secret of witness `n` (the
/// prover draws the mask rows). For profile R: the committed spend witness.
pub fn main_trace_for<S: Fixture>(pi: &PublicStatement<S>, n: u64) -> Trace {
    S::build_main(pi, &secret::<S>(<S::Main as AirV2>::NUM_PUBLIC_INPUTS, n)).expect("main witness")
}

pub fn alt_trace_for<S: Fixture>(pi: &PublicStatement<S>, n: u64) -> Trace {
    S::build_alt(pi, &secret::<S>(<S::Alt as AirV2>::NUM_PUBLIC_INPUTS, n)).expect("alt witness")
}

/// The main witness rows of witness `n`.
pub fn main_trace<S: Fixture>(n: u64) -> Trace {
    main_trace_for::<S>(&S::main_pi(n), n)
}

pub fn alt_trace<S: Fixture>(n: u64) -> Trace {
    alt_trace_for::<S>(&S::alt_pi(n), n)
}

/// The deterministic source of main proof (`n`, `run`).
pub fn main_rng<S: Fixture>(n: u64, run: u64) -> HashDrbg {
    HashDrbg::new(seed(S::MAIN_RUN, n * 1_000 + run))
}

pub fn alt_rng<S: Fixture>(n: u64, run: u64) -> HashDrbg {
    HashDrbg::new(seed(S::ALT_RUN, n * 1_000 + run))
}

/// A main proof of witness `n` from any source of randomness.
pub fn prove_main_with<S: Fixture, R: Csprng>(n: u64, rng: &mut R) -> Result<Vec<u8>, Error> {
    let trace = main_trace::<S>(n);
    let pi = S::main_pi(n);
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    prove::<S::Main, H, _>(&input, rng)
}

/// An honest main proof of witness `n`, drawing all randomness from the
/// deterministic source seeded by (`n`, `run`).
pub fn prove_main<S: Fixture>(n: u64, run: u64) -> Result<Vec<u8>, Error> {
    prove_main_with::<S, _>(n, &mut main_rng::<S>(n, run))
}

pub fn prove_alt<S: Fixture>(n: u64, run: u64) -> Result<Vec<u8>, Error> {
    let trace = alt_trace::<S>(n);
    let pi = S::alt_pi(n);
    let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    prove::<S::Alt, H, _>(&input, &mut alt_rng::<S>(n, run))
}

/// The digest of the cached main proof's statement (witness 1).
pub fn main_digest<S: Fixture>(proof: &[u8]) -> [u8; 32] {
    digest_for_proof::<S, H>(proof, &S::main_pi(1), &DEPLOYMENT, &SUBMITTER).expect("digest")
}

// ---- the felts `prove` draws, in the documented order (SPEC §6.4 step 2) ----
// Counted from felt 0, the earliest felt `prove` draws (the statement salt
// before it is bytes). For the test AIR (W = S::MAX_WITNESS_ROWS): w_c
// columns × S::MASK_ROWS_MIN mask rows, column by column; then R's 3 columns
// of n rows; then t_1..t_(k-1), h_p coefficients of 3 felts each. The
// leaf-salt seed (bytes) follows.

/// Mask rows of the test AIR's constrained columns: column c's are c·b .. (c + 1)·b.
pub fn mask_row_draws<S: Shape>() -> Range<usize> {
    0..S::CONSTRAINED_COLUMNS * S::MASK_ROWS_MIN
}
/// The three coordinate columns of R.
pub fn r_draws<S: Shape>() -> Range<usize> {
    let m = mask_row_draws::<S>();
    m.end..m.end + MASK_COLUMNS * S::TRACE_LEN
}
/// The chunk randomizers: t_(i+1) coefficient e, coordinate k is
/// t_draws.start + 3·(h_p·i + e) + k.
pub fn t_draws<S: Shape>() -> Range<usize> {
    let r = r_draws::<S>();
    r.end..r.end + 3 * (QUOTIENT_SEGMENTS - 1) * S::QUOTIENT_RANDOMIZER_LEN
}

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

/// A source of zeros (tests only). With it and the all-zero witness, every
/// field value of the proof is zero.
pub struct Zeros;

impl Csprng for Zeros {
    fn fill_felts(&mut self, out: &mut [Felt]) {
        out.fill(Felt::ZERO);
    }
    fn fill_bytes(&mut self, out: &mut [u8]) {
        out.fill(0);
    }
}
