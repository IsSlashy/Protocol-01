//! Verification, split the way the verifier-v2 program runs it (SPEC.md §8-9):
//!
//! - [`verify_fragment`]: one of 4 independent phase-1 fragments. It needs the
//!   statement digest (32 bytes, salted: it reveals neither the circuit nor the
//!   public inputs) and the proof bytes, replays the whole transcript, and
//!   checks queries 9f .. 9f + 8. Its receipt is the transcript's final state.
//! - [`finalize`]: once, in the consuming transaction (phase 2). It recomputes
//!   the digest from the real public inputs, the real signer and the header's
//!   salt, replays the transcript, requires the four receipts to carry the
//!   same final state, and checks the AIR identity at z ([`verify_phase2`]).
//!
//! Fragments + phase 2 = the whole verifier: every query is checked by exactly
//! one fragment, and the constraints are checked at z by phase 2.
//! [`verify_proof`] runs all of it in one call (tests, off-chain checks).
//!
//! The hiding construction (SPEC.md §12) shows up in three places only: a
//! 32-byte salt in every trace and quotient leaf, the three mask felts at the
//! end of each trace-tree row (layer 0 is D̂ = D + R), and the stride m of the
//! quotient split in phase 2.
//!
//! Everything here is `no_std` and allocation-free.

use crate::air::AirV2;
use crate::deep::{deep_at, DeepCoeffs, DeepPrecomp, OodFrame};
use crate::domain::{lde_x, lde_x_inv, OMEGA_TRACE};
use crate::fri::{eval_final, fold_pair};
use crate::layout::fri_layer_size;
use crate::merkle::{leaf_hash, salted_leaf_hash, tree_id, verify_to_cap};
use crate::params::*;
use crate::proof::ProofView;
use crate::statement::PublicInputs;
use crate::Error;
use p01_ext3::{Ext3, Felt};
use p01_transcript_v2::{Sha256, StarkTranscript};

/// Every challenge of one proof, in draw order.
#[derive(Clone, Copy, Debug)]
pub struct Challenges {
    pub alphas: [Ext3; NUM_COMPOSITION_COEFFS],
    pub z: Ext3,
    pub deep: DeepCoeffs,
    /// betas[0] folds the DEEP function; betas[i] folds committed layer i.
    pub betas: [Ext3; FRI_FOLDS],
    /// Positions in [0, |D0|); the pair index is `pos mod |D0|/2`.
    pub positions: [u64; NUM_QUERIES],
    /// Transcript state after the last step: it binds the digest and the whole header.
    pub final_state: [u8; 32],
}

/// Replay the transcript from the header (SPEC.md §5). About 28k CU on SBF
/// under option B of Q12, canonicity checks included (SPEC §11) [E].
pub fn replay_transcript<H: Sha256>(digest: &[u8; 32], p: &ProofView<'_>) -> Result<Challenges, Error> {
    let mut t = StarkTranscript::<H>::new(digest, transcript_params())?;
    t.commit_trace(p.trace_cap())?;
    let mut alphas = [Ext3::ZERO; NUM_COMPOSITION_COEFFS];
    t.draw_composition_coeffs(&mut alphas)?;
    t.commit_quotient(p.quotient_cap())?;
    let z = t.draw_ood_point()?;
    t.absorb_ood_evals(p.ood_bytes())?;
    let mut d = [Ext3::ZERO; NUM_DEEP_COEFFS];
    t.draw_deep_coeffs(&mut d)?;
    let deep = DeepCoeffs::from_draw(&d);
    let mut betas = [Ext3::ZERO; FRI_FOLDS];
    betas[0] = deep.beta0;
    for (i, beta) in betas.iter_mut().enumerate().skip(1) {
        t.commit_fri_layer(p.fri_cap(i))?;
        *beta = t.draw_fri_fold()?;
    }
    t.absorb_fri_final_poly(p.final_poly_bytes())?;
    t.verify_pow(p.pow_nonce())?;
    let mut positions = [0u64; NUM_QUERIES];
    t.draw_query_positions(&mut positions)?;
    Ok(Challenges { alphas, z, deep, betas, positions, final_state: t.state() })
}

/// What a fragment leaves on chain (SPEC.md §10, receipt account).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FragmentReceipt {
    pub fragment: u8,
    pub transcript_state: [u8; 32],
}

/// Phase 1, fragment `f` (0..4): queries 9f .. 9f + 8.
pub fn verify_fragment<H: Sha256>(
    digest: &[u8; 32],
    proof: &[u8],
    f: usize,
) -> Result<FragmentReceipt, Error> {
    if f >= NUM_FRAGMENTS {
        return Err(Error::BadFragment { got: f });
    }
    let p = ProofView::new(proof)?;
    let ch = replay_transcript::<H>(digest, &p)?;
    let frame = p.ood_frame()?;
    let pre = DeepPrecomp::new(ch.z, OMEGA_TRACE, &frame, &ch.deep)?;
    let final_poly = p.final_poly()?;
    for q in f * QUERIES_PER_FRAGMENT..(f + 1) * QUERIES_PER_FRAGMENT {
        verify_query::<H>(&p, &ch, &pre, &final_poly, q)?;
    }
    Ok(FragmentReceipt { fragment: f as u8, transcript_state: ch.final_state })
}

/// One query: two salted Merkle openings at layer 0, D̂ = D + R at x_j and
/// -x_j, then the fold chain through the 4 committed layers to the final
/// polynomial.
fn verify_query<H: Sha256>(
    p: &ProofView<'_>,
    ch: &Challenges,
    pre: &DeepPrecomp,
    final_poly: &[Ext3; FINAL_POLY_LEN],
    q: usize,
) -> Result<(), Error> {
    let qv = p.query(q);
    let qid = q as u8;
    let j = (ch.positions[q] as usize) % PAIR_LEAVES;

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
    let x = lde_x(j);
    let x_inv = lde_x_inv(j);
    let d_lo = deep_at(pre, &ch.deep, x, &qv.trace_lo()?, &qv.quot_lo()?)?;
    let d_hi = deep_at(pre, &ch.deep, -x, &qv.trace_hi()?, &qv.quot_hi()?)?;

    // Fold 0 -> layer 1, position j, point y = x_j^2.
    let mut cur = fold_pair(d_lo, d_hi, x_inv, ch.betas[0]);
    let mut pos = j;
    let mut y = x.square();
    let mut y_inv = x_inv.square();

    // Committed layers 1..=4. `cur` is f_i at position `pos`, point `y`.
    for i in 1..=FRI_COMMITTED_LAYERS {
        let half = fri_layer_size(i) / 2;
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

    // Final domain (1,024 points): the folded value must be the final polynomial at y.
    if eval_final(final_poly, y) != cur {
        return Err(Error::Terminal { query: qid });
    }
    Ok(())
}

/// sum_{i<k} z^(i·m) ĉ_i(z), with m = QUOTIENT_STRIDE (951): the value the
/// randomized split recombines to (SPEC §6.2). The chunk randomizers t_i
/// cancel in this sum, so it equals the composition polynomial q at z.
pub fn recombine_quotient(z: Ext3, quot: &[Ext3; QUOTIENT_SEGMENTS]) -> Ext3 {
    let zm = z.exp_u64(QUOTIENT_STRIDE as u64);
    let mut acc = Ext3::ZERO;
    let mut w = Ext3::ONE;
    for qj in quot.iter() {
        acc += w * *qj;
        w *= zm;
    }
    acc
}

/// Phase 2: the AIR identity at z. `ch` and `frame` come from the caller's own
/// replay of the header under the digest it recomputed (never from a receipt).
pub fn verify_phase2<A: AirV2>(
    ch: &Challenges,
    frame: &OodFrame,
    pi: &[Felt; PI_FELTS],
) -> Result<(), Error> {
    if pi[A::NUM_PUBLIC_INPUTS..].iter().any(|v| !v.is_zero()) {
        return Err(Error::PublicInputs);
    }
    let expected = A::quotient_at_z(ch.z, &frame.cur, &frame.next, &ch.alphas, pi)?;
    if recombine_quotient(ch.z, &frame.quot) != expected {
        return Err(Error::Phase2Mismatch);
    }
    Ok(())
}

/// The consuming transaction's check of the receipts: all four present, each
/// with the final state of the caller's own replay.
pub fn receipts_match(receipts: &[FragmentReceipt; NUM_FRAGMENTS], ch: &Challenges) -> bool {
    receipts
        .iter()
        .enumerate()
        .all(|(f, r)| r.fragment as usize == f && r.transcript_state == ch.final_state)
}

/// Phase 2 as the consuming transaction runs it (SPEC.md §9), for the AIR `A`
/// of the circuit the public inputs name:
///
/// 1. the digest is recomputed from the real public inputs, the consuming
///    program id (`deployment`), the real signer (`submitter`) and the
///    header's statement salt;
/// 2. the transcript is replayed from the header under that digest, and the
///    four receipts must carry its final state (a receipt made under another
///    digest or another header cannot);
/// 3. the AIR identity is checked at z.
///
/// Returns (circuit_id, digest).
pub fn finalize<A: AirV2, H: Sha256>(
    proof: &[u8],
    pi: &PublicInputs,
    deployment: &[u8; 32],
    submitter: &[u8; 32],
    receipts: &[FragmentReceipt; NUM_FRAGMENTS],
) -> Result<(u16, [u8; 32]), Error> {
    if pi.circuit_id() != A::CIRCUIT_ID {
        return Err(Error::PublicInputs);
    }
    let p = ProofView::new(proof)?;
    let digest = crate::statement::digest::<H>(pi, deployment, submitter, p.salt())?;
    let ch = replay_transcript::<H>(&digest, &p)?;
    if !receipts_match(receipts, &ch) {
        return Err(Error::Receipts);
    }
    let frame = p.ood_frame()?;
    let felts = pi.to_felts()?;
    verify_phase2::<A>(&ch, &frame, &felts)?;
    Ok((A::CIRCUIT_ID, digest))
}

/// The whole verifier in one call: the digest from the header's salt, the 4
/// fragments, then [`finalize`]. For tests and off-chain checks; the program
/// runs the same pieces in separate transactions.
pub fn verify_proof<A: AirV2, H: Sha256>(
    proof: &[u8],
    pi: &PublicInputs,
    deployment: &[u8; 32],
    submitter: &[u8; 32],
) -> Result<(u16, [u8; 32]), Error> {
    let p = ProofView::new(proof)?;
    let digest = crate::statement::digest::<H>(pi, deployment, submitter, p.salt())?;
    let mut receipts = [FragmentReceipt { fragment: 0, transcript_state: [0u8; 32] }; NUM_FRAGMENTS];
    for (f, r) in receipts.iter_mut().enumerate() {
        *r = verify_fragment::<H>(&digest, proof, f)?;
    }
    finalize::<A, H>(proof, pi, deployment, submitter, &receipts)
}
