//! The three proof shapes (WP4b; SPEC.md §2, §19): what each profile's
//! descriptor is, that every derived constant is the one SPEC states (as
//! literal numbers in `each_shape::Expect`), that the storage types have the
//! lengths of their constants, that V48's q follows the calculator rule of
//! founder decision D-V2 and its fragments the rule of at most 6 queries,
//! that V36 (the fallback of founder decision D-V19) is the V48 AIR with 36
//! queries, and that a proof of one shape is never read as a proof of another.

#[macro_use]
mod each_shape;

use each_shape::Expect;
use p01_compact_v2::params::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::shape::{fragment_queries, shape_is_valid, storage_matches, FixedArray};
use p01_compact_v2::statement::PublicStatement;
use p01_compact_v2::verify::FragmentReceipt;
use p01_compact_v2::{Error, Ext3, Felt, Shape};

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
    assert_eq!(S::MASK_ROWS_MIN, 4 * S::NUM_QUERIES + 6);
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
    assert_eq!(<S::Cols as FixedArray<Ext3>>::LEN, S::SPEC_CONSTRAINED_COLUMNS);
    assert_eq!(<S::Row as FixedArray<Felt>>::LEN, S::SPEC_TRACE_TREE_WIDTH);
    assert_eq!(<S::Alphas as FixedArray<Ext3>>::LEN, S::SPEC_NUM_COMPOSITION_COEFFS);
    assert_eq!(<S::DeepDraw as FixedArray<Ext3>>::LEN, S::SPEC_NUM_DEEP_COEFFS);
    assert_eq!(<S::Positions as FixedArray<u64>>::LEN, S::SPEC_NUM_QUERIES);
    assert_eq!(<S::PiFelts as FixedArray<Felt>>::LEN, S::SPEC_PI_FELTS);
    assert_eq!(<S::PiLimbs as FixedArray<u64>>::LEN, S::SPEC_PI_FELTS);
    assert_eq!(<S::FinalPoly as FixedArray<Ext3>>::LEN, S::SPEC_FINAL_POLY_LEN);
    assert_eq!(<S::Receipts as FixedArray<FragmentReceipt>>::LEN, S::SPEC_NUM_FRAGMENTS);
    // `filled` gives the array of that length.
    assert_eq!(S::Cols::filled(Ext3::ONE).as_ref().len(), S::SPEC_CONSTRAINED_COLUMNS);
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

/// The calculator rule of founder decision D-V2 as SPEC-DELTA-V2-VALUE §2.1
/// states it (log synthesis-11, "smallest q" block): 48 for w_c 60 to 63, 49
/// for w_c 64 to 68. `tools/security-levels/tests/v2_format.rs` recomputes the
/// pinned value with the calculator itself.
#[test]
fn v48_queries_follow_the_calculator_rule_of_founder_decision_d_v2() {
    for w_c in 60..=63 {
        assert_eq!(v48_queries(w_c), 48, "w_c {w_c}");
    }
    for w_c in 64..=68 {
        assert_eq!(v48_queries(w_c), 49, "w_c {w_c}");
    }
    assert_eq!(ProfileV48::NUM_QUERIES, v48_queries(ProfileV48::CONSTRAINED_COLUMNS));
    assert_eq!(ProfileV48::CONSTRAINED_COLUMNS, V48_CONSTRAINED_COLUMNS);
    // Fragments of at most 6 queries: 8 × 6 at q = 48, 9 (8 × 6 + 1) at q = 49.
    assert_eq!((v48_fragments(48), v48_fragments(49)), (8, 9));
    assert_eq!(ProfileV48::NUM_FRAGMENTS, v48_fragments(ProfileV48::NUM_QUERIES));
    for q in [48usize, 49] {
        let f = v48_fragments(q);
        let qpf = q.div_ceil(f);
        assert!(qpf <= V48_QUERIES_PER_FRAGMENT_MAX && (f - 1) * qpf < q, "q {q}: {f} fragments of at most {qpf}");
    }
}

/// SPEC-DELTA-V2-VALUE §1.2, the column "VJS, profile V48 (decided)", row by row.
#[test]
fn profile_v48_is_the_spec_delta_row() {
    type V = ProfileV48;
    assert_eq!(V::TRACE_LEN_LOG2, 12);
    assert_eq!(V::CONSTRAINED_COLUMNS, 61, "61 [E] until WP5");
    assert_eq!(V::MAX_WITNESS_ROWS, 3_898, "at most 3,898 witness rows (b = 198)");
    assert_eq!(V::MASK_ROWS_MIN, 198);
    assert_eq!(V::NUM_QUERIES, 48);
    assert_eq!(V::QUOTIENT_RANDOMIZER_LEN, 97);
    assert_eq!(V::QUOTIENT_STRIDE, 3_999);
    assert_eq!(V::COMPOSITION_DEGREE_BOUND, 32_089);
    assert_eq!(V::NUM_COMPOSITION_COEFFS, 256);
    assert_eq!((FRI_COMMITTED_LAYERS, V::FINAL_POLY_LEN), (4, 128));
    assert_eq!(LEAF_SALT_BYTES, 32, "the committed salt format (the 64-byte option D-V3 is rejected at launch)");
    assert_eq!((V::NUM_FRAGMENTS, V::QUERIES_PER_FRAGMENT), (8, 6));
    assert_eq!(V::PI_FELTS, 40);
    assert_eq!((CIRCUIT_VJS, V::AIR_ID), (8, 2));
    assert_eq!(V::PROOF_BYTES, 173_664);
    assert_eq!(p01_compact_v2::envelope::buffer_account_bytes::<V>(), 173_664 + 2 * 1_344 + 64);
    assert_eq!(p01_compact_v2::envelope::buffer_account_bytes::<V>(), 176_416);
    assert_eq!(V::NUM_CHUNKS, 46, "46 chunks with the two output records");
}

/// A V48 statement is its 40 limbs: the circuit id and the limbs go to the
/// digest as they are, and a non-canonical limb is refused in every slot,
/// the last three included (SPEC-DELTA-V2-VALUE §5.1: index 37 V_min, 38 the
/// tree index g, 39 the era; no slot is padding).
#[test]
fn a_v48_statement_is_its_forty_limbs() {
    let mut limbs = [0u64; 40];
    for (i, l) in limbs.iter_mut().enumerate() {
        *l = 1_000 + i as u64;
    }
    let st = PublicStatement::<ProfileV48>::new(CIRCUIT_VJS, limbs);
    let felts = st.to_felts().unwrap();
    assert!(felts.iter().zip(limbs.iter()).all(|(f, l)| f.as_u64() == *l));
    assert_eq!((felts[37].as_u64(), felts[38].as_u64(), felts[39].as_u64()), (1_037, 1_038, 1_039));
    for slot in [0, 37, 38, 39] {
        let mut bad = st;
        bad.limbs[slot] = p01_ext3::MODULUS;
        assert_eq!(bad.to_felts(), Err(Error::PublicInputs), "slot {slot}");
    }
    // The digest takes the air_id of the shape: the same limbs under profile R
    // (16 of them) and under V48 give different digests.
    let d48 = p01_compact_v2::statement::digest::<ProfileV48, p01_transcript_v2::Sha2Backend>(&st, &[1; 32], &[2; 32], &[3; 32]).unwrap();
    let r = PublicStatement::<ProfileR>::new(CIRCUIT_VJS, limbs[..16].try_into().unwrap());
    let dr = p01_compact_v2::statement::digest::<ProfileR, p01_transcript_v2::Sha2Backend>(&r, &[1; 32], &[2; 32], &[3; 32]).unwrap();
    assert_ne!(d48, dr);
}

/// A proof of one shape is never read as a proof of another: the lengths
/// differ, and the header's shape field is checked.
#[test]
fn a_proof_of_one_shape_is_not_a_proof_of_the_other() {
    let mut r = vec![0u8; ProfileR::PROOF_BYTES];
    r[..4].copy_from_slice(b"P1V2");
    r[4..6].copy_from_slice(&VERSION.to_le_bytes());
    r[6..8].copy_from_slice(&ProfileR::SHAPE_ID.to_le_bytes());
    let mut v = vec![0u8; ProfileV48::PROOF_BYTES];
    v[..8].copy_from_slice(&r[..8]);
    v[6..8].copy_from_slice(&ProfileV48::SHAPE_ID.to_le_bytes());
    assert!(ProofView::<ProfileR>::new(&r).is_ok());
    assert!(ProofView::<ProfileV48>::new(&v).is_ok());
    assert!(matches!(ProofView::<ProfileV48>::new(&r), Err(Error::WrongLength { .. })));
    assert!(matches!(ProofView::<ProfileR>::new(&v), Err(Error::WrongLength { .. })));
    // The right length with the other shape's id.
    let mut v_as_r = v.clone();
    v_as_r[6..8].copy_from_slice(&ProfileR::SHAPE_ID.to_le_bytes());
    assert_eq!(ProofView::<ProfileV48>::new(&v_as_r).err(), Some(Error::BadShape { got: 1 }));
    assert_ne!(ProfileR::SHAPE_ID, ProfileV48::SHAPE_ID);
    assert_ne!(ProfileR::AIR_ID, ProfileV48::AIR_ID);
    // Profile V36: its own length, and its own shape field.
    let mut f = vec![0u8; ProfileV36::PROOF_BYTES];
    f[..8].copy_from_slice(&r[..8]);
    f[6..8].copy_from_slice(&ProfileV36::SHAPE_ID.to_le_bytes());
    assert!(ProofView::<ProfileV36>::new(&f).is_ok());
    for other in [&r, &v] {
        assert!(matches!(ProofView::<ProfileV36>::new(other), Err(Error::WrongLength { .. })));
    }
    assert!(matches!(ProofView::<ProfileR>::new(&f), Err(Error::WrongLength { .. })));
    assert!(matches!(ProofView::<ProfileV48>::new(&f), Err(Error::WrongLength { .. })));
    let mut f_as_v48 = f.clone();
    f_as_v48[6..8].copy_from_slice(&ProfileV48::SHAPE_ID.to_le_bytes());
    assert_eq!(ProofView::<ProfileV36>::new(&f_as_v48).err(), Some(Error::BadShape { got: 2 }));
}

/// Every pinned shape has its own header shape field and its own air_id. The
/// transcript's parameters (the query count among them) are fixed per
/// (version, air_id) and absorbed nowhere else (p01-transcript-v2, `Params`),
/// so two shapes that shared an air_id would seed their transcripts from the
/// same statement digest: V36 cannot share V48's.
#[test]
fn every_pinned_shape_has_its_own_shape_field_and_air_id() {
    let ids = [
        (ProfileR::SHAPE_ID, ProfileR::AIR_ID, transcript_params::<ProfileR>()),
        (ProfileV48::SHAPE_ID, ProfileV48::AIR_ID, transcript_params::<ProfileV48>()),
        (ProfileV36::SHAPE_ID, ProfileV36::AIR_ID, transcript_params::<ProfileV36>()),
    ];
    for (i, a) in ids.iter().enumerate() {
        for b in &ids[i + 1..] {
            assert_ne!(a.0, b.0, "two shapes with the shape field {}", a.0);
            assert_ne!(a.1, b.1, "two shapes with the air_id {}", a.1);
            assert_ne!(a.2, b.2, "two shapes with one transcript schedule");
        }
    }
    assert_eq!((ProfileV36::SHAPE_ID, ProfileV36::AIR_ID), (3, 3));
}

/// The statement digest takes the shape's air_id (1 for R, 2 for V48, 3 for
/// V36), the circuit id and every limb, in the encoding of the transcript SPEC §1: the
/// digest is recomputed here from `p01_transcript_v2::statement_digest` with
/// the numbers written out.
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
    let v = PublicStatement::<ProfileV48>::new(CIRCUIT_VJS, v_limbs);
    assert_eq!(digest::<ProfileV48, H>(&v, &dep, &sub, &salt).unwrap(), want(2, 8, &v_limbs));
    let r_limbs: [u64; 16] = core::array::from_fn(|i| 7 + i as u64);
    let r = PublicStatement::<ProfileR>::new(CIRCUIT_SPEND, r_limbs);
    assert_eq!(digest::<ProfileR, H>(&r, &dep, &sub, &salt).unwrap(), want(1, 7, &r_limbs));
    // Profile V36: the same circuit and limbs as the V48 statement, air_id 3.
    let f = PublicStatement::<ProfileV36>::new(CIRCUIT_VJS, v_limbs);
    assert_eq!(digest::<ProfileV36, H>(&f, &dep, &sub, &salt).unwrap(), want(3, 8, &v_limbs));
    assert_ne!(want(3, 8, &v_limbs), want(2, 8, &v_limbs));
    // Control: another air_id gives another digest.
    assert_ne!(want(1, 8, &v_limbs), want(2, 8, &v_limbs));
}

/// What the allocation-free verifier keeps on the stack for one proof (a note
/// for WP6's SBF program, SPEC.md §19.2): the challenges hold the composition
/// coefficients, so they grow with C.
#[test]
fn the_verifier_state_of_each_shape_has_the_documented_size() {
    use core::mem::size_of;
    use p01_compact_v2::deep::{DeepCoeffs, OodFrame};
    use p01_compact_v2::verify::Challenges;
    // 24 bytes per F_p^3 value: alphas, z, the DEEP draw, 5 betas; 8 per position; 32 for the state.
    assert_eq!(size_of::<Challenges<ProfileR>>(), 24 * (64 + 1 + 40 + 5) + 8 * 36 + 32);
    assert_eq!(size_of::<Challenges<ProfileR>>(), 2_960);
    assert_eq!(size_of::<Challenges<ProfileV48>>(), 24 * (256 + 1 + 70 + 5) + 8 * 48 + 32);
    assert_eq!(size_of::<Challenges<ProfileV48>>(), 8_384);
    assert_eq!(size_of::<DeepCoeffs<ProfileV48>>(), 24 * 70);
    assert_eq!(size_of::<OodFrame<ProfileV48>>(), 24 * 130);
    assert_eq!(size_of::<Challenges<ProfileV36>>(), 24 * (256 + 1 + 70 + 5) + 8 * 36 + 32);
    assert_eq!(size_of::<Challenges<ProfileV36>>(), 8_288);
}

/// SPEC-DELTA-V2-VALUE §1.2 and §5.1 (the ninth design round, 2026-09-27):
/// the VJS uses all 40 public-input felts, index 37 V_min, 38 the tree index
/// g and 39 the era, so none of them is padding. The VJS-shaped test AIR of
/// profiles V48 and V36 fills every slot, as the VJS does. The padding rule
/// keeps its tests on the other test circuit of each shape (36 public inputs,
/// so 4 padding slots) and on the probe AIR of `tests/round_trip.rs`.
#[cfg(feature = "test-air")]
#[test]
fn the_vjs_shaped_test_air_fills_all_forty_public_input_slots() {
    use p01_compact_v2::air::AirV2;
    use p01_compact_v2::test_air::{test_num_pi, TestAltAir, TestAltAirV36, TestVjsAir, TestVjsAirV36, TEST_CIRCUIT_ALT};
    assert_eq!(test_num_pi(CIRCUIT_VJS), 40);
    assert_eq!(<TestVjsAir as AirV2>::NUM_PUBLIC_INPUTS, ProfileV48::PI_FELTS);
    assert_eq!(<TestVjsAirV36 as AirV2>::NUM_PUBLIC_INPUTS, ProfileV36::PI_FELTS);
    // The other test circuit of the shape keeps padding slots for the padding rule.
    assert_eq!(test_num_pi(TEST_CIRCUIT_ALT), 36);
    const { assert!(<TestAltAir as AirV2>::NUM_PUBLIC_INPUTS < ProfileV48::PI_FELTS) };
    const { assert!(<TestAltAirV36 as AirV2>::NUM_PUBLIC_INPUTS < ProfileV36::PI_FELTS) };
}

/// SPEC-DELTA-V2-VALUE §1.2 and §2.1, row "V36 = VJS-61-s32 (fallback only,
/// D-V19)": n 4,096, w_c 61, k 8, q 36, 32-byte salts, 133,344 bytes, 136,032
/// with the two records, 36 chunks; 6 fragments of 6 (the WP6 task text).
#[test]
fn profile_v36_is_the_spec_delta_row() {
    type F = ProfileV36;
    assert_eq!(F::TRACE_LEN_LOG2, 12);
    assert_eq!(F::CONSTRAINED_COLUMNS, 61, "61 [E] until WP5, as V48");
    assert_eq!(F::NUM_QUERIES, 36);
    assert_eq!((F::NUM_FRAGMENTS, F::QUERIES_PER_FRAGMENT), (6, 6));
    assert_eq!(F::MASK_ROWS_MIN, 150, "b = 4q + 6");
    assert_eq!(F::MAX_WITNESS_ROWS, 3_946);
    assert_eq!((F::QUOTIENT_RANDOMIZER_LEN, F::QUOTIENT_STRIDE), (73, 4_023));
    assert_eq!(F::COMPOSITION_DEGREE_BOUND, 32_257);
    assert_eq!((FRI_COMMITTED_LAYERS, F::FINAL_POLY_LEN), (4, 128));
    assert_eq!(LEAF_SALT_BYTES, 32);
    assert_eq!(F::PI_FELTS, 40);
    assert_eq!(F::PROOF_BYTES, 12_384 + 36 * 3_360);
    assert_eq!(F::PROOF_BYTES, 133_344);
    assert_eq!(F::PAYLOAD_BYTES, 136_032);
    assert_eq!(F::NUM_CHUNKS, 36, "36 chunks with the two output records");
    assert_eq!(p01_compact_v2::envelope::buffer_account_bytes::<F>(), 136_032 + 64);
    // 36 chunks, 6 fragments and the pool transaction: 43 transactions per
    // flow, against V48's 46 + 8 + 1 = 55 (SPEC-DELTA-V2-VALUE §0 item 4).
    assert_eq!(F::NUM_CHUNKS + F::NUM_FRAGMENTS + 1, 43);
    assert_eq!(ProfileV48::NUM_CHUNKS + ProfileV48::NUM_FRAGMENTS + 1, 55);
}

/// Founder decision D-V19: the fallback needs no new construction. V36 is
/// the V48 descriptor with q = 36 and the fragments that follow it (at most
/// 6 queries each): the same n, w_c, public inputs, composition coefficients
/// and records, so the same AIR and the same statements, the same header and
/// query layout; only the query count, the q-dependent hiding counts and the
/// identifiers differ.
#[test]
fn profile_v36_is_the_v48_air_with_36_queries() {
    type F = ProfileV36;
    type V = ProfileV48;
    assert_eq!(F::TRACE_LEN_LOG2, V::TRACE_LEN_LOG2);
    assert_eq!(F::CONSTRAINED_COLUMNS, V::CONSTRAINED_COLUMNS);
    assert_eq!(F::CONSTRAINED_COLUMNS, V48_CONSTRAINED_COLUMNS, "w_c follows WP5 in both");
    assert_eq!(F::PI_FELTS, V::PI_FELTS);
    assert_eq!(F::NUM_COMPOSITION_COEFFS, V::NUM_COMPOSITION_COEFFS);
    assert_eq!(F::RECORDS, V::RECORDS);
    assert_eq!((F::HEADER_BYTES, F::QUERY_BYTES), (V::HEADER_BYTES, V::QUERY_BYTES));
    assert_eq!((F::NUM_OOD_EVALS, F::NUM_DEEP_COEFFS), (V::NUM_OOD_EVALS, V::NUM_DEEP_COEFFS));
    assert_eq!(F::NUM_QUERIES, V36_QUERIES);
    assert_eq!(F::NUM_FRAGMENTS, v48_fragments(V36_QUERIES));
    const { assert!(F::NUM_QUERIES < V::NUM_QUERIES) };
    // Every AIR laid out for V48 fits V36 unchanged: V36 asks fewer mask rows
    // (150 against 198), so it allows at least V48's witness rows, and its
    // composition degree bound is at least V48's.
    const { assert!(F::MAX_WITNESS_ROWS >= V::MAX_WITNESS_ROWS) };
    const { assert!(F::COMPOSITION_DEGREE_BOUND >= V::COMPOSITION_DEGREE_BOUND) };
    // The shape fixes the statement, not the proof: one statement of the VJS
    // circuit (all 40 slots, SPEC-DELTA-V2-VALUE §5.1) is a statement of both shapes.
    let limbs: [u64; 40] = core::array::from_fn(|i| 11 + i as u64);
    let a = PublicStatement::<V>::new(CIRCUIT_VJS, limbs).to_felts().unwrap();
    let b = PublicStatement::<F>::new(CIRCUIT_VJS, limbs).to_felts().unwrap();
    assert_eq!(a, b);
}
