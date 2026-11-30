//! The low-level transcript (SPEC §2-§4): a 32-byte chaining state, absorbs
//! tagged by step and round, challenge streams, the ratchet, and grinding.
//! It does not enforce an order; [`crate::StarkTranscript`] does.

use core::marker::PhantomData;
use core::num::NonZeroU64;

use crate::hash::Sha256;
use crate::sampler::{self, ChunkSource};
use crate::{Ext, Step};

/// Domain separator of the transcript initialisation.
pub const FS_DS: &[u8; 18] = b"P01/v2/fiat-shamir";

const TAG_INIT: u8 = 0x01;
const TAG_ABSORB: u8 = 0x02;
const TAG_SQUEEZE: u8 = 0x03;
const TAG_RATCHET: u8 = 0x04;
const TAG_POW: u8 = 0x05;

pub struct Transcript<H: Sha256> {
    state: [u8; 32],
    _h: PhantomData<H>,
}

impl<H: Sha256> Clone for Transcript<H> {
    fn clone(&self) -> Self {
        Transcript { state: self.state, _h: PhantomData }
    }
}

/// The challenge stream at (step, round): blocks H(0x03 ‖ s ‖ step ‖ round ‖ j).
struct Stream<'a, H: Sha256> {
    state: &'a [u8; 32],
    step: u8,
    round: u32,
    blocks: u32,
    buf: [u8; 32],
    used: usize, // chunks consumed from buf; 4 = empty
    _h: PhantomData<H>,
}

impl<'a, H: Sha256> Stream<'a, H> {
    fn new(state: &'a [u8; 32], step: Step, round: u32) -> Self {
        Stream { state, step: step.id(), round, blocks: 0, buf: [0; 32], used: 4, _h: PhantomData }
    }
}

impl<H: Sha256> ChunkSource for Stream<'_, H> {
    fn next_chunk(&mut self) -> u64 {
        if self.used == 4 {
            self.buf = H::hashv(&[
                &[TAG_SQUEEZE],
                self.state,
                &[self.step],
                &self.round.to_le_bytes(),
                &self.blocks.to_le_bytes(),
            ]);
            // 2^32 blocks = 2^34 chunks per challenge: unreachable in practice.
            self.blocks = self.blocks.wrapping_add(1);
            self.used = 0;
        }
        let k = self.used;
        self.used += 1;
        let mut w = [0u8; 8];
        w.copy_from_slice(&self.buf[8 * k..8 * k + 8]);
        u64::from_le_bytes(w)
    }
}

/// Number of leading zero bits of a digest, byte 0 first, MSB first.
pub fn leading_zero_bits(h: &[u8; 32]) -> u32 {
    let mut n = 0;
    for &b in h.iter() {
        if b == 0 {
            n += 8;
        } else {
            return n + b.leading_zeros();
        }
    }
    n
}

impl<H: Sha256> Transcript<H> {
    /// s0 = H(0x01 ‖ "P01/v2/fiat-shamir" ‖ statement_digest).
    pub fn new(statement_digest: &[u8; 32]) -> Self {
        let state = H::hashv(&[&[TAG_INIT], FS_DS, statement_digest]);
        Transcript { state, _h: PhantomData }
    }

    #[inline]
    pub fn state(&self) -> [u8; 32] {
        self.state
    }

    /// s = H(0x02 ‖ s ‖ step ‖ u32le(round) ‖ u64le(len) ‖ data).
    pub fn absorb(&mut self, step: Step, round: u32, data: &[u8]) {
        self.state = H::hashv(&[
            &[TAG_ABSORB],
            &self.state,
            &[step.id()],
            &round.to_le_bytes(),
            &(data.len() as u64).to_le_bytes(),
            data,
        ]);
    }

    /// Run `f` on the stream at (step, round), then ratchet the state.
    fn with_stream<R>(&mut self, step: Step, round: u32, f: impl FnOnce(&mut Stream<'_, H>) -> R) -> R {
        let mut st = Stream::<H>::new(&self.state, step, round);
        let r = f(&mut st);
        let blocks = st.blocks;
        self.state = H::hashv(&[
            &[TAG_RATCHET],
            &self.state,
            &[step.id()],
            &round.to_le_bytes(),
            &blocks.to_le_bytes(),
        ]);
        r
    }

    /// One uniform element of the extension field.
    pub fn challenge_ext(&mut self, step: Step, round: u32) -> Ext {
        self.with_stream(step, round, |s| sampler::ext(s))
    }

    /// `out.len()` independent uniform elements of the extension field (audit
    /// F02: no coefficient is fixed at 1, none is a power of another).
    pub fn challenge_exts(&mut self, step: Step, round: u32, out: &mut [Ext]) {
        self.with_stream(step, round, |s| {
            for o in out.iter_mut() {
                *o = sampler::ext(s);
            }
        })
    }

    /// The out-of-domain point z: uniform on F_p^4 \ F_p.
    pub fn challenge_ood_point(&mut self) -> Ext {
        self.with_stream(Step::OodPoint, 0, |s| sampler::ext_outside_base(s))
    }

    /// `out.len()` independent uniform indices in [0, n), with replacement.
    pub fn challenge_indices(&mut self, step: Step, round: u32, n: NonZeroU64, out: &mut [u64]) {
        self.with_stream(step, round, |s| {
            for o in out.iter_mut() {
                *o = sampler::below(s, n);
            }
        })
    }

    fn pow_work(&self, bits: u8, nonce: u64) -> [u8; 32] {
        H::hashv(&[&[TAG_POW], &self.state, &[bits], &nonce.to_le_bytes()])
    }

    /// True if `nonce` meets `bits` of work at the current state (no mutation).
    pub fn pow_ok(&self, bits: u8, nonce: u64) -> bool {
        leading_zero_bits(&self.pow_work(bits, nonce)) >= bits as u32
    }

    /// Verifier: check the nonce, then absorb it at GRINDING.
    pub fn check_pow(&mut self, bits: u8, nonce: u64) -> bool {
        if !self.pow_ok(bits, nonce) {
            return false;
        }
        self.absorb(Step::Grinding, 0, &nonce.to_le_bytes());
        true
    }

    /// Prover: the smallest valid nonce from 0, then absorb it. `None` only if
    /// no u64 nonce works (impossible in practice for bits <= 64).
    pub fn grind(&mut self, bits: u8) -> Option<u64> {
        let mut nonce: u64 = 0;
        loop {
            if self.pow_ok(bits, nonce) {
                self.absorb(Step::Grinding, 0, &nonce.to_le_bytes());
                return Some(nonce);
            }
            nonce = nonce.checked_add(1)?;
        }
    }
}

#[cfg(feature = "threads")]
impl<H: Sha256> Transcript<H> {
    /// [`Transcript::pow_ok`] at the state `state`: the same test, for a
    /// search that carries the state by value (the threaded prover build,
    /// founder decision D22).
    pub fn pow_ok_at(state: &[u8; 32], bits: u8, nonce: u64) -> bool {
        Transcript::<H> { state: *state, _h: PhantomData }.pow_ok(bits, nonce)
    }
}
