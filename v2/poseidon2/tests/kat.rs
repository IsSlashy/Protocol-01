//! (1) Published test vectors for Poseidon2 Goldilocks t = 12.
//!
//! Source: Horizen Labs reference implementation,
//! https://github.com/HorizenLabs/poseidon2/blob/055bde3f4782731ba5f5ce5888a440a94327eaf3/plain_implementations/src/poseidon2/poseidon2.rs
//! `mod poseidon2_tests_goldilocks`, `fn kats`: POSEIDON2_GOLDILOCKS_12_PARAMS applied to
//! the input (0, 1, ..., 11).
#![allow(clippy::needless_range_loop, clippy::manual_is_multiple_of, clippy::manual_repeat_n, clippy::assertions_on_constants, clippy::doc_lazy_continuation)] // test code: index-heavy linear algebra

use p01_poseidon2::permutation::{permute, ROUNDS_F, ROUNDS_P, WIDTH};

const HL_KAT_OUT: [u64; 12] = [
    0x01eaef96bdf1c0c1,
    0x1f0d2cc525b2540c,
    0x6282c1dfe1e0358d,
    0xe780d721f698e1e6,
    0x280c0b6f753d833b,
    0x1b942dd5023156ab,
    0x43f0df3fcccb8398,
    0xe8e8190585489025,
    0x56bdbf72f77ada22,
    0x7911c32bf9dcd705,
    0xec467926508fbe67,
    0x6a50450ddf85a6ed,
];

#[test]
fn instance_shape_is_the_founder_decision_d2() {
    assert_eq!(WIDTH, 12);
    assert_eq!(ROUNDS_F, 8);
    assert_eq!(ROUNDS_P, 22);
}

#[test]
fn horizen_labs_kat_input_0_to_11() {
    let mut s: [u64; 12] = core::array::from_fn(|i| i as u64);
    permute(&mut s);
    assert_eq!(s, HL_KAT_OUT);
}

#[test]
fn permutation_is_not_the_identity_and_is_deterministic() {
    let mut a = [0u64; 12];
    let mut b = [0u64; 12];
    permute(&mut a);
    permute(&mut b);
    assert_eq!(a, b);
    assert_ne!(a, [0u64; 12]);
}

#[test]
fn non_canonical_inputs_are_reduced_before_use() {
    // x and x + p (when it fits in u64) must give the same output.
    let p = p01_poseidon2::field::P;
    let mut a: [u64; 12] = core::array::from_fn(|i| i as u64);
    let mut b = a;
    b[3] += p; // 3 + p < 2^64
    permute(&mut a);
    permute(&mut b);
    assert_eq!(a, b);
}
