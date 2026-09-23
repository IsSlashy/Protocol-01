//! (3) The linear-layer conditions of the Poseidon2 paper (eprint 2023/323, Sect. 5), checked
//! by computation over GF(p):
//!  * M4 is MDS (all 69 square submatrices nonsingular), hence M_E = circ(2 M4, M4, M4) is the
//!    paper's construction for t = 12; M_E is invertible;
//!  * M_I = J + diag(mu - 1) is invertible;
//!  * no arbitrarily long invariant subspace trail: the minimal polynomial of M_I^k has degree
//!    t and is irreducible for k = 1..2t (the condition the HL generator enforces, from
//!    Grassi-Rechberger-Schofnegger, "Proving resistance against infinitely long subspace
//!    trails", ToSC 2021);
//!  * HL algorithms 2/3 (s = 1): the Krylov space of e_0 under M_I^r has dimension t, r = 1..4t.
//! Plus a negative control so the checker is shown to be able to say "no".
#![allow(clippy::needless_range_loop, clippy::manual_is_multiple_of, clippy::manual_repeat_n, clippy::assertions_on_constants, clippy::doc_lazy_continuation)] // test code: index-heavy linear algebra

mod common;

use common::*;
use p01_poseidon2::constants::DIAG_M_1;

#[test]
fn m4_is_mds() {
    let mut n = 0;
    for k in 1..=4usize {
        let subsets: Vec<Vec<usize>> = (0u32..16).filter(|s| s.count_ones() as usize == k)
            .map(|s| (0..4).filter(|i| s >> i & 1 == 1).collect()).collect();
        for r in &subsets {
            for c in &subsets {
                let sub: Mat = r.iter().map(|&i| c.iter().map(|&j| M4[i][j]).collect()).collect();
                assert_ne!(det(&sub), 0, "singular minor rows {r:?} cols {c:?}");
                n += 1;
            }
        }
    }
    assert_eq!(n, 69);
}

#[test]
fn external_and_internal_matrices_are_invertible() {
    assert_ne!(det(&external_matrix()), 0);
    assert_ne!(det(&internal_matrix(&DIAG_M_1)), 0);
}

#[test]
fn crate_linear_layers_equal_the_dense_matrices() {
    // The crate's fast M_E / M_I must be the dense matrices above: compare on unit vectors
    // and a random vector.
    use p01_poseidon2::permutation::{external_linear_layer, internal_linear_layer};
    let me = external_matrix();
    let mi = internal_matrix(&DIAG_M_1);
    let mut vecs: Vec<[u64; 12]> = (0..12).map(|i| core::array::from_fn(|j| (i == j) as u64)).collect();
    vecs.push(core::array::from_fn(|j| (0x9e3779b97f4a7c15u64.wrapping_mul(j as u64 + 1)) % P));
    vecs.push([P - 1; 12]);
    for v in vecs {
        let mut a = v;
        external_linear_layer(&mut a);
        assert_eq!(a.to_vec(), mat_vec(&me, &v));
        let mut b = v;
        internal_linear_layer(&mut b, &DIAG_M_1);
        assert_eq!(b.to_vec(), mat_vec(&mi, &v));
    }
}

#[test]
fn internal_matrix_minpoly_condition_k_1_to_24() {
    assert_eq!(minpoly_condition(&internal_matrix(&DIAG_M_1)), None);
}

#[test]
fn internal_matrix_krylov_condition_r_1_to_48() {
    let mi = internal_matrix(&DIAG_M_1);
    let mut mr = mi.clone();
    for r in 1..=48 {
        let mut v = vec![0u64; 12];
        v[0] = 1;
        let mut kry = vec![v.clone()];
        for _ in 0..11 {
            v = mat_vec(&mr, &v);
            kry.push(v.clone());
        }
        assert_eq!(rank(&kry), 12, "Krylov(e0, M_I^{r}) is not full");
        mr = mat_mul(&mi, &mr);
    }
}

#[test]
fn negative_control_the_checker_rejects_bad_diagonals() {
    // All-equal diagonal: M_I = J + c I has eigenvalue c with multiplicity 11 -> reducible.
    assert_eq!(minpoly_condition(&internal_matrix(&[5; 12])), Some(1));
    // Plonky3's small width-12 diagonal (MATRIX_DIAG_12_GOLDILOCKS, used with a different M4
    // and different constants) is not ours; it must not accidentally equal ours.
    let p3: [u64; 12] = [
        0xfffffffeffffffff, 1, 2, 0x7fffffff80000001, 3, 4, 0x7fffffff80000000,
        0xfffffffefffffffe, 0xfffffffefffffffd, 0xbfffffff40000001, 0x3fffffffc0000000, 0xdfffffff20000001,
    ];
    assert_ne!(p3, DIAG_M_1);
}
