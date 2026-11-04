//! The proof shape (WP4b, lane ext4; SPEC.md §2, §19): what profile V61's
//! descriptor is, that every derived constant is the one SPEC states (as
//! literal numbers in `each_shape::Expect`), that the storage types have the
//! lengths of their constants, that V61's q follows the calculator rule of
//! FRONTIER.md §3 and its fragments the rule of at most 4 queries, and that
//! a proof of a removed F_p^3 shape (R, V48, V36) is never read as a V61
//! proof.

#[macro_use]
mod each_shape;

use each_shape::Expect;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::shape::{fragment_queries, shape_is_valid, storage_matches, FixedArray};
use p01_compact_v2::statement::PublicStatement;
use p01_compact_v2::verify::FragmentReceipt;
use p01_compact_v2::{Error, Ext, Felt, Shape};

shape_tests!(
    the_descriptor_and_every_derived_constant_are_the_spec_numbers,
    the_storage_types_have_the_lengths_of_their_constants,
    every_query_is_in_exactly_one_non_empty_fragment,
);

fn the_descriptor_and_every_derived_constant_are_the_spec_numbers<S: Expect>() {
    // The descriptor.
    assert_eq!(S::TRACE_LEN, S::SPEC_TRACE_LEN);
    assert_eq!(S::CONSTRAINED_COLUMNS, S::SPEC_CONSTRAINED_COLUMNS);
    assert_eq!(S::NUM_QUERIES, S::SPEC_NUM_QUERIES);
    assert_eq!(S::NUM_FRAGMENTS, S::SPEC_NUM_FRAGMENTS);
    assert_eq!(S::PI_FELTS, S::SPEC_PI_FELTS);
    assert_eq!(S::NUM_COMPOSITION_COEFFS, S::SPEC_NUM_COMPOSITION_COEFFS);
    assert_eq!(S::RECORDS, S::SPEC_RECORDS);
    assert_eq!((S::SHAPE_ID, S::AIR_ID), (S::SPEC_SHAPE_ID, S::SPEC_AIR_ID));
    assert_eq!(S::MAX_WITNESS_ROWS, S::SPEC_MAX_WITNESS_ROWS);
    // SPEC §2.
    assert_eq!(S::LDE_SIZE, S::SPEC_LDE_SIZE);
    assert_eq!(S::TRACE_TREE_WIDTH, S::SPEC_TRACE_TREE_WIDTH);
    assert_eq!(S::QUERIES_PER_FRAGMENT, S::SPEC_QUERIES_PER_FRAGMENT);
    assert_eq!((S::QUOTIENT_RANDOMIZER_LEN, S::QUOTIENT_STRIDE), (S::SPEC_QUOTIENT_RANDOMIZER_LEN, S::SPEC_QUOTIENT_STRIDE));
    assert_eq!(S::COMPOSITION_DEGREE_BOUND, S::SPEC_COMPOSITION_DEGREE_BOUND);
    assert_eq!((S::FINAL_DOMAIN, S::FINAL_POLY_LEN), (S::SPEC_FINAL_DOMAIN, S::SPEC_FINAL_POLY_LEN));
    assert_eq!((S::NUM_OOD_EVALS, S::NUM_DEEP_COEFFS), (S::SPEC_NUM_OOD_EVALS, S::SPEC_NUM_DEEP_COEFFS));
    assert_eq!(S::BATCHED_FUNCTIONS, S::SPEC_NUM_DEEP_COEFFS);
    assert_eq!(S::BETA0_INDEX, S::SPEC_NUM_DEEP_COEFFS - 1);
    // The rules that hold for every shape (SPEC §2, §12.2): every committed
    // polynomial below n, h_p = 2q + 1, m = n - h_p, 5 folds to n / 32.
    assert_eq!(S::QUOTIENT_RANDOMIZER_LEN, 2 * S::NUM_QUERIES + 1);
    assert_eq!(S::QUOTIENT_STRIDE + S::QUOTIENT_RANDOMIZER_LEN, S::TRACE_LEN);
    assert_eq!(S::COMPOSITION_DEGREE_BOUND, 7 * S::QUOTIENT_STRIDE + S::TRACE_LEN);
    assert_eq!(S::FRI_DEGREE_BOUND, S::TRACE_LEN);
    assert_eq!(S::FINAL_POLY_LEN * 32, S::TRACE_LEN);
    assert_eq!(S::LDE_SIZE, 32 * S::TRACE_LEN);
    assert_eq!(S::MASK_ROWS_MIN, 4 * S::NUM_QUERIES + 2 * 4, "b = 4q + 2e, e = 4");
    // SPEC §7 and §10.
    assert_eq!((S::HEADER_BYTES, S::QUERY_BYTES, S::PROOF_BYTES), (S::SPEC_HEADER_BYTES, S::SPEC_QUERY_BYTES, S::SPEC_PROOF_BYTES));
    assert_eq!((S::PAYLOAD_BYTES, S::NUM_CHUNKS), (S::SPEC_PAYLOAD_BYTES, S::SPEC_NUM_CHUNKS));
    // The shape is valid and pinned.
    assert!(shape_is_valid::<S>());
    assert!(storage_matches::<S>());
    // The transcript's own check of the shape accepts it.
    assert!(p01_transcript_v2::StarkTranscript::<p01_transcript_v2::Sha2Backend>::new(&[1u8; 32], transcript_params::<S>()).is_ok());
}

fn the_storage_types_have_the_lengths_of_their_constants<S: Expect>() {
    assert_eq!(<S::Cols as FixedArray<Ext>>::LEN, S::SPEC_CONSTRAINED_COLUMNS);
    assert_eq!(<S::Row as FixedArray<Felt>>::LEN, S::SPEC_TRACE_TREE_WIDTH);
    assert_eq!(<S::Alphas as FixedArray<Ext>>::LEN, S::SPEC_NUM_COMPOSITION_COEFFS);
    assert_eq!(<S::DeepDraw as FixedArray<Ext>>::LEN, S::SPEC_NUM_DEEP_COEFFS);
    assert_eq!(<S::Positions as FixedArray<u64>>::LEN, S::SPEC_NUM_QUERIES);
    assert_eq!(<S::PiFelts as FixedArray<Felt>>::LEN, S::SPEC_PI_FELTS);
    assert_eq!(<S::PiLimbs as FixedArray<u64>>::LEN, S::SPEC_PI_FELTS);
    assert_eq!(<S::FinalPoly as FixedArray<Ext>>::LEN, S::SPEC_FINAL_POLY_LEN);
    assert_eq!(<S::Receipts as FixedArray<FragmentReceipt>>::LEN, S::SPEC_NUM_FRAGMENTS);
    // `filled` gives the array of that length.
    assert_eq!(S::Cols::filled(Ext::ONE).as_ref().len(), S::SPEC_CONSTRAINED_COLUMNS);
    assert!(S::Row::filled(Felt::ONE).as_ref().iter().all(|v| *v == Felt::ONE));
}

fn every_query_is_in_exactly_one_non_empty_fragment<S: Expect>() {
    let mut owner = vec![None; S::NUM_QUERIES];
    for f in 0..S::NUM_FRAGMENTS {
        let (a, b) = fragment_queries::<S>(f);
        assert!(b > a && b - a <= S::QUERIES_PER_FRAGMENT, "fragment {f}: queries {a}..{b}");
        for (q, o) in owner.iter_mut().enumerate().take(b).skip(a) {
            assert!(o.is_none(), "query {q} in two fragments");
            *o = Some(f);
        }
    }
    assert!(owner.iter().all(|o| o.is_some()), "every query has a fragment");
}

/// The rule of FRONTIER.md §3 (lane ext4, 2026-11-03): q is the smallest
/// query count whose quantum line reaches the SHA-256 ceiling 256/3 at e = 4,
/// blowup 32, g = 20; `tools/security-levels/tests/v2_format.rs` recomputes
/// it with the calculator itself. The fragments follow q and the measured
/// compute units: at most `V61_QUERIES_PER_FRAGMENT_MAX` queries each.
#[test]
fn v61_queries_and_fragments_follow_their_rules() {
    assert_eq!((V61_QUERIES, ProfileV61::NUM_QUERIES), (61, 61));
    assert_eq!(ProfileV61::CONSTRAINED_COLUMNS, V61_CONSTRAINED_COLUMNS);
    assert_eq!(V61_QUERIES_PER_FRAGMENT_MAX, 4);
    assert_eq!(ProfileV61::NUM_FRAGMENTS, v61_fragments(ProfileV61::NUM_QUERIES));
    assert_eq!((v61_fragments(60), v61_fragments(61), v61_fragments(64), v61_fragments(65)), (15, 16, 16, 17));
    let (q, f) = (ProfileV61::NUM_QUERIES, ProfileV61::NUM_FRAGMENTS);
    let qpf = q.div_ceil(f);
    assert!(qpf <= V61_QUERIES_PER_FRAGMENT_MAX && (f - 1) * qpf < q, "q {q}: {f} fragments of at most {qpf}");
    // 15 full fragments of 4 and a last one of 1.
    assert_eq!(fragment_queries::<ProfileV61>(14), (56, 60));
    assert_eq!(fragment_queries::<ProfileV61>(15), (60, 61));
}

/// FRONTIER.md §4 (lane ext4, 2026-11-03), row by row: the VJS shape at
/// e = 4, q = 61, g = 20. b = 4q + 2e = 252 mask rows, h_p = 2q + 1 = 123,
/// m = n - h_p = 3,973, the composition bound (k - 1)·m + n = 31,907.
#[test]
fn profile_v61_is_the_frontier_row() {
    type V = ProfileV61;
    assert_eq!(EXT_DEGREE, 4);
    assert_eq!(GRINDING_BITS, 20);
    assert_eq!(V::TRACE_LEN_LOG2, 12);
    assert_eq!(V::CONSTRAINED_COLUMNS, 61, "the VJS AIR's w_c");
    assert_eq!(V::MAX_WITNESS_ROWS, 3_844, "at most 3,844 witness rows (b = 252)");
    assert_eq!(V::MASK_ROWS_MIN, 252);
    assert_eq!(V::NUM_QUERIES, 61);
    assert_eq!(V::QUOTIENT_RANDOMIZER_LEN, 123);
    assert_eq!(V::QUOTIENT_STRIDE, 3_973);
    assert_eq!(V::COMPOSITION_DEGREE_BOUND, 31_907);
    assert_eq!(V::NUM_COMPOSITION_COEFFS, 256);
    assert_eq!((FRI_COMMITTED_LAYERS, V::FINAL_POLY_LEN), (4, 128));
    assert_eq!(LEAF_SALT_BYTES, 32, "the committed salt format (the 64-byte option D-V3 is rejected at launch)");
    assert_eq!((V::NUM_FRAGMENTS, V::QUERIES_PER_FRAGMENT), (16, 4));
    assert_eq!(V::PI_FELTS, 40);
    assert_eq!((CIRCUIT_VJS, V::SHAPE_ID, V::AIR_ID), (8, 4, 4));
    assert_eq!(V::TRACE_TREE_WIDTH, 65, "61 constrained columns and the 4 coordinates of R");
    assert_eq!(V::PROOF_BYTES, 14_448 + 61 * 3_536);
    assert_eq!(V::PROOF_BYTES, 230_144);
    assert_eq!(p01_compact_v2::envelope::buffer_account_bytes::<V>(), 230_144 + 2 * 1_344 + 64);
    assert_eq!(p01_compact_v2::envelope::buffer_account_bytes::<V>(), 232_896);
    assert_eq!(V::NUM_CHUNKS, 61, "61 chunks with the two output records");
}

/// A V61 statement is its 40 limbs: the circuit id and the limbs go to the
/// digest as they are, and a non-canonical limb is refused in every slot,
/// the last three included (SPEC-DELTA-V2-VALUE §5.1: index 37 V_min, 38 the
/// tree index g, 39 the era; no slot is padding).
#[test]
fn a_v61_statement_is_its_forty_limbs() {
    use p01_transcript_v2::{statement_digest, Sha2Backend as H, Statement};
    let mut limbs = [0u64; 40];
    for (i, l) in limbs.iter_mut().enumerate() {
        *l = 1_000 + i as u64;
    }
    let st = PublicStatement::<ProfileV61>::new(CIRCUIT_VJS, limbs);
    let felts = st.to_felts().unwrap();
    assert!(felts.iter().zip(limbs.iter()).all(|(f, l)| f.as_u64() == *l));
    assert_eq!((felts[37].as_u64(), felts[38].as_u64(), felts[39].as_u64()), (1_037, 1_038, 1_039));
    for slot in [0, 37, 38, 39] {
        let mut bad = st;
        bad.limbs[slot] = p01_ext4::MODULUS;
        assert_eq!(bad.to_felts(), Err(Error::PublicInputs), "slot {slot}");
    }
    // The digest takes the air_id of the shape: the same limbs under the
    // air_id of the removed F_p^3 shape V48 (2) give another digest.
    let (dep, sub, salt) = ([1u8; 32], [2u8; 32], [3u8; 32]);
    let d61 = p01_compact_v2::statement::digest::<ProfileV61, H>(&st, &dep, &sub, &salt).unwrap();
    let bytes: Vec<u8> = limbs.iter().flat_map(|l| l.to_le_bytes()).collect();
    let as_v48 = Statement { version: 2, air_id: 2, circuit_id: 8, deployment: &dep, submitter: &sub, salt: &salt, public_inputs: &bytes };
    assert_ne!(d61, statement_digest::<H>(&as_v48).unwrap());
}

/// A proof of a removed shape is never read as a V61 proof: the lengths
/// differ (R 98,496, V48 173,664 and V36 133,344 bytes, against 230,144),
/// and at V61's length the header's shape field is checked. The F_p^3 proofs
/// that a deployed V48 verifier accepted are refused here before any field
/// element is read.
#[test]
fn a_proof_of_a_removed_shape_is_not_a_v61_proof() {
    let header = |len: usize, shape: u16| {
        let mut b = vec![0u8; len];
        b[..4].copy_from_slice(b"P1V2");
        b[4..6].copy_from_slice(&VERSION.to_le_bytes());
        b[6..8].copy_from_slice(&shape.to_le_bytes());
        b
    };
    // Control: a blank buffer of V61's length and shape field is a ProofView.
    assert!(ProofView::<ProfileV61>::new(&header(230_144, 4)).is_ok());
    for (label, len, shape) in [("R", 98_496usize, 1u16), ("V48", 173_664, 2), ("V36", 133_344, 3)] {
        assert_eq!(
            ProofView::<ProfileV61>::new(&header(len, shape)).err(),
            Some(Error::WrongLength { expected: 230_144, got: len }),
            "{label}: its own length"
        );
        assert_eq!(
            ProofView::<ProfileV61>::new(&header(230_144, shape)).err(),
            Some(Error::BadShape { got: shape }),
            "{label}: V61's length, its own shape field"
        );
    }
}

/// The pinned shape has its own header shape field and air_id, new with
/// F_p^4: 1, 2 and 3 were profiles R, V48 and V36. The transcript's
/// parameters (the query count among them) are fixed per (version, air_id)
/// and absorbed nowhere else (p01-transcript-v2, `Params`), so a V61 that
/// reused V48's air_id would seed its transcript from the digest of a V48
/// statement.
#[test]
fn the_pinned_shape_has_its_own_shape_field_and_air_id() {
    assert_eq!((ProfileV61::SHAPE_ID, ProfileV61::AIR_ID), (4, 4));
    for retired in [1u16, 2, 3] {
        assert_ne!(ProfileV61::SHAPE_ID, retired);
        assert_ne!(ProfileV61::AIR_ID, retired);
    }
    let p = transcript_params::<ProfileV61>();
    assert_eq!((p.num_queries, p.grinding_bits, p.lde_domain_size), (61, 20, 131_072));
    assert_eq!((p.num_composition_coeffs, p.num_ood_evals, p.num_deep_coeffs, p.fri_final_poly_len), (256, 130, 70, 128));
}

/// The statement digest takes the shape's air_id (4 for V61), the circuit id
/// and every limb, in the encoding of the transcript SPEC §1: the digest is
/// recomputed here from `p01_transcript_v2::statement_digest` with the numbers
/// written out.
#[test]
fn the_statement_digest_takes_the_shape_air_id_and_every_limb() {
    use p01_compact_v2::statement::digest;
    use p01_transcript_v2::{statement_digest, Sha2Backend as H, Statement};
    let (dep, sub, salt) = ([1u8; 32], [2u8; 32], [3u8; 32]);
    let want = |air_id: u16, circuit_id: u16, limbs: &[u64]| {
        let bytes: Vec<u8> = limbs.iter().flat_map(|l| l.to_le_bytes()).collect();
        let s = Statement { version: 2, air_id, circuit_id, deployment: &dep, submitter: &sub, salt: &salt, public_inputs: &bytes };
        statement_digest::<H>(&s).unwrap()
    };
    let v_limbs: [u64; 40] = core::array::from_fn(|i| 7 + i as u64);
    let v = PublicStatement::<ProfileV61>::new(CIRCUIT_VJS, v_limbs);
    assert_eq!(digest::<ProfileV61, H>(&v, &dep, &sub, &salt).unwrap(), want(4, 8, &v_limbs));
    // Controls: another air_id, another circuit id, another limb give another digest.
    assert_ne!(want(2, 8, &v_limbs), want(4, 8, &v_limbs));
    assert_ne!(want(4, 7, &v_limbs), want(4, 8, &v_limbs));
    let mut other = v_limbs;
    other[39] += 1;
    assert_ne!(want(4, 8, &other), want(4, 8, &v_limbs));
}

/// What the allocation-free verifier keeps for one proof (a note for WP6's
/// SBF program, SPEC.md §19.2): the challenges hold the composition
/// coefficients, so they grow with C and with the extension degree.
#[test]
fn the_verifier_state_of_each_shape_has_the_documented_size() {
    use core::mem::size_of;
    use p01_compact_v2::deep::{DeepCoeffs, OodFrame};
    use p01_compact_v2::verify::Challenges;
    // 32 bytes per F_p^4 value: alphas, z, the DEEP draw, 5 betas; 8 per position; 32 for the state.
    assert_eq!(size_of::<Ext>(), 32);
    assert_eq!(size_of::<Challenges<ProfileV61>>(), 32 * (256 + 1 + 70 + 5) + 8 * 61 + 32);
    assert_eq!(size_of::<Challenges<ProfileV61>>(), 11_144);
    assert_eq!(size_of::<DeepCoeffs<ProfileV61>>(), 32 * 70);
    assert_eq!(size_of::<OodFrame<ProfileV61>>(), 32 * 130);
}

/// SPEC-DELTA-V2-VALUE §1.2 and §5.1 (the ninth design round, 2026-09-27):
/// the VJS uses all 40 public-input felts, index 37 V_min, 38 the tree index
/// g and 39 the era, so none of them is padding. The VJS-shaped test AIR of
/// profile V61 fills every slot, as the VJS does. The padding rule keeps its
/// tests on the other test circuit of the shape (36 public inputs, so 4
/// padding slots) and on the probe AIR of `tests/round_trip.rs`.
#[cfg(feature = "test-air")]
#[test]
fn the_vjs_shaped_test_air_fills_all_forty_public_input_slots() {
    use p01_compact_v2::air::AirV2;
    use p01_compact_v2::test_air::{test_num_pi, TestAltAir, TestVjsAir, TEST_CIRCUIT_ALT};
    assert_eq!(test_num_pi(CIRCUIT_VJS), 40);
    assert_eq!(<TestVjsAir as AirV2>::NUM_PUBLIC_INPUTS, ProfileV61::PI_FELTS);
    // The other test circuit of the shape keeps padding slots for the padding rule.
    assert_eq!(test_num_pi(TEST_CIRCUIT_ALT), 36);
    const { assert!(<TestAltAir as AirV2>::NUM_PUBLIC_INPUTS < ProfileV61::PI_FELTS) };
}
