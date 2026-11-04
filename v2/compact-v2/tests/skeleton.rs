//! Unit checks of the pieces (kept from the WP4 skeleton, which is why the
//! file has that name), on each proof shape: the layout numbers SPEC.md
//! states, the domain, one fold, a Merkle walk to a cap, salted leaves, the
//! transcript shape, the hiding counts, the mask R in a trace-tree row, option
//! B of Q12 against its definition, and (feature `prover`) the randomized
//! quotient split. The end-to-end tests are `round_trip.rs`, `tamper.rs`,
//! `transcript_order.rs`, `merkle_caps.rs` and `wire.rs`; the simulator of
//! SPEC §12.4 is WP7's. The Merkle walk and the salted-leaf test do not
//! depend on the shape and run once.

#[macro_use]
mod each_shape;

use each_shape::Expect;
use p01_compact_v2::domain::{lde_x, lde_x_inv, SHIFT};
use p01_compact_v2::fri::{eval_final, fold_pair};
use p01_compact_v2::layout::*;
use p01_compact_v2::merkle::{leaf_hash, leaf_salt, node_hash, salted_leaf_hash, verify_to_cap};
use p01_compact_v2::params::*;
use p01_compact_v2::shape::{fragment_queries, FixedArray};
use p01_compact_v2::{Ext, Felt};
use p01_transcript_v2::Sha2Backend as H;

fn e(a: u64, b: u64, c: u64, d: u64) -> Ext {
    Ext::from_canonical_u64s([a, b, c, d]).unwrap()
}

shape_tests!(
    layout_matches_the_spec,
    transcript_shape_is_accepted,
    domain_generators_have_the_right_order,
    one_fold_of_a_line_is_its_even_part_plus_beta_times_its_odd_part,
    final_polynomial_is_evaluated_in_ascending_order,
    hiding_counts_match_the_spec,
    the_mask_columns_are_the_coordinates_of_r,
    the_deep_draw_is_split_in_the_documented_order,
    the_layer0_function_is_option_b_of_q12,
);

#[cfg(feature = "prover")]
shape_tests!(the_randomized_split_keeps_every_chunk_below_n_and_recombines_to_q);

fn layout_matches_the_spec<S: Expect>() {
    assert_eq!(S::HEADER_BYTES, S::SPEC_HEADER_BYTES);
    assert_eq!(S::QUERY_BYTES, S::SPEC_QUERY_BYTES);
    assert_eq!(S::PROOF_BYTES, S::SPEC_PROOF_BYTES);
    assert_eq!(S::NUM_CHUNKS, S::SPEC_NUM_CHUNKS);
    let (a, b) = fragment_range::<S>(0);
    assert_eq!(b - a, S::SPEC_FRAGMENT_BYTES);
    assert_eq!(fragment_range::<S>(S::NUM_FRAGMENTS - 1).1, S::PROOF_BYTES);
    assert_eq!(chunk_range::<S>(S::NUM_CHUNKS - 1).1, S::PAYLOAD_BYTES);
    assert_eq!(S::ROW_BYTES, S::SPEC_ROW_BYTES);
    assert_eq!(
        [S::Q_TRACE_SALT, S::Q_TRACE_PATH, S::Q_QUOT_LO, S::Q_QUOT_SALT, S::Q_QUOT_PATH, q_fri_sibling::<S>(1)],
        S::SPEC_QUERY_OFFSETS
    );
    assert_eq!(S::Q_FRI, S::SPEC_QUERY_OFFSETS[5]);
    assert_eq!([1, 2, 3, 4].map(fri_path_len::<S>), S::SPEC_FRI_PATH_LENS);
    assert_eq!(S::LAYER0_PATH_LEN, S::SPEC_LAYER0_PATH_LEN);
    assert_eq!([1, 2, 3, 4].map(h_fri_cap::<S>), S::SPEC_H_FRI_CAPS);
    assert_eq!((S::H_FINAL_POLY, S::H_POW_NONCE), (S::SPEC_H_FINAL_POLY, S::SPEC_H_POW_NONCE));
    // The shape-independent part of the header.
    assert_eq!((H_SALT, H_TRACE_CAP, H_QUOTIENT_CAP, H_OOD), (8, 40, 1_064, 2_088));
    // The fragments: every query in exactly one.
    assert_eq!((S::NUM_FRAGMENTS, S::QUERIES_PER_FRAGMENT), (S::SPEC_NUM_FRAGMENTS, S::SPEC_QUERIES_PER_FRAGMENT));
    let mut next = 0;
    for f in 0..S::NUM_FRAGMENTS {
        let (s, e) = fragment_queries::<S>(f);
        assert_eq!(s, next, "fragment {f} starts where the one before it ends");
        assert!(e > s, "fragment {f} is not empty");
        next = e;
    }
    assert_eq!(next, S::NUM_QUERIES);
}

fn transcript_shape_is_accepted<S: Expect>() {
    let p = transcript_params::<S>();
    assert_eq!(p.num_ood_evals, S::SPEC_NUM_OOD_EVALS);
    // Q12 option B (founder decision 2026-09-23): gamma_c, delta_0..7, beta_0.
    assert_eq!(p.num_deep_coeffs, S::SPEC_NUM_DEEP_COEFFS);
    assert_eq!(S::BATCHED_FUNCTIONS, S::SPEC_NUM_DEEP_COEFFS);
    assert_eq!(p.num_composition_coeffs, S::SPEC_NUM_COMPOSITION_COEFFS);
    assert_eq!(p.commitment_bytes, 1_024);
    assert_eq!((p.num_queries, p.lde_domain_size), (S::SPEC_NUM_QUERIES, S::SPEC_LDE_SIZE as u64));
    assert_eq!(p.fri_final_poly_len, S::SPEC_FINAL_POLY_LEN);
    assert!(p01_transcript_v2::StarkTranscript::<H>::new(&[7u8; 32], p).is_ok());
}

fn domain_generators_have_the_right_order<S: Expect>() {
    let n = S::LDE_SIZE as u64;
    assert_eq!(n, S::SPEC_LDE_SIZE as u64);
    assert_eq!(S::OMEGA_LDE.exp(n), Felt::ONE);
    assert_eq!(S::OMEGA_LDE.exp(n / 2), -Felt::ONE);
    assert_eq!(S::OMEGA_TRACE.exp(S::SPEC_TRACE_LEN as u64), Felt::ONE);
    assert_ne!(S::OMEGA_TRACE.exp(S::SPEC_TRACE_LEN as u64 / 2), Felt::ONE);
    // The pair (j, j + |D0|/2) is (x, -x), and lde_x_inv is the inverse.
    for j in [0usize, 1, 777, S::PAIR_LEAVES - 1] {
        assert_eq!(lde_x::<S>(j + S::PAIR_LEAVES), -lde_x::<S>(j));
        assert_eq!(lde_x::<S>(j) * lde_x_inv::<S>(j), Felt::ONE);
    }
    // The coset misses the trace domain: h^n != 1.
    assert_ne!(SHIFT.exp(S::TRACE_LEN as u64), Felt::ONE);
}

fn one_fold_of_a_line_is_its_even_part_plus_beta_times_its_odd_part<S: Expect>() {
    // f(X) = a + b·X  ->  f'(Y) = a + beta·b, constant.
    let (a, b, beta) = (e(3, 1, 4, 1), e(1, 5, 9, 2), e(2, 6, 5, 3));
    let y = lde_x::<S>(12_345);
    let f = |x: Felt| a + b.mul_base(x);
    let folded = fold_pair(f(y), f(-y), y.inv().unwrap(), beta);
    assert_eq!(folded, a + beta * b);
}

fn final_polynomial_is_evaluated_in_ascending_order<S: Expect>() {
    let mut c = S::FinalPoly::filled(Ext::ZERO);
    let last = S::SPEC_FINAL_POLY_LEN - 1;
    assert_eq!(c.as_ref().len(), S::SPEC_FINAL_POLY_LEN);
    c.as_mut()[0] = e(1, 0, 0, 0);
    c.as_mut()[1] = e(0, 1, 0, 0);
    c.as_mut()[2] = e(0, 0, 0, 1);
    c.as_mut()[last] = e(0, 0, 1, 0);
    let y = Felt::from_canonical(2).unwrap();
    let want = e(1, 0, 0, 0)
        + e(0, 1, 0, 0).mul_base(y)
        + e(0, 0, 0, 1).mul_base(y.exp(2))
        + e(0, 0, 1, 0).mul_base(y.exp(last as u64));
    assert_eq!(eval_final(c.as_ref(), y), want);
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

fn hiding_counts_match_the_spec<S: Expect>() {
    use p01_compact_v2::zk::*;
    assert_eq!((N_F, S::N_D), (1, 2 * S::SPEC_NUM_QUERIES));
    assert_eq!(S::MASK_ROWS_MIN, S::SPEC_MASK_ROWS_MIN);
    assert_eq!(S::MASK_ROWS_MIN, 4 * S::SPEC_NUM_QUERIES + 2 * 4, "b = 4q + 2e, e = 4");
    assert_eq!(S::MASK_ROWS_MIN, mask_rows_per_query_count::<S>());
    assert_eq!(S::MAX_WITNESS_ROWS, S::SPEC_MAX_WITNESS_ROWS);
    assert_eq!(S::QUOTIENT_RANDOMIZER_MIN, S::SPEC_QUOTIENT_RANDOMIZER_LEN);
    assert_eq!(
        (S::QUOTIENT_RANDOMIZER_LEN, S::QUOTIENT_STRIDE, S::COMPOSITION_DEGREE_BOUND),
        (S::SPEC_QUOTIENT_RANDOMIZER_LEN, S::SPEC_QUOTIENT_STRIDE, S::SPEC_COMPOSITION_DEGREE_BOUND)
    );
    assert_eq!(S::QUOTIENT_FREE_DIMS, S::SPEC_QUOTIENT_FREE_DIMS);
    assert_eq!(S::QUOTIENT_RANDOMIZER_DIMS, S::SPEC_QUOTIENT_FREE_DIMS);
    assert_eq!((S::MASK_POLY_DIMS, S::MASK_OPENED_DIMS), (S::SPEC_MASK_POLY_DIMS, S::SPEC_MASK_OPENED_DIMS));
    assert_eq!(S::SALTED_LEAVES, S::SPEC_SALTED_LEAVES);
    assert_eq!(S::VIEW_DIMS, S::SPEC_VIEW_DIMS);
    assert_eq!(S::FRI_DEGREE_BOUND, S::TRACE_LEN);
}

fn the_mask_columns_are_the_coordinates_of_r<S: Expect>() {
    use p01_compact_v2::deep::mask_at;
    let wc = S::CONSTRAINED_COLUMNS;
    let mut row = S::Row::filled(Felt::ZERO);
    row.as_mut()[0] = Felt::from_u64_reduced(99); // a constrained value never enters R
    row.as_mut()[wc - 1] = Felt::from_u64_reduced(98);
    row.as_mut()[wc] = Felt::from_u64_reduced(5);
    row.as_mut()[wc + 1] = Felt::from_u64_reduced(6);
    row.as_mut()[wc + 2] = Felt::from_u64_reduced(7);
    row.as_mut()[wc + 3] = Felt::from_u64_reduced(8);
    assert_eq!(mask_at::<S>(&row), e(5, 6, 7, 8));
}

fn the_deep_draw_is_split_in_the_documented_order<S: Expect>() {
    use p01_compact_v2::deep::DeepCoeffs;
    let mut d = S::DeepDraw::filled(Ext::ZERO);
    for (i, v) in d.as_mut().iter_mut().enumerate() {
        *v = e(i as u64, 0, 0, 0);
    }
    let co = DeepCoeffs::<S>::from_draw(&d);
    let (wc, d) = (S::CONSTRAINED_COLUMNS, d.as_ref());
    // Option B of Q12: one gamma per constrained column, then the chunks'
    // deltas, then beta_0 (SPEC §5 step 6).
    assert_eq!(co.gamma.as_ref()[0], d[0]);
    assert_eq!(co.gamma.as_ref()[wc - 1], d[wc - 1]);
    assert_eq!(co.delta[0], d[wc]);
    assert_eq!(co.delta[QUOTIENT_SEGMENTS - 1], d[wc + QUOTIENT_SEGMENTS - 1]);
    assert_eq!(co.beta0, d[S::NUM_DEEP_COEFFS - 1]);
    assert_eq!(S::NUM_DEEP_COEFFS, wc + QUOTIENT_SEGMENTS + 1);
}

/// Option B of Q12, checked against its definition (SPEC §6.3), written here
/// independently of `deep.rs`: U_c is the line through (z, T_c(z)) and
/// (z·g, T_c(z·g)) in Lagrange form, each column gets its own two-point
/// quotient, each chunk its own one-point quotient, every division is done
/// separately, and R is added with coefficient 1.
fn the_layer0_function_is_option_b_of_q12<S: Expect>() {
    use p01_compact_v2::deep::{deep_at, DeepCoeffs, DeepPrecomp, OodFrame};

    let mut s = 0x0B0B_u64;
    let mut felt = move || {
        s = s.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        Felt::from_u64_reduced(s)
    };
    let mut ext = || {
        let (a, b, c, d) = (felt(), felt(), felt(), felt());
        Ext::new(a, b, c, d)
    };
    let z = ext();
    assert!(!z.is_base());
    let g = S::OMEGA_TRACE;
    let zg = z.mul_base(g);
    let wc = S::CONSTRAINED_COLUMNS;
    let mut frame = OodFrame::<S>::zero();
    for v in frame.cur.as_mut().iter_mut().chain(frame.next.as_mut().iter_mut()).chain(frame.quot.iter_mut()) {
        *v = ext();
    }
    let mut d = S::DeepDraw::filled(Ext::ZERO);
    for v in d.as_mut().iter_mut() {
        *v = ext();
    }
    let co = DeepCoeffs::<S>::from_draw(&d);
    let pre = DeepPrecomp::new(z, g, &frame, &co).expect("z·g != z");
    let x = lde_x::<S>(4_242);
    let mut row = S::Row::filled(Felt::ZERO);
    for (i, v) in row.as_mut().iter_mut().enumerate() {
        *v = Felt::from_u64_reduced(1_000 + 7 * i as u64);
    }
    let quot: [Ext; QUOTIENT_SEGMENTS] = core::array::from_fn(|_| ext());

    let xe = Ext::from_base(x);
    let inv = |v: Ext| v.inv().expect("non-zero");
    let (r, dd) = (row.as_ref(), d.as_ref());
    let mut want = Ext::ZERO;
    for c in 0..wc {
        let u = frame.cur.as_ref()[c] * (xe - zg) * inv(z - zg) + frame.next.as_ref()[c] * (xe - z) * inv(zg - z);
        want += dd[c] * (Ext::from_base(r[c]) - u) * inv((xe - z) * (xe - zg));
    }
    for j in 0..QUOTIENT_SEGMENTS {
        want += dd[wc + j] * (quot[j] - frame.quot[j]) * inv(xe - z);
    }
    want += Ext::new(r[wc], r[wc + 1], r[wc + 2], r[wc + 3]);
    assert_eq!(deep_at::<S>(&pre, &co, x, &row, &quot).unwrap(), want);

    // The gamma of a column weighs that column's two-point quotient only: a
    // change of T_c(z·g) moves the value, so the next-row value is bound.
    let mut frame2 = frame;
    frame2.next.as_mut()[5] += Ext::ONE;
    let pre2 = DeepPrecomp::new(z, g, &frame2, &co).unwrap();
    assert_ne!(deep_at::<S>(&pre2, &co, x, &row, &quot).unwrap(), want);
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
    fn ext(&mut self) -> Ext {
        let (a, b, c, d) = (self.felt(), self.felt(), self.felt(), self.felt());
        Ext::new(a, b, c, d)
    }
}

/// Horner over F_p^4, coefficients ascending.
#[cfg(feature = "prover")]
fn eval_at(coeffs: &[Ext], z: Ext) -> Ext {
    coeffs.iter().rev().fold(Ext::ZERO, |acc, c| acc * z + *c)
}

#[cfg(feature = "prover")]
fn the_randomized_split_keeps_every_chunk_below_n_and_recombines_to_q<S: Expect>() {
    use p01_compact_v2::prover::randomized_split;
    use p01_compact_v2::verify::recombine_quotient;

    let mut r = Lcg(0x5EED_0052);
    let q: Vec<Ext> = (0..S::SPEC_COMPOSITION_DEGREE_BOUND).map(|_| r.ext()).collect();
    let t: Vec<Vec<Ext>> =
        (0..QUOTIENT_SEGMENTS - 1).map(|_| (0..S::SPEC_QUOTIENT_RANDOMIZER_LEN).map(|_| r.ext()).collect()).collect();
    let chunks = randomized_split::<S>(&q, &t).expect("q fits the bound");
    assert_eq!(chunks.len(), QUOTIENT_SEGMENTS);
    // n coefficients each: every chunk has degree < n.
    assert!(chunks.iter().all(|c| c.len() == S::SPEC_TRACE_LEN));

    // The randomizers telescope: the chunks recombine to q at any point.
    let z = r.ext();
    let at_z: [Ext; QUOTIENT_SEGMENTS] = core::array::from_fn(|i| eval_at(&chunks[i], z));
    assert_eq!(recombine_quotient::<S>(z, &at_z), eval_at(&q, z));

    // Another randomizer moves the chunks but not what they recombine to.
    let mut t2 = t.clone();
    t2[3][10] += Ext::ONE;
    let chunks2 = randomized_split::<S>(&q, &t2).expect("q fits the bound");
    let at_z2: [Ext; QUOTIENT_SEGMENTS] = core::array::from_fn(|i| eval_at(&chunks2[i], z));
    assert_ne!(at_z2, at_z);
    assert_eq!(recombine_quotient::<S>(z, &at_z2), eval_at(&q, z));

    // One coefficient past the composition bound is refused.
    let mut long = q.clone();
    long.push(Ext::ONE);
    assert!(randomized_split::<S>(&long, &t).is_err());
    // So are randomizers of the wrong count or length.
    assert!(randomized_split::<S>(&q, &t[1..]).is_err());
    let mut short = t.clone();
    short[6].pop();
    assert!(randomized_split::<S>(&q, &short).is_err());
}
