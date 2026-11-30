//! `StarkTranscript`: the v2 protocol schedule (SPEC §5) on top of
//! [`Transcript`]. Each method checks that it is the next allowed step and
//! that its input has the length the parameters fix, BEFORE touching the
//! state; a refused call leaves the transcript unchanged.
//!
//! What this enforces (audits F52, F02, F28):
//! - no challenge can be drawn before every commitment and every opened value
//!   it depends on has been absorbed: z only after the quotient commitment, the
//!   DEEP coefficients only after the OOD evaluations, each FRI fold only after
//!   its layer commitment, the query positions only after the final polynomial
//!   and the proof of work;
//! - every batch coefficient is an independent extension element;
//! - absorbed field data must be canonical.

use core::num::NonZeroU64;

use crate::hash::Sha256;
use crate::transcript::Transcript;
use crate::{Error, Ext, Step, EXT_BYTES};

/// Shape of one proof. Fixed per (version, air_id), so the statement digest
/// commits to it indirectly.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Params {
    /// Bytes of each commitment (a root: 32; a Merkle cap of height h: 32·2^h).
    pub commitment_bytes: usize,
    pub num_composition_coeffs: usize,
    pub num_ood_evals: usize,
    pub num_deep_coeffs: usize,
    pub num_fri_layers: u32,
    pub fri_final_poly_len: usize,
    pub grinding_bits: u8,
    pub num_queries: usize,
    pub lde_domain_size: u64,
}

impl Params {
    fn valid(&self) -> bool {
        self.commitment_bytes > 0
            && self.num_composition_coeffs > 0
            && self.num_ood_evals > 0
            && self.num_deep_coeffs > 0
            && self.fri_final_poly_len > 0
            && self.grinding_bits <= 64
            && self.num_queries > 0
            && self.lde_domain_size > 0
    }
}

pub struct StarkTranscript<H: Sha256> {
    t: Transcript<H>,
    p: Params,
    /// The only step allowed next; `None` when complete.
    next: Option<Step>,
    /// FRI layers committed so far.
    layer: u32,
}

impl<H: Sha256> StarkTranscript<H> {
    pub fn new(statement_digest: &[u8; 32], p: Params) -> Result<Self, Error> {
        if !p.valid() {
            return Err(Error::InvalidParams);
        }
        Ok(StarkTranscript { t: Transcript::new(statement_digest), p, next: Some(Step::TraceCommit), layer: 0 })
    }

    #[inline]
    pub fn state(&self) -> [u8; 32] {
        self.t.state()
    }

    #[inline]
    pub fn params(&self) -> &Params {
        &self.p
    }

    fn expect(&self, got: Step) -> Result<(), Error> {
        if self.next == Some(got) {
            Ok(())
        } else {
            Err(Error::OutOfOrder { expected: self.next, got })
        }
    }

    fn len_is(step: Step, expected: usize, got: usize) -> Result<(), Error> {
        if expected == got {
            Ok(())
        } else {
            Err(Error::WrongLength { step, expected, got })
        }
    }

    /// Length and canonicity of a run of encoded extension elements.
    fn canonical_exts(step: Step, count: usize, data: &[u8]) -> Result<(), Error> {
        Self::len_is(step, count * EXT_BYTES, data.len())?;
        for (i, c) in data.as_chunks::<EXT_BYTES>().0.iter().enumerate() {
            if Ext::from_bytes(c).is_err() {
                return Err(Error::NonCanonical { step, index: i });
            }
        }
        Ok(())
    }

    fn commit(&mut self, step: Step, round: u32, data: &[u8]) -> Result<(), Error> {
        self.expect(step)?;
        Self::len_is(step, self.p.commitment_bytes, data.len())?;
        self.t.absorb(step, round, data);
        Ok(())
    }

    pub fn commit_trace(&mut self, commitment: &[u8]) -> Result<(), Error> {
        self.commit(Step::TraceCommit, 0, commitment)?;
        self.next = Some(Step::CompositionCoeffs);
        Ok(())
    }

    pub fn draw_composition_coeffs(&mut self, out: &mut [Ext]) -> Result<(), Error> {
        self.expect(Step::CompositionCoeffs)?;
        Self::len_is(Step::CompositionCoeffs, self.p.num_composition_coeffs, out.len())?;
        self.t.challenge_exts(Step::CompositionCoeffs, 0, out);
        self.next = Some(Step::QuotientCommit);
        Ok(())
    }

    pub fn commit_quotient(&mut self, commitment: &[u8]) -> Result<(), Error> {
        self.commit(Step::QuotientCommit, 0, commitment)?;
        self.next = Some(Step::OodPoint);
        Ok(())
    }

    pub fn draw_ood_point(&mut self) -> Result<Ext, Error> {
        self.expect(Step::OodPoint)?;
        let z = self.t.challenge_ood_point();
        self.next = Some(Step::OodEvals);
        Ok(z)
    }

    /// The OOD evaluations exactly as they appear in the proof:
    /// `num_ood_evals` canonical 32-byte extension elements.
    pub fn absorb_ood_evals(&mut self, evals: &[u8]) -> Result<(), Error> {
        self.expect(Step::OodEvals)?;
        Self::canonical_exts(Step::OodEvals, self.p.num_ood_evals, evals)?;
        self.t.absorb(Step::OodEvals, 0, evals);
        self.next = Some(Step::DeepCoeffs);
        Ok(())
    }

    pub fn draw_deep_coeffs(&mut self, out: &mut [Ext]) -> Result<(), Error> {
        self.expect(Step::DeepCoeffs)?;
        Self::len_is(Step::DeepCoeffs, self.p.num_deep_coeffs, out.len())?;
        self.t.challenge_exts(Step::DeepCoeffs, 0, out);
        self.next = Some(self.after_fold());
        Ok(())
    }

    fn after_fold(&self) -> Step {
        if self.layer < self.p.num_fri_layers {
            Step::FriLayerCommit
        } else {
            Step::FriFinalPoly
        }
    }

    pub fn commit_fri_layer(&mut self, commitment: &[u8]) -> Result<(), Error> {
        self.commit(Step::FriLayerCommit, self.layer, commitment)?;
        self.next = Some(Step::FriFold);
        Ok(())
    }

    pub fn draw_fri_fold(&mut self) -> Result<Ext, Error> {
        self.expect(Step::FriFold)?;
        let beta = self.t.challenge_ext(Step::FriFold, self.layer);
        self.layer += 1;
        self.next = Some(self.after_fold());
        Ok(beta)
    }

    /// The FRI remainder: `fri_final_poly_len` canonical extension coefficients.
    pub fn absorb_fri_final_poly(&mut self, coeffs: &[u8]) -> Result<(), Error> {
        self.expect(Step::FriFinalPoly)?;
        Self::canonical_exts(Step::FriFinalPoly, self.p.fri_final_poly_len, coeffs)?;
        self.t.absorb(Step::FriFinalPoly, 0, coeffs);
        self.next = Some(Step::Grinding);
        Ok(())
    }

    /// Prover: search the smallest valid nonce and absorb it.
    pub fn grind(&mut self) -> Result<u64, Error> {
        self.expect(Step::Grinding)?;
        let n = self.t.grind(self.p.grinding_bits).ok_or(Error::PowRejected)?;
        self.next = Some(Step::QueryPositions);
        Ok(n)
    }

    /// Verifier: check the proof's nonce and absorb it.
    pub fn verify_pow(&mut self, nonce: u64) -> Result<(), Error> {
        self.expect(Step::Grinding)?;
        if !self.t.check_pow(self.p.grinding_bits, nonce) {
            return Err(Error::PowRejected);
        }
        self.next = Some(Step::QueryPositions);
        Ok(())
    }

    pub fn draw_query_positions(&mut self, out: &mut [u64]) -> Result<(), Error> {
        self.expect(Step::QueryPositions)?;
        Self::len_is(Step::QueryPositions, self.p.num_queries, out.len())?;
        // valid() guarantees lde_domain_size > 0
        let n = NonZeroU64::new(self.p.lde_domain_size).ok_or(Error::InvalidParams)?;
        self.t.challenge_indices(Step::QueryPositions, 0, n, out);
        self.next = None;
        Ok(())
    }
}

#[cfg(feature = "threads")]
impl<H: Sha256> StarkTranscript<H> {
    /// Prover, threaded build (founder decision D22): [`StarkTranscript::grind`]
    /// with the search handed to the caller. `search` receives the test "this
    /// nonce meets the work at the current state" (`Transcript::pow_ok`, a
    /// pure function of the nonce, callable from several threads) and must
    /// return the smallest nonce that passes it, which is what `grind` finds.
    /// The nonce then enters the transcript through
    /// [`StarkTranscript::verify_pow`], the verifier's own step, which checks
    /// it and absorbs it. No step is added and none is changed: the state
    /// after is `grind`'s whenever the nonce is `grind`'s.
    pub fn grind_by(&mut self, search: impl FnOnce(&(dyn Fn(u64) -> bool + Sync)) -> Option<u64>) -> Result<u64, Error> {
        self.expect(Step::Grinding)?;
        let (state, bits) = (self.t.state(), self.p.grinding_bits);
        let nonce = search(&|nonce| Transcript::<H>::pow_ok_at(&state, bits, nonce)).ok_or(Error::PowRejected)?;
        self.verify_pow(nonce)?;
        Ok(nonce)
    }
}
