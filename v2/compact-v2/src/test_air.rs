//! A test AIR of the C6v2 / C7v2 shape, and a deterministic randomness source
//! for tests (feature `test-air`). Neither belongs in a verifier or a client
//! build: the verifier-v2 program must never accept a `TestAir` proof, and a
//! prover must never draw its randomness from [`HashDrbg`] outside tests.
//! WP5 writes the real AIRs; this one exists so that the proof system can be
//! proven and verified end to end before them (and by WP6's tests).
//!
//! The AIR honours what SPEC.md §12 asks of an AIR (A4):
//!
//! - 31 constrained columns; rows 0..874 are witness rows (`WITNESS_ROWS`,
//!   what [`build_trace`] returns) and rows 874..1024 are 150 mask rows, which
//!   `prover::prove` draws from its `Csprng`;
//! - one transition constraint per column, reading rows at offsets 0 and 1
//!   only, enforced on the 873 transitions i -> i + 1 with both rows in the
//!   witness block (the transition into the mask block, the mask rows and the
//!   wrap-around are gated off by the zerofier Z_A of the enforced rows);
//! - boundary constraints on row 0 only (a witness row): columns
//!   0..NUM_PUBLIC_INPUTS of row 0 hold the public inputs;
//! - composition degree 8·1,023 - 873 = 7,311 < 7,681, so the top chunk of the
//!   randomized split carries part of q;
//! - no constraint reads the three mask columns of R (they are not AIR columns).
//!
//! Transition, for c = 0..31 (indices mod 31), with public constants k_c:
//!
//!   T_c(g·X) = (T_c(X) + k_c)^7 · T_(c+1)(X) + T_(c+2)(X)

use alloc::vec;
use alloc::vec::Vec;

use crate::air::AirV2;
use crate::domain::{OMEGA_TRACE, SHIFT};
use crate::ntt;
use crate::params::*;
use crate::prover::{AirProver, Csprng, Trace, TraceLde};
use crate::statement::PublicInputs;
use crate::Error;
use p01_ext3::{Ext3, Felt, MODULUS};
use p01_transcript_v2::{Sha256, Sha2Backend};

/// Mask rows per constrained column: the minimum of SPEC §12.3.
pub const TEST_MASK_ROWS: usize = crate::zk::MASK_ROWS_MIN;
/// Witness rows 0..TEST_WITNESS_ROWS.
pub const TEST_WITNESS_ROWS: usize = TRACE_LEN - TEST_MASK_ROWS;
/// Transitions i -> i + 1 enforced for i in 0..TEST_ACTIVE_TRANSITIONS.
pub const TEST_ACTIVE_TRANSITIONS: usize = TEST_WITNESS_ROWS - 1;
/// The composition degree of this AIR on a valid witness.
pub const TEST_COMPOSITION_DEGREE: usize = 8 * (TRACE_LEN - 1) - TEST_ACTIVE_TRANSITIONS;

const _: () = assert!(TEST_MASK_ROWS == 150 && TEST_WITNESS_ROWS == 874);
const _: () = assert!(TEST_COMPOSITION_DEGREE == 7_311);
const _: () = assert!(TEST_COMPOSITION_DEGREE < COMPOSITION_DEGREE_BOUND);
// The top block of the split starts at (k - 1)·m = 6,657: q reaches it.
const _: () = assert!(TEST_COMPOSITION_DEGREE >= (QUOTIENT_SEGMENTS - 1) * QUOTIENT_STRIDE);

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

/// The test AIR for circuit id `CIRCUIT` (6: insert-shaped public inputs, 13
/// used; 7: spend-shaped, 16 used). Both have the same transition and the same
/// shape, as D6 asks of C6v2 and C7v2.
pub struct TestAir<const CIRCUIT: u16>;
pub type TestInsertAir = TestAir<CIRCUIT_INSERT>;
pub type TestSpendAir = TestAir<CIRCUIT_SPEND>;

const fn num_pi(circuit: u16) -> usize {
    if circuit == CIRCUIT_INSERT {
        13
    } else {
        16
    }
}

impl<const CIRCUIT: u16> AirV2 for TestAir<CIRCUIT> {
    const CIRCUIT_ID: u16 = CIRCUIT;
    const NUM_PUBLIC_INPUTS: usize = num_pi(CIRCUIT);
    const NUM_CONSTRAINTS: usize = CONSTRAINED_COLUMNS + num_pi(CIRCUIT);

    fn quotient_at_z(
        z: Ext3,
        cur: &[Ext3; CONSTRAINED_COLUMNS],
        next: &[Ext3; CONSTRAINED_COLUMNS],
        alphas: &[Ext3; NUM_COMPOSITION_COEFFS],
        pi: &[Felt; PI_FELTS],
    ) -> Result<Ext3, Error> {
        // 1 / Z_A(z) = prod_{i >= 873} (z - g^i) / (z^n - 1).
        let zn1 = z.exp_u64(TRACE_LEN as u64) - Ext3::ONE;
        let mut gated = Ext3::ONE;
        let mut gi = OMEGA_TRACE.exp(TEST_ACTIVE_TRANSITIONS as u64);
        for _ in TEST_ACTIVE_TRANSITIONS..TRACE_LEN {
            gated *= z - Ext3::from_base(gi);
            gi *= OMEGA_TRACE;
        }
        let za_inv = gated * zn1.inv().ok_or(Error::Air)?;
        let mut acc = Ext3::ZERO;
        for c in 0..CONSTRAINED_COLUMNS {
            let t = cur[c] + Ext3::from_base(round_constant(c));
            let cval = next[c] - pow7_ext(t) * cur[(c + 1) % CONSTRAINED_COLUMNS] - cur[(c + 2) % CONSTRAINED_COLUMNS];
            acc += alphas[c] * cval * za_inv;
        }
        let x1_inv = (z - Ext3::ONE).inv().ok_or(Error::Air)?;
        for c in 0..Self::NUM_PUBLIC_INPUTS {
            acc += alphas[CONSTRAINED_COLUMNS + c] * (cur[c] - Ext3::from_base(pi[c])) * x1_inv;
        }
        Ok(acc)
    }
}

impl<const CIRCUIT: u16> AirProver for TestAir<CIRCUIT> {
    const WITNESS_ROWS: usize = TEST_WITNESS_ROWS;

    fn composition_on_lde(
        lde: &TraceLde<'_>,
        alphas: &[Ext3; NUM_COMPOSITION_COEFFS],
        pi: &[Felt; PI_FELTS],
    ) -> Vec<Ext3> {
        let xs = lde.points();
        // P(X) = prod_{i >= 873} (X - g^i), in coefficient form, then on D0.
        let mut gated = vec![Felt::ONE];
        let mut gi = OMEGA_TRACE.exp(TEST_ACTIVE_TRANSITIONS as u64);
        for _ in TEST_ACTIVE_TRANSITIONS..TRACE_LEN {
            let mut next = vec![Felt::ZERO; gated.len() + 1];
            for (k, &c) in gated.iter().enumerate() {
                next[k + 1] += c;
                next[k] -= c * gi;
            }
            gated = next;
            gi *= OMEGA_TRACE;
        }
        let gated_lde = ntt::coset_evaluate(&gated, LDE_LOG2, SHIFT);
        // x^n - 1 and x - 1 on D0 (non-zero: the coset misses every subgroup).
        let zn1: Vec<Felt> = xs.iter().map(|x| x.exp(TRACE_LEN as u64) - Felt::ONE).collect();
        let zn1_inv = ntt::batch_inverse(&zn1).expect("x^n != 1 on the coset");
        let x1: Vec<Felt> = xs.iter().map(|x| *x - Felt::ONE).collect();
        let x1_inv = ntt::batch_inverse(&x1).expect("x != 1 on the coset");
        let k: Vec<Felt> = (0..CONSTRAINED_COLUMNS).map(round_constant).collect();
        let npi = Self::NUM_PUBLIC_INPUTS;
        (0..LDE_SIZE)
            .map(|p| {
                let za_inv = gated_lde[p] * zn1_inv[p];
                let mut acc = Ext3::ZERO;
                for c in 0..CONSTRAINED_COLUMNS {
                    let cval = lde.next(c, p)
                        - pow7(lde.cur(c, p) + k[c]) * lde.cur((c + 1) % CONSTRAINED_COLUMNS, p)
                        - lde.cur((c + 2) % CONSTRAINED_COLUMNS, p);
                    acc += alphas[c].mul_base(cval * za_inv);
                }
                for c in 0..npi {
                    acc += alphas[CONSTRAINED_COLUMNS + c].mul_base((lde.cur(c, p) - pi[c]) * x1_inv[p]);
                }
                acc
            })
            .collect()
    }
}

/// One step of the transition, row `r` to the next row.
pub fn step(r: &[Felt; CONSTRAINED_COLUMNS]) -> [Felt; CONSTRAINED_COLUMNS] {
    core::array::from_fn(|c| {
        pow7(r[c] + round_constant(c)) * r[(c + 1) % CONSTRAINED_COLUMNS] + r[(c + 2) % CONSTRAINED_COLUMNS]
    })
}

/// The witness rows of a trace for `pi`: row 0 holds the public inputs in
/// columns 0..NUM_PUBLIC_INPUTS and `secret` in the rest; rows 1..874 follow
/// the transition. `secret` must hold 31 - NUM_PUBLIC_INPUTS felts. The 150
/// mask rows of every column are not here: `prover::prove` draws them.
pub fn build_trace<const CIRCUIT: u16>(pi: &PublicInputs, secret: &[Felt]) -> Result<Trace, Error> {
    let npi = <TestAir<CIRCUIT> as AirV2>::NUM_PUBLIC_INPUTS;
    if pi.circuit_id() != CIRCUIT || secret.len() != CONSTRAINED_COLUMNS - npi {
        return Err(Error::PublicInputs);
    }
    let felts = pi.to_felts()?;
    let mut row = [Felt::ZERO; CONSTRAINED_COLUMNS];
    row[..npi].copy_from_slice(&felts[..npi]);
    row[npi..].copy_from_slice(secret);
    let mut columns: Vec<Vec<Felt>> = (0..CONSTRAINED_COLUMNS).map(|_| vec![Felt::ZERO; TEST_WITNESS_ROWS]).collect();
    for i in 0..TEST_WITNESS_ROWS {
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
