//! Unit checks of the pieces (kept from the WP4 skeleton, which is why the
//! file has that name): the layout numbers SPEC.md states, the domain, one
//! fold, a Merkle walk to a cap, salted leaves, the transcript shape, the
//! hiding counts, the mask R in a trace-tree row, option B of Q12 against its
//! definition, and (feature `prover`) the randomized quotient split. The
//! end-to-end tests are `round_trip.rs`, `tamper.rs`, `transcript_order.rs`,
//! `merkle_caps.rs` and `wire.rs`; the simulator of SPEC §12.4 is WP7's.

use p01_compact_v2::domain::{lde_x, lde_x_inv, OMEGA_LDE, OMEGA_TRACE, SHIFT};
use p01_compact_v2::fri::{eval_final, fold_pair};
use p01_compact_v2::layout::*;
use p01_compact_v2::merkle::{leaf_hash, leaf_salt, node_hash, salted_leaf_hash, verify_to_cap};
use p01_compact_v2::params::*;
use p01_compact_v2::{Ext3, Felt};
use p01_transcript_v2::Sha2Backend as H;

fn e(a: u64, b: u64, c: u64) -> Ext3 {
    Ext3::from_canonical_u64s([a, b, c]).unwrap()
}

#[test]
fn layout_matches_the_spec() {
    assert_eq!(HEADER_BYTES, 8_640);
    assert_eq!(QUERY_BYTES, 2_496);
    assert_eq!(PROOF_BYTES, 98_496);
    assert_eq!(NUM_CHUNKS, 26);
    assert_eq!(FRAGMENT_BYTES, 22_464);
    assert_eq!(fragment_range(3).1, PROOF_BYTES);
    assert_eq!(chunk_range(NUM_CHUNKS - 1).1, PROOF_BYTES);
    assert_eq!(ROW_BYTES, 272);
    assert_eq!((Q_TRACE_SALT, Q_TRACE_PATH, Q_QUOT_LO), (544, 576, 864));
    assert_eq!((Q_QUOT_SALT, Q_QUOT_PATH), (1_248, 1_280));
    assert_eq!(q_fri_sibling(1), 1_568);
    assert_eq!([1, 2, 3, 4].map(fri_path_len), [8, 7, 6, 5]);
    assert_eq!(LAYER0_PATH_LEN, 9);
}

#[test]
fn transcript_shape_is_accepted() {
    let p = transcript_params();
    assert_eq!(p.num_ood_evals, 70);
    // Q12 option B (founder decision 2026-09-23): gamma_0..30, delta_0..7, beta_0.
    assert_eq!(p.num_deep_coeffs, 40);
    assert_eq!(BATCHED_FUNCTIONS, 40);
    assert_eq!(p.commitment_bytes, 1_024);
    assert!(p01_transcript_v2::StarkTranscript::<H>::new(&[7u8; 32], p).is_ok());
}

#[test]
fn domain_generators_have_the_right_order() {
    let n = LDE_SIZE as u64;
    assert_eq!(OMEGA_LDE.exp(n), Felt::ONE);
    assert_eq!(OMEGA_LDE.exp(n / 2), -Felt::ONE);
    assert_eq!(OMEGA_TRACE.exp(TRACE_LEN as u64), Felt::ONE);
    assert_ne!(OMEGA_TRACE.exp(TRACE_LEN as u64 / 2), Felt::ONE);
    // The pair (j, j + |D0|/2) is (x, -x), and lde_x_inv is the inverse.
    for j in [0usize, 1, 777, PAIR_LEAVES - 1] {
        assert_eq!(lde_x(j + PAIR_LEAVES), -lde_x(j));
        assert_eq!(lde_x(j) * lde_x_inv(j), Felt::ONE);
    }
    // The coset misses the trace domain: h^n != 1.
    assert_ne!(SHIFT.exp(TRACE_LEN as u64), Felt::ONE);
}

#[test]
fn one_fold_of_a_line_is_its_even_part_plus_beta_times_its_odd_part() {
    // f(X) = a + b·X  ->  f'(Y) = a + beta·b, constant.
    let (a, b, beta) = (e(3, 1, 4), e(1, 5, 9), e(2, 6, 5));
    let y = lde_x(12_345);
    let f = |x: Felt| a + b.mul_base(x);
    let folded = fold_pair(f(y), f(-y), y.inv().unwrap(), beta);
    assert_eq!(folded, a + beta * b);
}

#[test]
fn final_polynomial_is_evaluated_in_ascending_order() {
    let mut c = [Ext3::ZERO; FINAL_POLY_LEN];
    c[0] = e(1, 0, 0);
    c[1] = e(0, 1, 0);
    c[31] = e(0, 0, 1);
    let y = Felt::from_canonical(2).unwrap();
    let want = c[0] + c[1].mul_base(y) + c[31].mul_base(y.exp(31));
    assert_eq!(eval_final(&c, y), want);
}

#[test]
fn a_path_reaches_its_cap_and_a_wrong_one_does_not() {
    // 64 leaves, cap of 32 nodes: one sibling per path.
    let leaves: Vec<[u8; 32]> = (0u8..64).map(|i| leaf_hash::<H>(0, &[i], &[i ^ 0xFF])).collect();
    let cap: Vec<[u8; 32]> = leaves.as_chunks::<2>().0.iter().map(|p| node_hash::<H>(&p[0], &p[1])).collect();
    let cap_bytes: Vec<u8> = cap.concat();
    for idx in [0usize, 1, 40, 63] {
        let path = leaves[idx ^ 1];
        assert!(verify_to_cap::<H>(leaves[idx], idx, &path, &cap_bytes));
        assert!(!verify_to_cap::<H>(leaves[idx], idx ^ 1, &path, &cap_bytes));
        let mut bad = path;
        bad[0] ^= 1;
        assert!(!verify_to_cap::<H>(leaves[idx], idx, &bad, &cap_bytes));
    }
}

#[test]
fn a_salted_leaf_depends_on_its_salt_and_salts_differ_per_leaf() {
    let (lo, hi) = ([1u8; 16], [2u8; 16]);
    let zero = [0u8; LEAF_SALT_BYTES];
    let one = [1u8; LEAF_SALT_BYTES];
    let a = salted_leaf_hash::<H>(0, &zero, &lo, &hi);
    assert_ne!(a, salted_leaf_hash::<H>(0, &one, &lo, &hi));
    assert_ne!(a, salted_leaf_hash::<H>(1, &zero, &lo, &hi));
    assert_ne!(a, leaf_hash::<H>(0, &lo, &hi));
    let seed = [9u8; 32];
    assert_ne!(leaf_salt::<H>(&seed, 0, 0), leaf_salt::<H>(&seed, 0, 1));
    assert_ne!(leaf_salt::<H>(&seed, 0, 0), leaf_salt::<H>(&seed, 1, 0));
    assert_ne!(leaf_salt::<H>(&seed, 0, 0), leaf_salt::<H>(&[8u8; 32], 0, 0));
}

#[test]
fn hiding_counts_match_the_spec() {
    use p01_compact_v2::zk::*;
    assert_eq!((N_F, N_D), (1, 72));
    assert_eq!(MASK_ROWS_MIN, 150);
    assert_eq!(MAX_WITNESS_ROWS, 874);
    assert_eq!(QUOTIENT_RANDOMIZER_MIN, 73);
    assert_eq!((QUOTIENT_RANDOMIZER_LEN, QUOTIENT_STRIDE, COMPOSITION_DEGREE_BOUND), (73, 951, 7_681));
    assert_eq!(QUOTIENT_FREE_DIMS, 1_533);
    assert_eq!(QUOTIENT_RANDOMIZER_DIMS, 1_533);
    assert_eq!((MASK_POLY_DIMS, MASK_OPENED_DIMS), (3_072, 216));
    assert_eq!(SALTED_LEAVES, 32_768);
    assert_eq!(VIEW_DIMS, 4_914);
    assert_eq!(FRI_DEGREE_BOUND, TRACE_LEN);
}

#[test]
fn the_mask_columns_are_the_coordinates_of_r() {
    use p01_compact_v2::deep::mask_at;
    let mut row = [Felt::ZERO; TRACE_TREE_WIDTH];
    row[0] = Felt::from_u64_reduced(99); // a constrained value never enters R
    row[CONSTRAINED_COLUMNS] = Felt::from_u64_reduced(5);
    row[CONSTRAINED_COLUMNS + 1] = Felt::from_u64_reduced(6);
    row[CONSTRAINED_COLUMNS + 2] = Felt::from_u64_reduced(7);
    assert_eq!(mask_at(&row), e(5, 6, 7));
}

#[test]
fn the_deep_draw_is_split_in_the_documented_order() {
    use p01_compact_v2::deep::DeepCoeffs;
    let d: [Ext3; NUM_DEEP_COEFFS] = core::array::from_fn(|i| e(i as u64, 0, 0));
    let co = DeepCoeffs::from_draw(&d);
    // Option B of Q12: one gamma per constrained column, then the chunks'
    // deltas, then beta_0 (SPEC §5 step 6).
    assert_eq!(co.gamma[0], d[0]);
    assert_eq!(co.gamma[CONSTRAINED_COLUMNS - 1], d[CONSTRAINED_COLUMNS - 1]);
    assert_eq!(co.delta[0], d[CONSTRAINED_COLUMNS]);
    assert_eq!(co.delta[QUOTIENT_SEGMENTS - 1], d[CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS - 1]);
    assert_eq!(co.beta0, d[NUM_DEEP_COEFFS - 1]);
    assert_eq!(NUM_DEEP_COEFFS, CONSTRAINED_COLUMNS + QUOTIENT_SEGMENTS + 1);
}

/// Option B of Q12, checked against its definition (SPEC §6.3), written here
/// independently of `deep.rs`: U_c is the line through (z, T_c(z)) and
/// (z·g, T_c(z·g)) in Lagrange form, each column gets its own two-point
/// quotient, each chunk its own one-point quotient, every division is done
/// separately, and R is added with coefficient 1.
#[test]
fn the_layer0_function_is_option_b_of_q12() {
    use p01_compact_v2::deep::{deep_at, DeepCoeffs, DeepPrecomp, OodFrame};
    use p01_compact_v2::domain::OMEGA_TRACE;

    let mut s = 0x0B0B_u64;
    let mut felt = move || {
        s = s.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        Felt::from_u64_reduced(s)
    };
    let mut ext = || {
        let (a, b, c) = (felt(), felt(), felt());
        Ext3::new(a, b, c)
    };
    let z = ext();
    assert!(!z.is_base());
    let zg = z.mul_base(OMEGA_TRACE);
    let frame = OodFrame {
        cur: core::array::from_fn(|_| ext()),
        next: core::array::from_fn(|_| ext()),
        quot: core::array::from_fn(|_| ext()),
    };
    let d: [Ext3; NUM_DEEP_COEFFS] = core::array::from_fn(|_| ext());
    let co = DeepCoeffs::from_draw(&d);
    let pre = DeepPrecomp::new(z, OMEGA_TRACE, &frame, &co).expect("z·g != z");
    let x = lde_x(4_242);
    let row: [Felt; TRACE_TREE_WIDTH] = core::array::from_fn(|i| Felt::from_u64_reduced(1_000 + 7 * i as u64));
    let quot: [Ext3; QUOTIENT_SEGMENTS] = core::array::from_fn(|_| ext());

    let xe = Ext3::from_base(x);
    let inv = |v: Ext3| v.inv().expect("non-zero");
    let mut want = Ext3::ZERO;
    for c in 0..CONSTRAINED_COLUMNS {
        let u = frame.cur[c] * (xe - zg) * inv(z - zg) + frame.next[c] * (xe - z) * inv(zg - z);
        want += d[c] * (Ext3::from_base(row[c]) - u) * inv((xe - z) * (xe - zg));
    }
    for j in 0..QUOTIENT_SEGMENTS {
        want += d[CONSTRAINED_COLUMNS + j] * (quot[j] - frame.quot[j]) * inv(xe - z);
    }
    let r = Ext3::new(row[CONSTRAINED_COLUMNS], row[CONSTRAINED_COLUMNS + 1], row[CONSTRAINED_COLUMNS + 2]);
    want += r;
    assert_eq!(deep_at(&pre, &co, x, &row, &quot).unwrap(), want);

    // The gamma of a column weighs that column's two-point quotient only: a
    // change of T_c(z·g) moves the value, so the next-row value is bound.
    let mut frame2 = frame;
    frame2.next[5] += Ext3::ONE;
    let pre2 = DeepPrecomp::new(z, OMEGA_TRACE, &frame2, &co).unwrap();
    assert_ne!(deep_at(&pre2, &co, x, &row, &quot).unwrap(), want);
}

/// A deterministic filler for the split test (not a CSPRNG: tests only).
#[cfg(feature = "prover")]
struct Lcg(u64);

#[cfg(feature = "prover")]
impl Lcg {
    fn felt(&mut self) -> Felt {
        self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        Felt::from_u64_reduced(self.0)
    }
    fn ext(&mut self) -> Ext3 {
        let (a, b, c) = (self.felt(), self.felt(), self.felt());
        Ext3::new(a, b, c)
    }
}

/// Horner over F_p^3, coefficients ascending.
#[cfg(feature = "prover")]
fn eval_at(coeffs: &[Ext3], z: Ext3) -> Ext3 {
    coeffs.iter().rev().fold(Ext3::ZERO, |acc, c| acc * z + *c)
}

#[cfg(feature = "prover")]
#[test]
fn the_randomized_split_keeps_every_chunk_below_n_and_recombines_to_q() {
    use p01_compact_v2::prover::{randomized_split, ChunkRandomizer};
    use p01_compact_v2::verify::recombine_quotient;

    let mut r = Lcg(0x5EED_0052);
    let q: Vec<Ext3> = (0..COMPOSITION_DEGREE_BOUND).map(|_| r.ext()).collect();
    let t: [ChunkRandomizer; QUOTIENT_SEGMENTS - 1] = core::array::from_fn(|_| core::array::from_fn(|_| r.ext()));
    let chunks = randomized_split(&q, &t).expect("q fits the bound");
    assert_eq!(chunks.len(), QUOTIENT_SEGMENTS);
    // TRACE_LEN coefficients each: every chunk has degree < n.
    assert!(chunks.iter().all(|c| c.len() == TRACE_LEN));

    // The randomizers telescope: the chunks recombine to q at any point.
    let z = r.ext();
    let at_z: [Ext3; QUOTIENT_SEGMENTS] = core::array::from_fn(|i| eval_at(&chunks[i], z));
    assert_eq!(recombine_quotient(z, &at_z), eval_at(&q, z));

    // Another randomizer moves the chunks but not what they recombine to.
    let mut t2 = t;
    t2[3][10] += Ext3::ONE;
    let chunks2 = randomized_split(&q, &t2).expect("q fits the bound");
    let at_z2: [Ext3; QUOTIENT_SEGMENTS] = core::array::from_fn(|i| eval_at(&chunks2[i], z));
    assert_ne!(at_z2, at_z);
    assert_eq!(recombine_quotient(z, &at_z2), eval_at(&q, z));

    // One coefficient past the composition bound is refused.
    let mut long = q.clone();
    long.push(Ext3::ONE);
    assert!(randomized_split(&long, &t).is_err());
}
