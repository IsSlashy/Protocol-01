//! The wire format as a whole (SPEC.md §7, §8, §10, §12.7 V1 and V9):
//!
//! - every byte of the fixed 98,496-byte layout belongs to exactly one named
//!   field, and the field elements of the IOP view add up to
//!   `zk::VIEW_DIMS` = 4,914 base-field dimensions (V1: a next-row block or
//!   any other extra opening would move this count);
//! - the fragments and the upload chunks tile the proof;
//! - (feature `test-air`) two honest proofs of one witness share no 8-byte
//!   word at an equal offset outside the structural constants (V9).

use p01_compact_v2::envelope::{chunk_len, BUFFER_ACCOUNT_BYTES, BUF_PROOF, CHUNKS_FULL};
use p01_compact_v2::layout::*;
use p01_compact_v2::params::*;
use p01_compact_v2::zk::VIEW_DIMS;

/// What a byte range carries. `dims` counts base-field dimensions of the IOP
/// view (a felt 1, an F_p^3 value 3); commitments, salts, paths, the nonce
/// and the header constants count 0.
struct Field {
    name: &'static str,
    start: usize,
    len: usize,
    dims: usize,
}

fn fields() -> Vec<Field> {
    let mut v = vec![
        Field { name: "magic", start: H_MAGIC, len: 4, dims: 0 },
        Field { name: "version", start: H_VERSION, len: 2, dims: 0 },
        Field { name: "shape", start: H_SHAPE, len: 2, dims: 0 },
        Field { name: "statement salt", start: H_SALT, len: 32, dims: 0 },
        Field { name: "trace cap", start: H_TRACE_CAP, len: COMMITMENT_BYTES, dims: 0 },
        Field { name: "quotient cap", start: H_QUOTIENT_CAP, len: COMMITMENT_BYTES, dims: 0 },
        Field { name: "T(z), T(z·g), chunks(z)", start: H_OOD, len: OOD_BYTES, dims: 3 * NUM_OOD_EVALS },
    ];
    for i in 1..=FRI_COMMITTED_LAYERS {
        v.push(Field { name: "FRI cap", start: h_fri_cap(i), len: COMMITMENT_BYTES, dims: 0 });
    }
    v.push(Field { name: "final polynomial", start: H_FINAL_POLY, len: FINAL_POLY_BYTES, dims: 3 * FINAL_POLY_LEN });
    v.push(Field { name: "nonce", start: H_POW_NONCE, len: 8, dims: 0 });
    for q in 0..NUM_QUERIES {
        let b = query_offset(q);
        v.push(Field { name: "trace row x_j", start: b + Q_TRACE_LO, len: ROW_BYTES, dims: TRACE_TREE_WIDTH });
        v.push(Field { name: "trace row -x_j", start: b + Q_TRACE_HI, len: ROW_BYTES, dims: TRACE_TREE_WIDTH });
        v.push(Field { name: "trace salt", start: b + Q_TRACE_SALT, len: SALT_BYTES, dims: 0 });
        v.push(Field { name: "trace path", start: b + Q_TRACE_PATH, len: PATH0_BYTES, dims: 0 });
        v.push(Field { name: "chunks x_j", start: b + Q_QUOT_LO, len: QROW_BYTES, dims: 3 * QUOTIENT_SEGMENTS });
        v.push(Field { name: "chunks -x_j", start: b + Q_QUOT_HI, len: QROW_BYTES, dims: 3 * QUOTIENT_SEGMENTS });
        v.push(Field { name: "quotient salt", start: b + Q_QUOT_SALT, len: SALT_BYTES, dims: 0 });
        v.push(Field { name: "quotient path", start: b + Q_QUOT_PATH, len: PATH0_BYTES, dims: 0 });
        for i in 1..=FRI_COMMITTED_LAYERS {
            v.push(Field { name: "FRI sibling", start: b + q_fri_sibling(i), len: EXT_BYTES, dims: 3 });
            v.push(Field { name: "FRI path", start: b + q_fri_path(i), len: fri_path_len(i) * NODE_BYTES, dims: 0 });
        }
    }
    v
}

#[test]
fn every_byte_has_one_named_field_and_the_view_is_4914_dimensions() {
    let f = fields();
    let mut owner = vec![None::<&str>; PROOF_BYTES];
    for x in &f {
        for (b, slot) in owner.iter_mut().enumerate().skip(x.start).take(x.len) {
            assert!(slot.is_none(), "byte {b} is in {} and in {}", slot.unwrap(), x.name);
            *slot = Some(x.name);
        }
    }
    let gaps: Vec<usize> = owner.iter().enumerate().filter(|(_, o)| o.is_none()).map(|(b, _)| b).take(5).collect();
    assert!(gaps.is_empty(), "bytes with no field: {gaps:?}");
    assert_eq!(f.iter().map(|x| x.len).sum::<usize>(), PROOF_BYTES);
    assert_eq!(PROOF_BYTES, 98_496);
    // V1: the IOP view on the wire, and the count SPEC §12.3 derives.
    let dims: usize = f.iter().map(|x| x.dims).sum();
    assert_eq!(dims, VIEW_DIMS);
    assert_eq!(dims, 4_914);
    // Per query: 62 constrained felts + 6 mask felts + 16 chunk values + 4 siblings.
    assert_eq!(2 * TRACE_TREE_WIDTH + 3 * 2 * QUOTIENT_SEGMENTS + 3 * FRI_COMMITTED_LAYERS, 128);
}

#[test]
fn a_next_row_block_would_move_the_view_count() {
    // The mutation SPEC §12.7 V1 names: two more 31-felt rows per query (the
    // T(g·x) openings v1 published, F69) change the count, so V1 catches them.
    let with_next_rows: usize = fields().iter().map(|x| x.dims).sum::<usize>() + NUM_QUERIES * 2 * CONSTRAINED_COLUMNS;
    assert_ne!(with_next_rows, VIEW_DIMS);
}

#[test]
fn fragments_and_chunks_tile_the_proof() {
    let mut end = HEADER_BYTES;
    for f in 0..NUM_FRAGMENTS {
        let (s, e) = fragment_range(f);
        assert_eq!(s, end);
        assert_eq!(s, query_offset(f * QUERIES_PER_FRAGMENT));
        assert_eq!(e - s, QUERIES_PER_FRAGMENT * QUERY_BYTES);
        end = e;
    }
    assert_eq!(end, PROOF_BYTES);
    let mut end = 0;
    for c in 0..NUM_CHUNKS {
        let (s, e) = chunk_range(c);
        assert_eq!((s, e - s), (end, chunk_len(c)));
        assert_eq!(s, c * CHUNK_BYTES, "chunk {c} lands at a fixed offset (order-free upload)");
        end = e;
    }
    assert_eq!(end, PROOF_BYTES);
    assert_eq!((NUM_CHUNKS, chunk_len(NUM_CHUNKS - 1)), (26, 2_496));
    assert_eq!(CHUNKS_FULL.count_ones() as usize, NUM_CHUNKS);
    assert_eq!(BUFFER_ACCOUNT_BYTES, BUF_PROOF + PROOF_BYTES);
    assert_eq!(BUFFER_ACCOUNT_BYTES, 98_560);
    // Magic ‖ version ‖ shape fill the 8-byte word at offset 0; every other field is
    // a whole number of 8-byte words at an 8-byte offset.
    assert_eq!(H_SALT, 8);
    for x in fields().iter().filter(|x| x.start >= H_SALT) {
        assert_eq!((x.start % 8, x.len % 8), (0, 0), "{} at {}", x.name, x.start);
    }
}

#[cfg(feature = "test-air")]
mod common;

/// V9: fresh randomness per proof. Two honest proofs of ONE witness and one
/// statement share no 8-byte word at an equal offset, except the structural
/// ones: magic ‖ version ‖ shape (offset 0) and the grinding nonce, which is a
/// small number whose upper bytes are zero in every proof.
#[cfg(feature = "test-air")]
#[test]
fn two_proofs_of_one_witness_share_no_word_outside_the_structural_constants() {
    let shared = |a: &[u8], b: &[u8]| -> Vec<usize> {
        (0..PROOF_BYTES).step_by(8).filter(|&off| a[off..off + 8] == b[off..off + 8]).collect()
    };
    let a = common::prove_spend(9, 0).expect("honest");
    let b = common::prove_spend(9, 1).expect("honest");
    let mut s = shared(&a, &b);
    assert!(s.contains(&H_MAGIC), "the structural word is the same in every proof");
    s.retain(|&off| off != H_MAGIC && off != H_POW_NONCE);
    assert!(s.is_empty(), "equal words at offsets {s:?}");
    // Positive control: the same randomness twice (the deterministic test
    // source replayed from one seed) gives the same proof, and the instrument
    // sees every word shared. Randomness reused by a prover would show here.
    let a2 = common::prove_spend(9, 0).expect("honest");
    assert_eq!(shared(&a, &a2).len(), PROOF_BYTES / 8);
}
