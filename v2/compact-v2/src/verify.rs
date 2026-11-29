//! Verification, split the way the verifier-v2 program runs it (SPEC.md §8-9),
//! for a proof of shape `S` (`shape::Shape`):
//!
//! - [`verify_fragment`]: one of `S::NUM_FRAGMENTS` independent phase-1
//!   fragments. It needs the statement digest (32 bytes, salted: it reveals
//!   neither the circuit nor the public inputs) and the proof bytes, replays
//!   the whole transcript, and checks its own queries. Its receipt is the
//!   transcript's final state.
//! - [`finalize`]: once, in the consuming transaction (phase 2). It recomputes
//!   the digest from the real public inputs, the real signer and the header's
//!   salt, replays the transcript, requires every receipt to carry the same
//!   final state, and checks the AIR identity at z ([`verify_phase2`]).
//!
//! Fragments + phase 2 = the whole verifier: every query is checked by exactly
//! one fragment, and the constraints are checked at z by phase 2.
//! [`verify_proof`] runs all of it in one call (tests, off-chain checks).
//!
//! The hiding construction (SPEC.md §12) shows up in three places only: a
//! 32-byte salt in every trace and quotient leaf, the four mask felts at the
//! end of each trace-tree row (layer 0 is D̂ = D + R), and the stride m of the
//! quotient split in phase 2.
//!
//! Everything here is `no_std` and allocation-free.

use crate::air::AirV2;
use crate::deep::{deep_at, deep_at_inv, deep_denominator, DeepCoeffs, DeepPrecomp, OodFrame};
use crate::domain::{lde_x, lde_x_inv};
use crate::fri::{eval_final, fold_pair};
use crate::layout::fri_layer_size;
use crate::merkle::{leaf_hash, salted_leaf_hash, tree_id, verify_to_cap};
use crate::params::*;
use crate::proof::ProofView;
use crate::shape::{fragment_queries, FixedArray, Shape};
use crate::statement::PublicStatement;
use crate::Error;
use crate::{Ext, Felt};
use p01_transcript_v2::{Sha256, StarkTranscript};

/// Every challenge of one proof, in draw order.
#[derive(Clone, Copy, Debug)]
pub struct Challenges<S: Shape> {
    pub alphas: S::Alphas,
    pub z: Ext,
    pub deep: DeepCoeffs<S>,
    /// betas[0] folds the DEEP function; betas[i] folds committed layer i.
    pub betas: [Ext; FRI_FOLDS],
    /// Positions in [0, |D0|); the pair index is `pos mod |D0|/2`.
    pub positions: S::Positions,
    /// Transcript state after the last step: it binds the digest and the whole header.
    pub final_state: [u8; 32],
}

/// Replay the transcript from the header (SPEC.md §5), canonicity checks
/// included. SPEC §11 gives its measured compute units inside a fragment.
pub fn replay_transcript<S: Shape, H: Sha256>(digest: &[u8; 32], p: &ProofView<'_, S>) -> Result<Challenges<S>, Error> {
    let mut ch = Challenges::<S>::zero();
    replay_transcript_into::<S, H>(digest, p, &mut ch)?;
    Ok(ch)
}

impl<S: Shape> Challenges<S> {
    /// Every challenge zero (the replay fills it).
    pub fn zero() -> Self {
        Challenges {
            alphas: S::Alphas::filled(Ext::ZERO),
            z: Ext::ZERO,
            deep: DeepCoeffs { gamma: S::Cols::filled(Ext::ZERO), delta: [Ext::ZERO; QUOTIENT_SEGMENTS], beta0: Ext::ZERO },
            betas: [Ext::ZERO; FRI_FOLDS],
            positions: S::Positions::filled(0),
            final_state: [0u8; 32],
        }
    }
}

/// [`replay_transcript`] into an existing value. The verifier-v2 program keeps
/// it on the heap: `Challenges` is 11,144 bytes for V61 and an SBF stack frame
/// is 4 KB (SPEC §19.2). On an error `out` holds a partial replay.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn replay_transcript_into<S: Shape, H: Sha256>(
    digest: &[u8; 32],
    p: &ProofView<'_, S>,
    out: &mut Challenges<S>,
) -> Result<(), Error> {
    let mut t = StarkTranscript::<H>::new(digest, transcript_params::<S>())?;
    t.commit_trace(p.trace_cap())?;
    t.draw_composition_coeffs(out.alphas.as_mut())?;
    t.commit_quotient(p.quotient_cap())?;
    out.z = t.draw_ood_point()?;
    t.absorb_ood_evals(p.ood_bytes())?;
    draw_deep_into::<S, H>(&mut t, &mut out.deep)?;
    out.betas[0] = out.deep.beta0;
    for (i, beta) in out.betas.iter_mut().enumerate().skip(1) {
        t.commit_fri_layer(p.fri_cap(i))?;
        *beta = t.draw_fri_fold()?;
    }
    t.absorb_fri_final_poly(p.final_poly_bytes())?;
    t.verify_pow(p.pow_nonce())?;
    t.draw_query_positions(out.positions.as_mut())?;
    out.final_state = t.state();
    Ok(())
}

#[cfg_attr(target_os = "solana", inline(never))]
fn draw_deep_into<S: Shape, H: Sha256>(t: &mut StarkTranscript<H>, out: &mut DeepCoeffs<S>) -> Result<(), Error> {
    let mut d = S::DeepDraw::filled(Ext::ZERO);
    t.draw_deep_coeffs(d.as_mut())?;
    out.fill_from_draw(&d);
    Ok(())
}

/// The working state of one fragment or of phase 2, held by the caller (on
/// the heap in the verifier-v2 program, whose stack frames are 4 KB).
pub struct Scratch<S: Shape> {
    pub ch: Challenges<S>,
    pub frame: OodFrame<S>,
    pub final_poly: S::FinalPoly,
}

impl<S: Shape> Scratch<S> {
    pub fn zero() -> Self {
        Scratch { ch: Challenges::zero(), frame: OodFrame::zero(), final_poly: S::FinalPoly::filled(Ext::ZERO) }
    }
}

/// The most queries a fragment of any shape may hold: a cap on the stack
/// arrays of [`verify_queries`], above the 4 of V61 (`params.rs`) and equal
/// to the 9 of the removed profile R, which the test shapes still reach.
pub const MAX_QUERIES_PER_FRAGMENT: usize = 9;

/// What a fragment leaves on chain (SPEC.md §10, receipt account).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FragmentReceipt {
    pub fragment: u8,
    pub transcript_state: [u8; 32],
}

impl FragmentReceipt {
    /// An empty receipt (fragment 0, zero state).
    pub const EMPTY: FragmentReceipt = FragmentReceipt { fragment: 0, transcript_state: [0u8; 32] };
}

/// Phase 1, fragment `f` (0..NUM_FRAGMENTS): its queries (`shape::fragment_queries`).
pub fn verify_fragment<S: Shape, H: Sha256>(digest: &[u8; 32], proof: &[u8], f: usize) -> Result<FragmentReceipt, Error> {
    let mut s = Scratch::<S>::zero();
    verify_fragment_in::<S, H>(digest, proof, f, &mut s, false)
}

/// [`verify_fragment`] with the caller's working state and a choice of the
/// layer-0 inversions: `batch = false` inverts each point's DEEP denominator
/// on its own (`deep_at`); `batch = true` inverts the fragment's 2 x QPF
/// denominators at once (Montgomery's trick: 3 extension multiplies per point
/// and one `Ext::inv` per fragment, SPEC §11). Both accept and refuse the
/// same proofs: the denominators depend on the positions alone, and the
/// values are the same field elements.
pub fn verify_fragment_in<S: Shape, H: Sha256>(
    digest: &[u8; 32],
    proof: &[u8],
    f: usize,
    s: &mut Scratch<S>,
    batch: bool,
) -> Result<FragmentReceipt, Error> {
    let () = S::CHECK;
    if f >= S::NUM_FRAGMENTS || S::QUERIES_PER_FRAGMENT > MAX_QUERIES_PER_FRAGMENT {
        return Err(Error::BadFragment { got: f });
    }
    let p = ProofView::<S>::new(proof)?;
    replay_transcript_into::<S, H>(digest, &p, &mut s.ch)?;
    p.ood_frame_into(&mut s.frame)?;
    let pre = DeepPrecomp::new(s.ch.z, S::OMEGA_TRACE, &s.frame, &s.ch.deep)?;
    p.final_poly_into(&mut s.final_poly)?;
    let (first_q, end_q) = fragment_queries::<S>(f);
    verify_queries::<S, H>(&p, &s.ch, &pre, &s.final_poly, first_q, end_q, batch)?;
    Ok(FragmentReceipt { fragment: f as u8, transcript_state: s.ch.final_state })
}

/// Queries `first_q..end_q` (at most MAX_QUERIES_PER_FRAGMENT of them) of a
/// replayed proof. Public for the program's CU measurement per query.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn verify_queries<S: Shape, H: Sha256>(
    p: &ProofView<'_, S>,
    ch: &Challenges<S>,
    pre: &DeepPrecomp,
    final_poly: &S::FinalPoly,
    first_q: usize,
    end_q: usize,
    batch: bool,
) -> Result<(), Error> {
    if end_q < first_q || end_q - first_q > MAX_QUERIES_PER_FRAGMENT || end_q > S::NUM_QUERIES {
        return Err(Error::BadFragment { got: first_q });
    }
    if !batch {
        for q in first_q..end_q {
            verify_query::<S, H>(p, ch, pre, final_poly, q, None)?;
        }
        return Ok(());
    }
    let n = 2 * (end_q - first_q);
    let mut inv = [Ext::ZERO; 2 * MAX_QUERIES_PER_FRAGMENT];
    for q in first_q..end_q {
        let x = lde_x::<S>((ch.positions.as_ref()[q] as usize) % S::PAIR_LEAVES);
        inv[2 * (q - first_q)] = deep_denominator(pre, x);
        inv[2 * (q - first_q) + 1] = deep_denominator(pre, -x);
    }
    batch_inverse(&mut inv[..n])?;
    for q in first_q..end_q {
        let k = 2 * (q - first_q);
        verify_query::<S, H>(p, ch, pre, final_poly, q, Some((inv[k], inv[k + 1])))?;
    }
    Ok(())
}

/// Montgomery's batch inversion in place: one `Ext::inv` for the whole slice.
fn batch_inverse(v: &mut [Ext]) -> Result<(), Error> {
    let mut prefix = [Ext::ZERO; 2 * MAX_QUERIES_PER_FRAGMENT];
    let mut acc = Ext::ONE;
    for (i, x) in v.iter().enumerate() {
        prefix[i] = acc;
        acc *= *x;
    }
    let mut inv = acc.inv().ok_or(Error::DeepDenominatorZero)?;
    for i in (0..v.len()).rev() {
        let x = v[i];
        v[i] = inv * prefix[i];
        inv *= x;
    }
    Ok(())
}

/// One query: two salted Merkle openings at layer 0, D̂ = D + R at x_j and
/// -x_j, then the fold chain through the 4 committed layers to the final
/// polynomial.
#[cfg_attr(target_os = "solana", inline(never))]
fn verify_query<S: Shape, H: Sha256>(
    p: &ProofView<'_, S>,
    ch: &Challenges<S>,
    pre: &DeepPrecomp,
    final_poly: &S::FinalPoly,
    q: usize,
    den_inv: Option<(Ext, Ext)>,
) -> Result<(), Error> {
    let qv = p.query(q);
    let qid = q as u8;
    let j = (ch.positions.as_ref()[q] as usize) % S::PAIR_LEAVES;

    // Layer 0: the salted trace-tree and quotient pair leaves at j.
    let tl = salted_leaf_hash::<H>(tree_id::TRACE, qv.trace_salt(), qv.trace_lo_bytes(), qv.trace_hi_bytes());
    if !verify_to_cap::<H>(tl, j, qv.trace_path(), p.trace_cap()) {
        return Err(Error::Merkle { tree: tree_id::TRACE, query: qid });
    }
    let ql = salted_leaf_hash::<H>(tree_id::QUOTIENT, qv.quot_salt(), qv.quot_lo_bytes(), qv.quot_hi_bytes());
    if !verify_to_cap::<H>(ql, j, qv.quot_path(), p.quotient_cap()) {
        return Err(Error::Merkle { tree: tree_id::QUOTIENT, query: qid });
    }

    // D̂ = D + R at x_j (low slot) and -x_j (high slot).
    let x = lde_x::<S>(j);
    let x_inv = lde_x_inv::<S>(j);
    let (d_lo, d_hi) = match den_inv {
        None => (
            deep_at::<S>(pre, &ch.deep, x, &qv.trace_lo()?, &qv.quot_lo()?)?,
            deep_at::<S>(pre, &ch.deep, -x, &qv.trace_hi()?, &qv.quot_hi()?)?,
        ),
        Some((inv_lo, inv_hi)) => (
            deep_at_inv::<S>(pre, &ch.deep, x, &qv.trace_lo()?, &qv.quot_lo()?, inv_lo),
            deep_at_inv::<S>(pre, &ch.deep, -x, &qv.trace_hi()?, &qv.quot_hi()?, inv_hi),
        ),
    };

    // Fold 0 -> layer 1, position j, point y = x_j^2.
    let mut cur = fold_pair(d_lo, d_hi, x_inv, ch.betas[0]);
    let mut pos = j;
    let mut y = x.square();
    let mut y_inv = x_inv.square();

    // Committed layers 1..=4. `cur` is f_i at position `pos`, point `y`.
    for i in 1..=FRI_COMMITTED_LAYERS {
        let half = fri_layer_size::<S>(i) / 2;
        let is_lo = pos < half;
        let pair = if is_lo { pos } else { pos - half };
        let sib = qv.fri_sibling(i)?;
        let (lo, hi) = if is_lo { (cur, sib) } else { (sib, cur) };
        let leaf = leaf_hash::<H>(tree_id::fri(i), &lo.to_bytes(), &hi.to_bytes());
        if !verify_to_cap::<H>(leaf, pair, qv.fri_path(i), p.fri_cap(i)) {
            return Err(Error::Merkle { tree: tree_id::fri(i), query: qid });
        }
        // The low slot's point is y if `cur` sits there, -y otherwise.
        let lo_inv: Felt = if is_lo { y_inv } else { -y_inv };
        cur = fold_pair(lo, hi, lo_inv, ch.betas[i]);
        pos = pair;
        y = y.square();
        y_inv = y_inv.square();
    }

    // Final domain: the folded value must be the final polynomial at y.
    if eval_final(final_poly.as_ref(), y) != cur {
        return Err(Error::Terminal { query: qid });
    }
    Ok(())
}

/// sum_{i<k} z^(i·m) ĉ_i(z), with m = `S::QUOTIENT_STRIDE`: the value the
/// randomized split recombines to (SPEC §6.2). The chunk randomizers t_i
/// cancel in this sum, so it equals the composition polynomial q at z.
pub fn recombine_quotient<S: Shape>(z: Ext, quot: &[Ext; QUOTIENT_SEGMENTS]) -> Ext {
    let zm = z.exp_u64(S::QUOTIENT_STRIDE as u64);
    let mut acc = Ext::ZERO;
    let mut w = Ext::ONE;
    for qj in quot.iter() {
        acc += w * *qj;
        w *= zm;
    }
    acc
}

/// Phase 2: the AIR identity at z. `ch` and `frame` come from the caller's own
/// replay of the header under the digest it recomputed (never from a receipt).
#[cfg_attr(target_os = "solana", inline(never))]
pub fn verify_phase2<A: AirV2>(
    ch: &Challenges<A::Shape>,
    frame: &OodFrame<A::Shape>,
    pi: &<A::Shape as Shape>::PiFelts,
) -> Result<(), Error> {
    if pi.as_ref()[A::NUM_PUBLIC_INPUTS..].iter().any(|v| !v.is_zero()) {
        return Err(Error::PublicInputs);
    }
    let expected = A::quotient_at_z(ch.z, &frame.cur, &frame.next, &ch.alphas, pi)?;
    if recombine_quotient::<A::Shape>(ch.z, &frame.quot) != expected {
        return Err(Error::Phase2Mismatch);
    }
    Ok(())
}

/// The consuming transaction's check of the receipts: all present, each with
/// the final state of the caller's own replay.
pub fn receipts_match<S: Shape>(receipts: &S::Receipts, ch: &Challenges<S>) -> bool {
    receipts
        .as_ref()
        .iter()
        .enumerate()
        .all(|(f, r)| r.fragment as usize == f && r.transcript_state == ch.final_state)
}

/// Phase 2 as the consuming transaction runs it (SPEC.md §9), for the AIR `A`
/// of the circuit the statement names:
///
/// 1. the digest is recomputed from the real public inputs, the consuming
///    program id (`deployment`), the real signer (`submitter`) and the
///    header's statement salt;
/// 2. the transcript is replayed from the header under that digest, and every
///    receipt must carry its final state (a receipt made under another digest
///    or another header cannot);
/// 3. the AIR identity is checked at z.
///
/// Returns (circuit_id, digest).
pub fn finalize<A: AirV2, H: Sha256>(
    proof: &[u8],
    pi: &PublicStatement<A::Shape>,
    deployment: &[u8; 32],
    submitter: &[u8; 32],
    receipts: &<A::Shape as Shape>::Receipts,
) -> Result<(u16, [u8; 32]), Error> {
    let mut s = Scratch::<A::Shape>::zero();
    finalize_in::<A, H>(proof, pi, deployment, submitter, receipts, &mut s)
}

/// [`finalize`] with the caller's working state (heap-held in the program).
pub fn finalize_in<A: AirV2, H: Sha256>(
    proof: &[u8],
    pi: &PublicStatement<A::Shape>,
    deployment: &[u8; 32],
    submitter: &[u8; 32],
    receipts: &<A::Shape as Shape>::Receipts,
    s: &mut Scratch<A::Shape>,
) -> Result<(u16, [u8; 32]), Error> {
    if pi.circuit_id != A::CIRCUIT_ID {
        return Err(Error::PublicInputs);
    }
    let p = ProofView::<A::Shape>::new(proof)?;
    let digest = crate::statement::digest::<A::Shape, H>(pi, deployment, submitter, p.salt())?;
    replay_transcript_into::<A::Shape, H>(&digest, &p, &mut s.ch)?;
    if !receipts_match::<A::Shape>(receipts, &s.ch) {
        return Err(Error::Receipts);
    }
    p.ood_frame_into(&mut s.frame)?;
    let felts = pi.to_felts()?;
    verify_phase2::<A>(&s.ch, &s.frame, &felts)?;
    Ok((A::CIRCUIT_ID, digest))
}

/// The whole verifier in one call: the digest from the header's salt, every
/// fragment, then [`finalize`]. For tests and off-chain checks; the program
/// runs the same pieces in separate transactions.
pub fn verify_proof<A: AirV2, H: Sha256>(
    proof: &[u8],
    pi: &PublicStatement<A::Shape>,
    deployment: &[u8; 32],
    submitter: &[u8; 32],
) -> Result<(u16, [u8; 32]), Error> {
    let p = ProofView::<A::Shape>::new(proof)?;
    let digest = crate::statement::digest::<A::Shape, H>(pi, deployment, submitter, p.salt())?;
    let mut receipts = <<A::Shape as Shape>::Receipts as FixedArray<FragmentReceipt>>::filled(FragmentReceipt::EMPTY);
    for (f, r) in receipts.as_mut().iter_mut().enumerate() {
        *r = verify_fragment::<A::Shape, H>(&digest, proof, f)?;
    }
    finalize::<A, H>(proof, pi, deployment, submitter, &receipts)
}
