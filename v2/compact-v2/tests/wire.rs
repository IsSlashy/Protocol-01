//! The wire format as a whole (SPEC.md §7, §8, §10, §12.7 V1 and V9), on
//! each proof shape:
//!
//! - every byte of the fixed-length layout belongs to exactly one named field,
//!   and the field elements of the IOP view add up to `S::VIEW_DIMS`
//!   base-field dimensions (V1: a next-row block or any other extra opening
//!   would move this count);
//! - the fragments tile the proof, and the upload chunks tile the payload
//!   (the proof, then the output records of the shape);
//! - (feature `test-air`) two honest proofs of one witness share no 8-byte
//!   word at an equal offset outside the structural constants (V9).

#[macro_use]
mod each_shape;

use each_shape::Expect;
use p01_compact_v2::envelope::{buf_record, buffer_account_bytes, chunk_len, BUF_PROOF};
use p01_compact_v2::layout::*;
use p01_compact_v2::params::*;
use p01_compact_v2::shape::fragment_queries;
use p01_compact_v2::Shape;

/// What a byte range carries. `dims` counts base-field dimensions of the IOP
/// view (a felt 1, an F_p^4 value E = 4); commitments, salts, paths, the nonce
/// and the header constants count 0.
/// Base-field dimensions of one F_p^4 value, written here, not read from the crate.
const E: usize = 4;

struct Field {
    name: &'static str,
    start: usize,
    len: usize,
    dims: usize,
}

fn fields<S: Shape>() -> Vec<Field> {
    let mut v = vec![
        Field { name: "magic", start: H_MAGIC, len: 4, dims: 0 },
        Field { name: "version", start: H_VERSION, len: 2, dims: 0 },
        Field { name: "shape", start: H_SHAPE, len: 2, dims: 0 },
        Field { name: "statement salt", start: H_SALT, len: 32, dims: 0 },
        Field { name: "trace cap", start: H_TRACE_CAP, len: COMMITMENT_BYTES, dims: 0 },
        Field { name: "quotient cap", start: H_QUOTIENT_CAP, len: COMMITMENT_BYTES, dims: 0 },
        Field { name: "T(z), T(z·g), chunks(z)", start: H_OOD, len: S::OOD_BYTES, dims: E * S::NUM_OOD_EVALS },
    ];
    for i in 1..=FRI_COMMITTED_LAYERS {
        v.push(Field { name: "FRI cap", start: h_fri_cap::<S>(i), len: COMMITMENT_BYTES, dims: 0 });
    }
    v.push(Field { name: "final polynomial", start: S::H_FINAL_POLY, len: S::FINAL_POLY_BYTES, dims: E * S::FINAL_POLY_LEN });
    v.push(Field { name: "nonce", start: S::H_POW_NONCE, len: 8, dims: 0 });
    for q in 0..S::NUM_QUERIES {
        let b = query_offset::<S>(q);
        v.push(Field { name: "trace row x_j", start: b + Q_TRACE_LO, len: S::ROW_BYTES, dims: S::TRACE_TREE_WIDTH });
        v.push(Field { name: "trace row -x_j", start: b + S::Q_TRACE_HI, len: S::ROW_BYTES, dims: S::TRACE_TREE_WIDTH });
        v.push(Field { name: "trace salt", start: b + S::Q_TRACE_SALT, len: SALT_BYTES, dims: 0 });
        v.push(Field { name: "trace path", start: b + S::Q_TRACE_PATH, len: S::PATH0_BYTES, dims: 0 });
        v.push(Field { name: "chunks x_j", start: b + S::Q_QUOT_LO, len: QROW_BYTES, dims: E * QUOTIENT_SEGMENTS });
        v.push(Field { name: "chunks -x_j", start: b + S::Q_QUOT_HI, len: QROW_BYTES, dims: E * QUOTIENT_SEGMENTS });
        v.push(Field { name: "quotient salt", start: b + S::Q_QUOT_SALT, len: SALT_BYTES, dims: 0 });
        v.push(Field { name: "quotient path", start: b + S::Q_QUOT_PATH, len: S::PATH0_BYTES, dims: 0 });
        for i in 1..=FRI_COMMITTED_LAYERS {
            v.push(Field { name: "FRI sibling", start: b + q_fri_sibling::<S>(i), len: EXT_BYTES, dims: E });
            v.push(Field { name: "FRI path", start: b + q_fri_path::<S>(i), len: fri_path_len::<S>(i) * NODE_BYTES, dims: 0 });
        }
    }
    v
}

shape_tests!(
    every_byte_has_one_named_field_and_the_view_is_the_counted_dimensions,
    a_next_row_block_would_move_the_view_count,
    fragments_and_chunks_tile_the_proof_and_the_payload,
);

fn every_byte_has_one_named_field_and_the_view_is_the_counted_dimensions<S: Expect>() {
    let f = fields::<S>();
    let mut owner = vec![None::<&str>; S::PROOF_BYTES];
    for x in &f {
        for (b, slot) in owner.iter_mut().enumerate().skip(x.start).take(x.len) {
            assert!(slot.is_none(), "byte {b} is in {} and in {}", slot.unwrap(), x.name);
            *slot = Some(x.name);
        }
    }
    let gaps: Vec<usize> = owner.iter().enumerate().filter(|(_, o)| o.is_none()).map(|(b, _)| b).take(5).collect();
    assert!(gaps.is_empty(), "bytes with no field: {gaps:?}");
    assert_eq!(f.iter().map(|x| x.len).sum::<usize>(), S::PROOF_BYTES);
    assert_eq!(S::PROOF_BYTES, S::SPEC_PROOF_BYTES);
    // V1: the IOP view on the wire, and the count SPEC §12.3 derives.
    let dims: usize = f.iter().map(|x| x.dims).sum();
    assert_eq!(dims, S::VIEW_DIMS);
    assert_eq!(dims, S::SPEC_VIEW_DIMS);
    // Per query: 2 w_c constrained felts + 8 mask felts + 16 chunk values + 4 siblings.
    assert_eq!(2 * S::TRACE_TREE_WIDTH + E * 2 * QUOTIENT_SEGMENTS + E * FRI_COMMITTED_LAYERS, S::SPEC_DIMS_PER_QUERY);
}

fn a_next_row_block_would_move_the_view_count<S: Expect>() {
    // The mutation SPEC §12.7 V1 names: two more w_c-felt rows per query (the
    // T(g·x) openings v1 published, F69) change the count, so V1 catches them.
    let with_next_rows: usize =
        fields::<S>().iter().map(|x| x.dims).sum::<usize>() + S::NUM_QUERIES * 2 * S::CONSTRAINED_COLUMNS;
    assert_ne!(with_next_rows, S::VIEW_DIMS);
}

fn fragments_and_chunks_tile_the_proof_and_the_payload<S: Expect>() {
    let mut end = S::HEADER_BYTES;
    for f in 0..S::NUM_FRAGMENTS {
        let (s, e) = fragment_range::<S>(f);
        let (qs, qe) = fragment_queries::<S>(f);
        assert_eq!(s, end);
        assert_eq!(s, query_offset::<S>(qs));
        assert_eq!(e - s, (qe - qs) * S::QUERY_BYTES);
        end = e;
    }
    assert_eq!(end, S::PROOF_BYTES);
    assert_eq!(fragment_range::<S>(0).1 - fragment_range::<S>(0).0, S::SPEC_FRAGMENT_BYTES);
    // The payload is the proof, then the shape's output records.
    assert_eq!(S::PAYLOAD_BYTES, S::PROOF_BYTES + S::SPEC_RECORDS * RECORD_BYTES);
    assert_eq!(S::PAYLOAD_BYTES, S::SPEC_PAYLOAD_BYTES);
    for r in 0..S::RECORDS {
        assert_eq!(buf_record::<S>(r), BUF_PROOF + S::PROOF_BYTES + r * 1_344, "record {r}");
    }
    let mut end = 0;
    for c in 0..S::NUM_CHUNKS {
        let (s, e) = chunk_range::<S>(c);
        assert_eq!((s, e - s), (end, chunk_len::<S>(c)));
        assert_eq!(s, c * CHUNK_BYTES, "chunk {c} lands at a fixed offset (order-free upload)");
        end = e;
    }
    assert_eq!(end, S::PAYLOAD_BYTES);
    assert_eq!((S::NUM_CHUNKS, chunk_len::<S>(S::NUM_CHUNKS - 1)), (S::SPEC_NUM_CHUNKS, S::SPEC_LAST_CHUNK_BYTES));
    assert_eq!(S::CHUNKS_FULL.count_ones() as usize, S::NUM_CHUNKS);
    assert_eq!(buffer_account_bytes::<S>(), BUF_PROOF + S::PAYLOAD_BYTES);
    assert_eq!(buffer_account_bytes::<S>(), S::SPEC_BUFFER_ACCOUNT_BYTES);
    // Magic ‖ version ‖ shape fill the 8-byte word at offset 0; every other field is
    // a whole number of 8-byte words at an 8-byte offset.
    assert_eq!(H_SALT, 8);
    for x in fields::<S>().iter().filter(|x| x.start >= H_SALT) {
        assert_eq!((x.start % 8, x.len % 8), (0, 0), "{} at {}", x.name, x.start);
    }
}

#[cfg(feature = "test-air")]
mod common;

#[cfg(feature = "test-air")]
shape_tests!(two_proofs_of_one_witness_share_no_word_outside_the_structural_constants);

/// V9: fresh randomness per proof. Two honest proofs of ONE witness and one
/// statement share no 8-byte word at an equal offset, except the structural
/// ones: magic ‖ version ‖ shape (offset 0) and the grinding nonce, which is a
/// small number whose upper bytes are zero in every proof.
#[cfg(feature = "test-air")]
fn two_proofs_of_one_witness_share_no_word_outside_the_structural_constants<S: common::Fixture>() {
    let shared = |a: &[u8], b: &[u8]| -> Vec<usize> {
        (0..S::PROOF_BYTES).step_by(8).filter(|&off| a[off..off + 8] == b[off..off + 8]).collect()
    };
    let a = common::prove_main::<S>(9, 0).expect("honest");
    let b = common::prove_main::<S>(9, 1).expect("honest");
    let mut s = shared(&a, &b);
    assert!(s.contains(&H_MAGIC), "the structural word is the same in every proof");
    s.retain(|&off| off != H_MAGIC && off != S::H_POW_NONCE);
    assert!(s.is_empty(), "equal words at offsets {s:?}");
    // Positive control: the same randomness twice (the deterministic test
    // source replayed from one seed) gives the same proof, and the instrument
    // sees every word shared. Randomness reused by a prover would show here.
    let a2 = common::prove_main::<S>(9, 0).expect("honest");
    assert_eq!(shared(&a, &a2).len(), S::PROOF_BYTES / 8);
}
