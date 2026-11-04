//! The decoders of `proof.rs` refuse a non-canonical field element, never
//! reduce it (audit F28), and report where it sits (SPEC.md §7), on each proof
//! shape. A buffer with a valid magic, version and shape and zeros elsewhere
//! is a `ProofView`. Each test writes a value >= p into one limb of one
//! decoded position, and expects `Error::NonCanonical { offset }` from the
//! decoder that reads it, where `offset` is the felt's own offset for a
//! trace-tree value and the offset of the 32-byte value for an F_p^4 value. It
//! then writes p - 1, the largest canonical value, and expects the decoder to
//! accept it. Every decoded position of the wire is covered: the trace-tree
//! rows at x_j and -x_j (w_c constrained felts and R's 4 mask felts), the k
//! chunk values at x_j and -x_j, the sibling of each committed FRI layer, in
//! every query; the OOD values and the final coefficients.
//!
//! `tests/verifier_checks.rs` shows the same refusal inside a fragment, where
//! a reducing decoder would let a non-canonical FRI sibling through.

#[macro_use]
mod each_shape;

use each_shape::Expect;
use p01_compact_v2::layout::*;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::{Error, Shape};
use p01_compact_v2::MODULUS;

/// Limbs of an F_p^4 value on the wire (SPEC.md §7), written here, not read
/// from the crate: every limb, the fourth included, must be refused alone.
const EXT_LIMBS: usize = 4;

/// Non-canonical values that fit in 8 bytes, cycled over the positions.
const NON_CANONICAL: [u64; 4] = [MODULUS, MODULUS + 1, u64::MAX - 1, u64::MAX];

fn blank<S: Shape>() -> Vec<u8> {
    let mut b = vec![0u8; S::PROOF_BYTES];
    b[H_MAGIC..H_VERSION].copy_from_slice(&MAGIC);
    b[H_VERSION..H_VERSION + 2].copy_from_slice(&VERSION.to_le_bytes());
    b[H_SHAPE..H_SHAPE + 2].copy_from_slice(&S::SHAPE_ID.to_le_bytes());
    b
}

fn put(b: &mut [u8], off: usize, v: u64) {
    b[off..off + 8].copy_from_slice(&v.to_le_bytes());
}

/// Writes a non-canonical limb at `limb_off`, expects `decode` to refuse it
/// at `reported`, then writes p - 1 there, expects `decode` to accept, and
/// restores the zero.
fn refused_then_accepted<S: Shape>(
    b: &mut [u8],
    k: &mut usize,
    limb_off: usize,
    reported: usize,
    what: &str,
    decode: impl Fn(&ProofView<'_, S>) -> Result<(), Error>,
) {
    put(b, limb_off, NON_CANONICAL[*k % NON_CANONICAL.len()]);
    *k += 1;
    assert_eq!(decode(&ProofView::<S>::new(b).unwrap()), Err(Error::NonCanonical { offset: reported }), "{what}");
    put(b, limb_off, MODULUS - 1);
    assert_eq!(decode(&ProofView::<S>::new(b).unwrap()), Ok(()), "{what}: p - 1 is canonical");
    put(b, limb_off, 0);
}

shape_tests!(
    a_blank_proof_decodes_everywhere,
    every_trace_tree_felt_is_refused_at_its_own_offset,
    every_chunk_value_is_refused_at_its_offset,
    every_fri_sibling_is_refused_at_its_offset,
    every_ood_value_and_final_coefficient_is_refused_at_its_offset,
);

fn a_blank_proof_decodes_everywhere<S: Expect>() {
    let b = blank::<S>();
    let p = ProofView::<S>::new(&b).unwrap();
    assert!(p.ood_frame().is_ok() && p.final_poly().is_ok());
    for i in 0..S::SPEC_NUM_QUERIES {
        let v = p.query(i);
        assert!(v.trace_lo().is_ok() && v.trace_hi().is_ok() && v.quot_lo().is_ok() && v.quot_hi().is_ok());
        assert!((1..=FRI_COMMITTED_LAYERS).all(|l| v.fri_sibling(l).is_ok()));
    }
    // Another shape's field, the length of another shape: refused.
    let mut other = b.clone();
    other[H_SHAPE] ^= 0x03;
    assert!(matches!(ProofView::<S>::new(&other), Err(Error::BadShape { .. })));
    assert!(matches!(ProofView::<S>::new(&b[..S::PROOF_BYTES - 1]), Err(Error::WrongLength { .. })));
}

fn every_trace_tree_felt_is_refused_at_its_own_offset<S: Expect>() {
    let mut b = blank::<S>();
    let mut k = 0;
    for i in 0..S::NUM_QUERIES {
        for (slot, point) in [(Q_TRACE_LO, "x_j"), (S::Q_TRACE_HI, "-x_j")] {
            for c in 0..S::TRACE_TREE_WIDTH {
                let off = query_offset::<S>(i) + slot + c * FELT_BYTES;
                let kind = if c < S::CONSTRAINED_COLUMNS { "constrained" } else { "mask" };
                let what = format!("query {i}, row at {point}, {kind} felt {c}");
                refused_then_accepted::<S>(&mut b, &mut k, off, off, &what, |p| {
                    let v = p.query(i);
                    if slot == Q_TRACE_LO { v.trace_lo().map(|_| ()) } else { v.trace_hi().map(|_| ()) }
                });
            }
        }
    }
    assert_eq!(k, S::SPEC_NUM_QUERIES * 2 * S::SPEC_TRACE_TREE_WIDTH);
}

fn every_chunk_value_is_refused_at_its_offset<S: Expect>() {
    let mut b = blank::<S>();
    let mut k = 0;
    for i in 0..S::NUM_QUERIES {
        for (slot, point) in [(S::Q_QUOT_LO, "x_j"), (S::Q_QUOT_HI, "-x_j")] {
            for j in 0..QUOTIENT_SEGMENTS {
                let off = query_offset::<S>(i) + slot + j * 32;
                for limb in 0..EXT_LIMBS {
                    let what = format!("query {i}, chunk {j} at {point}, limb {limb}");
                    refused_then_accepted::<S>(&mut b, &mut k, off + limb * FELT_BYTES, off, &what, |p| {
                        let v = p.query(i);
                        if slot == S::Q_QUOT_LO { v.quot_lo().map(|_| ()) } else { v.quot_hi().map(|_| ()) }
                    });
                }
            }
        }
    }
    assert_eq!(k, S::SPEC_NUM_QUERIES * 2 * QUOTIENT_SEGMENTS * EXT_LIMBS);
}

fn every_fri_sibling_is_refused_at_its_offset<S: Expect>() {
    let mut b = blank::<S>();
    let mut k = 0;
    for i in 0..S::NUM_QUERIES {
        for l in 1..=FRI_COMMITTED_LAYERS {
            let off = query_offset::<S>(i) + q_fri_sibling::<S>(l);
            for limb in 0..EXT_LIMBS {
                let what = format!("query {i}, layer {l} sibling, limb {limb}");
                refused_then_accepted::<S>(&mut b, &mut k, off + limb * FELT_BYTES, off, &what, |p| {
                    p.query(i).fri_sibling(l).map(|_| ())
                });
            }
        }
    }
    assert_eq!(k, S::SPEC_NUM_QUERIES * FRI_COMMITTED_LAYERS * EXT_LIMBS);
}

fn every_ood_value_and_final_coefficient_is_refused_at_its_offset<S: Expect>() {
    let mut b = blank::<S>();
    let mut k = 0;
    for e in 0..S::NUM_OOD_EVALS {
        let off = H_OOD + e * 32;
        for limb in 0..EXT_LIMBS {
            let what = format!("OOD value {e}, limb {limb}");
            refused_then_accepted::<S>(&mut b, &mut k, off + limb * FELT_BYTES, off, &what, |p| p.ood_frame().map(|_| ()));
        }
    }
    for c in 0..S::FINAL_POLY_LEN {
        let off = S::H_FINAL_POLY + c * 32;
        for limb in 0..EXT_LIMBS {
            let what = format!("final coefficient {c}, limb {limb}");
            refused_then_accepted::<S>(&mut b, &mut k, off + limb * FELT_BYTES, off, &what, |p| p.final_poly().map(|_| ()));
        }
    }
    assert_eq!(k, (S::SPEC_NUM_OOD_EVALS + S::SPEC_FINAL_POLY_LEN) * EXT_LIMBS);
}
