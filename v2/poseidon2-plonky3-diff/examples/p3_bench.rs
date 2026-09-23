//! Same-machine baseline: Plonky3's own optimised Goldilocks width-12 Poseidon2
//! (`default_goldilocks_poseidon2_12`: 8 + 22 rounds, x^7, other constants) vs p01-poseidon2.
use std::hint::black_box;
use std::time::Instant;

use p3_goldilocks::{default_goldilocks_poseidon2_12, Goldilocks};
use p3_symmetric::Permutation;

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[v.len() / 2]
}

fn main() {
    let iters = 1_000_000u64;
    let reps = 11;
    let p3 = default_goldilocks_poseidon2_12();
    let mut s: [Goldilocks; 12] = Goldilocks::new_array(core::array::from_fn(|i| i as u64));
    let mut per = Vec::new();
    for _ in 0..reps {
        let t = Instant::now();
        for _ in 0..iters {
            p3.permute_mut(black_box(&mut s));
        }
        per.push(t.elapsed().as_nanos() as f64 / iters as f64);
    }
    let _ = black_box(s);
    println!("Plonky3 default_goldilocks_poseidon2_12 (scalar build): median {:.1} ns", median(per));
    let mut u: [u64; 12] = core::array::from_fn(|i| i as u64);
    let mut per = Vec::new();
    for _ in 0..reps {
        let t = Instant::now();
        for _ in 0..iters {
            p01_poseidon2::permutation::permute(black_box(&mut u));
        }
        per.push(t.elapsed().as_nanos() as f64 / iters as f64);
    }
    black_box(u);
    println!("p01-poseidon2 permute (this build profile):             median {:.1} ns", median(per));
}
