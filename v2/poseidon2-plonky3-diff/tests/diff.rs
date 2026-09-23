//! (2) Differential test of p01-poseidon2 against Plonky3 (github.com/Plonky3/Plonky3, rev
//! ca4da2daa2e0dfdd31419af5c870813083398955): Plonky3's Goldilocks arithmetic and its generic
//! Poseidon2 layer functions (`external_initial_permute_state`, `internal_permute_state`,
//! `external_terminal_permute_state`, `matmul_internal`, `add_rc_and_sbox_generic`) with the
//! Horizen Labs 4x4 matrix `HLMDSMat4`, fed with the Horizen Labs t = 12 constants.
//!
//! Plonky3's own `default_goldilocks_poseidon2_12` is a different instance (other M4, other
//! internal diagonal), so it is not comparable output for output; its generic layers are.

use p01_poseidon2::constants::{DIAG_M_1, EXT_FINAL, EXT_INIT, INTERNAL};
use p01_poseidon2::field::P;
use p01_poseidon2::permutation::permute;
use p3_field::PrimeField64;
use p3_goldilocks::Goldilocks;
use p3_poseidon2::{
    add_rc_and_sbox_generic, external_initial_permute_state, external_terminal_permute_state, internal_permute_state,
    matmul_internal, poseidon2_round_numbers_128, HLMDSMat4,
};

type F = Goldilocks;

const DIAG: [F; 12] = Goldilocks::new_array(DIAG_M_1);

fn hl_internal_layer(s: &mut [F; 12]) {
    matmul_internal::<F, F, 12>(s, DIAG);
}

fn plonky3_hl_permute(input: [u64; 12]) -> [u64; 12] {
    let ext_init: Vec<[F; 12]> = EXT_INIT.iter().map(|r| Goldilocks::new_array(*r)).collect();
    let ext_final: Vec<[F; 12]> = EXT_FINAL.iter().map(|r| Goldilocks::new_array(*r)).collect();
    let internal: Vec<F> = INTERNAL.iter().map(|&c| Goldilocks::new(c)).collect();
    let mut s: [F; 12] = Goldilocks::new_array(input);
    external_initial_permute_state(&mut s, &ext_init, add_rc_and_sbox_generic::<F, F, 7>, &HLMDSMat4);
    internal_permute_state::<F, F, 12, 7>(&mut s, hl_internal_layer, &internal);
    external_terminal_permute_state(&mut s, &ext_final, add_rc_and_sbox_generic::<F, F, 7>, &HLMDSMat4);
    s.map(|x| x.as_canonical_u64())
}

/// splitmix64: deterministic, dependency-free input generator.
struct SplitMix(u64);
impl SplitMix {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e3779b97f4a7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }
    fn felt(&mut self) -> u64 {
        loop {
            let v = self.next();
            if v < P {
                return v;
            }
        }
    }
}

#[test]
fn plonky3_layers_with_hl_constants_reproduce_the_hl_kat() {
    let out = plonky3_hl_permute(core::array::from_fn(|i| i as u64));
    assert_eq!(out[0], 0x01eaef96bdf1c0c1);
    assert_eq!(out[11], 0x6a50450ddf85a6ed);
}

#[test]
fn plonky3_round_numbers_for_goldilocks_width_12_x7_are_8_and_22() {
    let (rf, rp) = poseidon2_round_numbers_128::<F>(12, 7).expect("table entry");
    assert_eq!((rf, rp), (8, 22));
}

#[test]
fn differential_100k_random_inputs() {
    let n: usize = std::env::var("P01_DIFF_N").ok().and_then(|v| v.parse().ok()).unwrap_or(100_000);
    // Seed: the ASCII bytes "p01-wp2\0" read little-endian.
    let mut rng = SplitMix(u64::from_le_bytes(*b"p01-wp2\0"));
    let mut edge = vec![[0u64; 12], [P - 1; 12], core::array::from_fn(|i| if i % 2 == 0 { 0 } else { P - 1 })];
    edge.push(core::array::from_fn(|i| 1u64 << (i * 5)));
    let mut checked = 0usize;
    for input in edge.into_iter().chain((0..n).map(|_| core::array::from_fn(|_| rng.felt()))) {
        let mut ours = input;
        permute(&mut ours);
        let theirs = plonky3_hl_permute(input);
        assert_eq!(ours, theirs, "mismatch on input {input:x?}");
        checked += 1;
    }
    eprintln!("differential: {checked} inputs identical (Plonky3 rev ca4da2da vs p01-poseidon2)");
    assert_eq!(checked, n + 4);
}
