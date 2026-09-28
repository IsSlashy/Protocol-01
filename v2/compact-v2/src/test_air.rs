//! A test AIR for every shape, and a deterministic randomness source for
//! tests (feature `test-air`). Neither belongs in a verifier or a client
//! build: the verifier-v2 program must never accept a `TestAir` proof, and a
//! prover must never draw its randomness from [`HashDrbg`] outside tests.
//! WP5 writes the real AIR (the VJS of profiles V48 and V36); this one exists
//! so that the proof system can be proven and verified end to end before it,
//! for every shape (and by WP6's tests).
//!
//! The AIR honours what SPEC.md §12 asks of an AIR (A4), for a shape S:
//!
//! - w_c constrained columns; rows 0..W are witness rows (W =
//!   [`test_witness_rows`] = `S::MAX_WITNESS_ROWS`, what [`build_trace`]
//!   returns) and rows W..n are `S::MASK_ROWS_MIN` mask rows, which
//!   `prover::prove` draws from its `Csprng` (R: 874 and 150; V48: 3,898 and 198;
//!   V36: 3,946 and 150);
//! - one transition constraint per column, reading rows at offsets 0 and 1
//!   only, enforced on the W - 1 transitions i -> i + 1 with both rows in the
//!   witness block (the transition into the mask block, the mask rows and the
//!   wrap-around are gated off by the zerofier Z_A of the enforced rows);
//! - boundary constraints on row 0 only (a witness row): columns
//!   0..NUM_PUBLIC_INPUTS of row 0 hold the public inputs;
//! - composition degree 8·(n - 1) - (W - 1) (R: 7,311 < 7,681; V48: 28,863 <
//!   32,089; V36: 28,815 < 32,257), so the top chunk of the randomized split
//!   carries part of q;
//! - no constraint reads the three mask columns of R (they are not AIR columns).
//!
//! Transition, for c = 0..w_c (indices mod w_c), with public constants k_c:
//!
//!   T_c(g·X) = (T_c(X) + k_c)^7 · T_(c+1)(X) + T_(c+2)(X)
//!
//! Circuits: profile R has the insert-shaped test AIR (circuit 6, 13 public
//! inputs) and the spend-shaped one (circuit 7, 16). Profiles V48 and V36
//! have the VJS-shaped test AIR (circuit 8, 40 public inputs: every slot, as
//! the VJS itself uses all 40 since the ninth design round, index 37 V_min,
//! 38 the tree index g and 39 the era, SPEC-DELTA-V2-VALUE §1.2 and §5.1) and
//! a second, test-only circuit of the same shape ([`TEST_CIRCUIT_ALT`], 36
//! public inputs, so 4 padding slots) for the tests that need two circuits of
//! one shape and for the padding rule.

use alloc::vec;
use alloc::vec::Vec;
use core::marker::PhantomData;

use crate::air::AirV2;
use crate::domain::SHIFT;
use crate::ntt;
use crate::params::*;
use crate::prover::{AirProver, Csprng, Trace, TraceLde};
use crate::shape::Shape;
use crate::statement::PublicStatement;
use crate::Error;
use p01_ext3::{Ext3, Felt, MODULUS};
use p01_transcript_v2::{Sha256, Sha2Backend};

/// A circuit id for tests only, of the V48 and V36 shapes: no verifier table
/// has it.
pub const TEST_CIRCUIT_ALT: u16 = 0x7E57;

/// Public inputs the test AIR of `circuit` uses (the rest of the slots is
/// padding, which must be zero). The VJS-shaped one uses all 40 slots of
/// profiles V48 and V36, as the VJS does (SPEC-DELTA-V2-VALUE §5.1).
pub const fn test_num_pi(circuit: u16) -> usize {
    match circuit {
        CIRCUIT_INSERT => 13,
        CIRCUIT_SPEND => 16,
        CIRCUIT_VJS => 40,
        TEST_CIRCUIT_ALT => 36,
        _ => 0,
    }
}

/// Mask rows per constrained column: the minimum of SPEC §12.3.
pub const fn test_mask_rows<S: Shape>() -> usize {
    S::MASK_ROWS_MIN
}
/// Witness rows 0..W.
pub const fn test_witness_rows<S: Shape>() -> usize {
    S::TRACE_LEN - test_mask_rows::<S>()
}
/// Transitions i -> i + 1 enforced for i in 0..W - 1.
pub const fn test_active_transitions<S: Shape>() -> usize {
    test_witness_rows::<S>() - 1
}
/// The composition degree of this AIR on a valid witness.
pub const fn test_composition_degree<S: Shape>() -> usize {
    8 * (S::TRACE_LEN - 1) - test_active_transitions::<S>()
}

const _: () = assert!(test_mask_rows::<ProfileR>() == 150 && test_witness_rows::<ProfileR>() == 874);
const _: () = assert!(test_composition_degree::<ProfileR>() == 7_311);
const _: () = assert!(test_composition_degree::<ProfileR>() < ProfileR::COMPOSITION_DEGREE_BOUND);
// The top block of the split starts at (k - 1)·m = 6,657: q reaches it.
const _: () = assert!(test_composition_degree::<ProfileR>() >= (QUOTIENT_SEGMENTS - 1) * ProfileR::QUOTIENT_STRIDE);
const _: () = assert!(test_mask_rows::<ProfileV48>() == 198 && test_witness_rows::<ProfileV48>() == 3_898);
const _: () = assert!(test_composition_degree::<ProfileV48>() == 28_863);
const _: () = assert!(test_composition_degree::<ProfileV48>() < ProfileV48::COMPOSITION_DEGREE_BOUND);
// The top block of the split starts at (k - 1)·m = 27,993: q reaches it.
const _: () = assert!(test_composition_degree::<ProfileV48>() >= (QUOTIENT_SEGMENTS - 1) * ProfileV48::QUOTIENT_STRIDE);
const _: () = assert!(test_mask_rows::<ProfileV36>() == 150 && test_witness_rows::<ProfileV36>() == 3_946);
const _: () = assert!(test_composition_degree::<ProfileV36>() == 28_815);
const _: () = assert!(test_composition_degree::<ProfileV36>() < ProfileV36::COMPOSITION_DEGREE_BOUND);
// The top block of the split starts at (k - 1)·m = 28,161: q reaches it.
const _: () = assert!(test_composition_degree::<ProfileV36>() >= (QUOTIENT_SEGMENTS - 1) * ProfileV36::QUOTIENT_STRIDE);

/// The public constant k_c of column c's transition.
pub fn round_constant(c: usize) -> Felt {
    Felt::from_u64_reduced(0x9E37_79B9_7F4A_7C15u64.wrapping_mul(c as u64 + 1))
}

#[inline]
fn pow7(v: Felt) -> Felt {
    let v2 = v * v;
    let v3 = v2 * v;
    let v6 = v3 * v3;
    v6 * v
}

#[inline]
fn pow7_ext(v: Ext3) -> Ext3 {
    let v2 = v * v;
    let v3 = v2 * v;
    let v6 = v3 * v3;
    v6 * v
}

/// The test AIR of shape `S` for circuit id `CIRCUIT`. Every test AIR of one
/// shape has the same transition and the same shape, as D6 asks of the
/// circuits of one shape.
pub struct TestAir<S: Shape, const CIRCUIT: u16>(PhantomData<S>);
pub type TestInsertAir = TestAir<ProfileR, CIRCUIT_INSERT>;
pub type TestSpendAir = TestAir<ProfileR, CIRCUIT_SPEND>;
/// The VJS-shaped test AIR of profile V48 (circuit 8, 40 public inputs, no padding).
pub type TestVjsAir = TestAir<ProfileV48, CIRCUIT_VJS>;
/// The test-only second circuit of profile V48 (36 public inputs).
pub type TestAltAir = TestAir<ProfileV48, TEST_CIRCUIT_ALT>;
/// The VJS-shaped test AIR of profile V36 (circuit 8, 40 public inputs, no padding).
pub type TestVjsAirV36 = TestAir<ProfileV36, CIRCUIT_VJS>;
/// The test-only second circuit of profile V36 (36 public inputs).
pub type TestAltAirV36 = TestAir<ProfileV36, TEST_CIRCUIT_ALT>;

impl<S: Shape, const CIRCUIT: u16> TestAir<S, CIRCUIT> {
    /// The circuit's public inputs fit the shape's slots and row 0.
    const FITS: () = assert!(
        test_num_pi(CIRCUIT) >= 1 && test_num_pi(CIRCUIT) <= S::PI_FELTS && test_num_pi(CIRCUIT) <= S::CONSTRAINED_COLUMNS,
        "a test AIR whose public inputs do not fit its shape"
    );
}

impl<S: Shape, const CIRCUIT: u16> AirV2 for TestAir<S, CIRCUIT> {
    type Shape = S;
    const CIRCUIT_ID: u16 = CIRCUIT;
    const NUM_PUBLIC_INPUTS: usize = test_num_pi(CIRCUIT);
    const NUM_CONSTRAINTS: usize = S::CONSTRAINED_COLUMNS + test_num_pi(CIRCUIT);

    fn quotient_at_z(z: Ext3, cur: &S::Cols, next: &S::Cols, alphas: &S::Alphas, pi: &S::PiFelts) -> Result<Ext3, Error> {
        let () = Self::FITS;
        let (cur, next, alphas, pi) = (cur.as_ref(), next.as_ref(), alphas.as_ref(), pi.as_ref());
        let wc = S::CONSTRAINED_COLUMNS;
        // 1 / Z_A(z) = prod_{i >= W - 1} (z - g^i) / (z^n - 1).
        let zn1 = z.exp_u64(S::TRACE_LEN as u64) - Ext3::ONE;
        let mut gated = Ext3::ONE;
        let mut gi = S::OMEGA_TRACE.exp(test_active_transitions::<S>() as u64);
        for _ in test_active_transitions::<S>()..S::TRACE_LEN {
            gated *= z - Ext3::from_base(gi);
            gi *= S::OMEGA_TRACE;
        }
        let za_inv = gated * zn1.inv().ok_or(Error::Air)?;
        let mut acc = Ext3::ZERO;
        for c in 0..wc {
            let t = cur[c] + Ext3::from_base(round_constant(c));
            let cval = next[c] - pow7_ext(t) * cur[(c + 1) % wc] - cur[(c + 2) % wc];
            acc += alphas[c] * cval * za_inv;
        }
        let x1_inv = (z - Ext3::ONE).inv().ok_or(Error::Air)?;
        for c in 0..Self::NUM_PUBLIC_INPUTS {
            acc += alphas[wc + c] * (cur[c] - Ext3::from_base(pi[c])) * x1_inv;
        }
        Ok(acc)
    }
}

impl<S: Shape, const CIRCUIT: u16> AirProver for TestAir<S, CIRCUIT> {
    const WITNESS_ROWS: usize = test_witness_rows::<S>();

    fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &S::Alphas, pi: &S::PiFelts) -> Vec<Ext3> {
        let () = Self::FITS;
        let (alphas, pi) = (alphas.as_ref(), pi.as_ref());
        let wc = S::CONSTRAINED_COLUMNS;
        let xs = lde.points();
        // P(X) = prod_{i >= W - 1} (X - g^i), in coefficient form, then on D0.
        let mut gated = vec![Felt::ONE];
        let mut gi = S::OMEGA_TRACE.exp(test_active_transitions::<S>() as u64);
        for _ in test_active_transitions::<S>()..S::TRACE_LEN {
            let mut next = vec![Felt::ZERO; gated.len() + 1];
            for (k, &c) in gated.iter().enumerate() {
                next[k + 1] += c;
                next[k] -= c * gi;
            }
            gated = next;
            gi *= S::OMEGA_TRACE;
        }
        let gated_lde = ntt::coset_evaluate(&gated, S::LDE_LOG2, SHIFT);
        // x^n - 1 and x - 1 on D0 (non-zero: the coset misses every subgroup).
        let zn1: Vec<Felt> = xs.iter().map(|x| x.exp(S::TRACE_LEN as u64) - Felt::ONE).collect();
        let zn1_inv = ntt::batch_inverse(&zn1).expect("x^n != 1 on the coset");
        let x1: Vec<Felt> = xs.iter().map(|x| *x - Felt::ONE).collect();
        let x1_inv = ntt::batch_inverse(&x1).expect("x != 1 on the coset");
        let k: Vec<Felt> = (0..wc).map(round_constant).collect();
        let npi = Self::NUM_PUBLIC_INPUTS;
        (0..S::LDE_SIZE)
            .map(|p| {
                let za_inv = gated_lde[p] * zn1_inv[p];
                let mut acc = Ext3::ZERO;
                for c in 0..wc {
                    let cval = lde.next(c, p) - pow7(lde.cur(c, p) + k[c]) * lde.cur((c + 1) % wc, p) - lde.cur((c + 2) % wc, p);
                    acc += alphas[c].mul_base(cval * za_inv);
                }
                for c in 0..npi {
                    acc += alphas[wc + c].mul_base((lde.cur(c, p) - pi[c]) * x1_inv[p]);
                }
                acc
            })
            .collect()
    }
}

/// One step of the transition, row `r` (w_c felts) to the next row.
pub fn step(r: &[Felt]) -> Vec<Felt> {
    let wc = r.len();
    (0..wc).map(|c| pow7(r[c] + round_constant(c)) * r[(c + 1) % wc] + r[(c + 2) % wc]).collect()
}

/// The witness rows of a trace for the statement `pi` of shape `S`: row 0
/// holds the public inputs in columns 0..NUM_PUBLIC_INPUTS and `secret` in the
/// rest; rows 1..W follow the transition. `secret` must hold w_c -
/// NUM_PUBLIC_INPUTS felts. The mask rows of every column are not here:
/// `prover::prove` draws them.
pub fn build_trace<S: Shape, const CIRCUIT: u16>(pi: &PublicStatement<S>, secret: &[Felt]) -> Result<Trace, Error> {
    let () = TestAir::<S, CIRCUIT>::FITS;
    let wc = S::CONSTRAINED_COLUMNS;
    let npi = <TestAir<S, CIRCUIT> as AirV2>::NUM_PUBLIC_INPUTS;
    if pi.circuit_id != CIRCUIT || secret.len() != wc - npi {
        return Err(Error::PublicInputs);
    }
    let felts = pi.to_felts()?;
    let mut row = vec![Felt::ZERO; wc];
    row[..npi].copy_from_slice(&felts.as_ref()[..npi]);
    row[npi..].copy_from_slice(secret);
    let w = test_witness_rows::<S>();
    let mut columns: Vec<Vec<Felt>> = (0..wc).map(|_| vec![Felt::ZERO; w]).collect();
    for i in 0..w {
        for (c, col) in columns.iter_mut().enumerate() {
            col[i] = row[c];
        }
        row = step(&row);
    }
    Ok(Trace { columns })
}

/// A deterministic byte and felt source for TESTS ONLY: SHA-256 in counter
/// mode, H("P01/v2/test-drbg" ‖ seed ‖ u64le(counter)), felts by rejection
/// sampling. It replays exactly from its seed, which is what a test needs and
/// what a prover must never have.
pub struct HashDrbg {
    seed: [u8; 32],
    counter: u64,
    buf: [u8; 32],
    used: usize,
}

impl HashDrbg {
    pub const DS: &'static [u8; 16] = b"P01/v2/test-drbg";

    pub fn new(seed: [u8; 32]) -> Self {
        HashDrbg { seed, counter: 0, buf: [0u8; 32], used: 32 }
    }

    fn byte(&mut self) -> u8 {
        if self.used == 32 {
            self.buf = Sha2Backend::hashv(&[Self::DS, &self.seed, &self.counter.to_le_bytes()]);
            self.counter += 1;
            self.used = 0;
        }
        let b = self.buf[self.used];
        self.used += 1;
        b
    }

    fn u64(&mut self) -> u64 {
        let mut w = [0u8; 8];
        for b in w.iter_mut() {
            *b = self.byte();
        }
        u64::from_le_bytes(w)
    }
}

impl Csprng for HashDrbg {
    fn fill_felts(&mut self, out: &mut [Felt]) {
        for o in out.iter_mut() {
            *o = loop {
                let v = self.u64();
                if v < MODULUS {
                    break Felt::from_u64_reduced(v);
                }
            };
        }
    }

    fn fill_bytes(&mut self, out: &mut [u8]) {
        for o in out.iter_mut() {
            *o = self.byte();
        }
    }
}
