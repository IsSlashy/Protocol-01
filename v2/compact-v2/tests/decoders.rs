//! The decoders of `proof.rs` refuse a non-canonical field element, never
//! reduce it (audit F28), and report where it sits (SPEC.md §7). A buffer
//! with a valid magic, version and shape and zeros elsewhere is a
//! `ProofView`. Each test writes a value >= p into one limb of one decoded
//! position, and expects `Error::NonCanonical { offset }` from the decoder
//! that reads it, where `offset` is the felt's own offset for a trace-tree
//! value and the offset of the 24-byte value for an F_p^3 value. It then
//! writes p - 1, the largest canonical value, and expects the decoder to
//! accept it. Every decoded position of the wire is covered: the trace-tree
//! rows at x_j and -x_j (31 constrained felts and R's 3 mask felts), the 8
//! chunk values at x_j and -x_j, the sibling of each committed FRI layer, in
//! every query; the 70 OOD values and the 32 final coefficients.
//!
//! `tests/verifier_checks.rs` shows the same refusal inside a fragment, where
//! a reducing decoder would let a non-canonical FRI sibling through.

use p01_compact_v2::layout::*;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::Error;
use p01_ext3::MODULUS;

/// Non-canonical values that fit in 8 bytes, cycled over the positions.
const NON_CANONICAL: [u64; 4] = [MODULUS, MODULUS + 1, u64::MAX - 1, u64::MAX];

fn blank() -> Vec<u8> {
    let mut b = vec![0u8; PROOF_BYTES];
    b[H_MAGIC..H_VERSION].copy_from_slice(&MAGIC);
    b[H_VERSION..H_VERSION + 2].copy_from_slice(&VERSION.to_le_bytes());
    b[H_SHAPE..H_SHAPE + 2].copy_from_slice(&SHAPE_R.to_le_bytes());
    b
}

fn put(b: &mut [u8], off: usize, v: u64) {
    b[off..off + 8].copy_from_slice(&v.to_le_bytes());
}

/// Writes a non-canonical limb at `limb_off`, expects `decode` to refuse it
/// at `reported`, then writes p - 1 there, expects `decode` to accept, and
/// restores the zero.
fn refused_then_accepted(
    b: &mut [u8],
    k: &mut usize,
    limb_off: usize,
    reported: usize,
    what: &str,
    decode: impl Fn(&ProofView<'_>) -> Result<(), Error>,
) {
    put(b, limb_off, NON_CANONICAL[*k % NON_CANONICAL.len()]);
    *k += 1;
    assert_eq!(decode(&ProofView::new(b).unwrap()), Err(Error::NonCanonical { offset: reported }), "{what}");
    put(b, limb_off, MODULUS - 1);
    assert_eq!(decode(&ProofView::new(b).unwrap()), Ok(()), "{what}: p - 1 is canonical");
    put(b, limb_off, 0);
}

#[test]
fn a_blank_proof_decodes_everywhere() {
    let b = blank();
    let p = ProofView::new(&b).unwrap();
    assert!(p.ood_frame().is_ok() && p.final_poly().is_ok());
    for i in 0..NUM_QUERIES {
        let v = p.query(i);
        assert!(v.trace_lo().is_ok() && v.trace_hi().is_ok() && v.quot_lo().is_ok() && v.quot_hi().is_ok());
        assert!((1..=FRI_COMMITTED_LAYERS).all(|l| v.fri_sibling(l).is_ok()));
    }
}

#[test]
fn every_trace_tree_felt_is_refused_at_its_own_offset() {
    let mut b = blank();
    let mut k = 0;
    for i in 0..NUM_QUERIES {
        for (slot, point) in [(Q_TRACE_LO, "x_j"), (Q_TRACE_HI, "-x_j")] {
            for c in 0..TRACE_TREE_WIDTH {
                let off = query_offset(i) + slot + c * FELT_BYTES;
                let kind = if c < CONSTRAINED_COLUMNS { "constrained" } else { "mask" };
                let what = format!("query {i}, row at {point}, {kind} felt {c}");
                refused_then_accepted(&mut b, &mut k, off, off, &what, |p| {
                    let v = p.query(i);
                    if slot == Q_TRACE_LO { v.trace_lo().map(|_| ()) } else { v.trace_hi().map(|_| ()) }
                });
            }
        }
    }
    assert_eq!(k, NUM_QUERIES * 2 * TRACE_TREE_WIDTH);
}

#[test]
fn every_chunk_value_is_refused_at_its_offset() {
    let mut b = blank();
    let mut k = 0;
    for i in 0..NUM_QUERIES {
        for (slot, point) in [(Q_QUOT_LO, "x_j"), (Q_QUOT_HI, "-x_j")] {
            for j in 0..QUOTIENT_SEGMENTS {
                let off = query_offset(i) + slot + j * EXT_BYTES;
                for limb in 0..3 {
                    let what = format!("query {i}, chunk {j} at {point}, limb {limb}");
                    refused_then_accepted(&mut b, &mut k, off + limb * FELT_BYTES, off, &what, |p| {
                        let v = p.query(i);
                        if slot == Q_QUOT_LO { v.quot_lo().map(|_| ()) } else { v.quot_hi().map(|_| ()) }
                    });
                }
            }
        }
    }
    assert_eq!(k, NUM_QUERIES * 2 * QUOTIENT_SEGMENTS * 3);
}

#[test]
fn every_fri_sibling_is_refused_at_its_offset() {
    let mut b = blank();
    let mut k = 0;
    for i in 0..NUM_QUERIES {
        for l in 1..=FRI_COMMITTED_LAYERS {
            let off = query_offset(i) + q_fri_sibling(l);
            for limb in 0..3 {
                let what = format!("query {i}, layer {l} sibling, limb {limb}");
                refused_then_accepted(&mut b, &mut k, off + limb * FELT_BYTES, off, &what, |p| {
                    p.query(i).fri_sibling(l).map(|_| ())
                });
            }
        }
    }
    assert_eq!(k, NUM_QUERIES * FRI_COMMITTED_LAYERS * 3);
}

#[test]
fn every_ood_value_and_final_coefficient_is_refused_at_its_offset() {
    let mut b = blank();
    let mut k = 0;
    for e in 0..NUM_OOD_EVALS {
        let off = H_OOD + e * EXT_BYTES;
        for limb in 0..3 {
            let what = format!("OOD value {e}, limb {limb}");
            refused_then_accepted(&mut b, &mut k, off + limb * FELT_BYTES, off, &what, |p| p.ood_frame().map(|_| ()));
        }
    }
    for c in 0..FINAL_POLY_LEN {
        let off = H_FINAL_POLY + c * EXT_BYTES;
        for limb in 0..3 {
            let what = format!("final coefficient {c}, limb {limb}");
            refused_then_accepted(&mut b, &mut k, off + limb * FELT_BYTES, off, &what, |p| p.final_poly().map(|_| ()));
        }
    }
    assert_eq!(k, (NUM_OOD_EVALS + FINAL_POLY_LEN) * 3);
}
