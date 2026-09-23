//! Native cost of one permutation (and of the fixed-mode / sponge helpers built on it).
//! `cargo run -p p01-poseidon2 --example bench --profile measure -- [iters] [reps]`
//! Chained calls (each output feeds the next input) so the compiler cannot batch or skip them.
use std::hint::black_box;
use std::time::Instant;

use p01_poseidon2::hash::{hash_elements, nullifier, Digest, Domain};
use p01_poseidon2::permutation::permute;
use p01_poseidon2::tree::compress;

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[v.len() / 2]
}

fn main() {
    let iters: u64 = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(1_000_000);
    let reps: usize = std::env::args().nth(2).and_then(|s| s.parse().ok()).unwrap_or(11);
    println!("iters per rep = {iters}, reps = {reps}; reporting min / median / max ns per call");

    let mut per = Vec::new();
    let mut s: [u64; 12] = core::array::from_fn(|i| i as u64);
    for _ in 0..reps {
        let t = Instant::now();
        for _ in 0..iters {
            permute(black_box(&mut s));
        }
        per.push(t.elapsed().as_nanos() as f64 / iters as f64);
    }
    black_box(s);
    let (mn, md, mx) = (per.iter().cloned().fold(f64::MAX, f64::min), median(per.clone()), per.iter().cloned().fold(0.0, f64::max));
    println!("permute (t=12, 8+22):      min {mn:.1}  median {md:.1}  max {mx:.1} ns  -> {:.2} M perm/s (median)", 1e3 / md);

    // R_P = 23 (TIMING ONLY: HL constants plus one repeated internal constant; not an instance).
    let hl = p01_poseidon2::permutation::HL_GOLDILOCKS_12;
    let p23 = p01_poseidon2::permutation::Params::<23> {
        ext_init: hl.ext_init,
        internal: core::array::from_fn(|i| hl.internal[i.min(21)]),
        ext_final: hl.ext_final,
        diag_m_1: hl.diag_m_1,
    };
    let mut per = Vec::new();
    for _ in 0..reps {
        let t = Instant::now();
        for _ in 0..iters {
            p01_poseidon2::permutation::permute_with(&p23, black_box(&mut s));
        }
        per.push(t.elapsed().as_nanos() as f64 / iters as f64);
    }
    black_box(s);
    println!("permute_with R_P=23 (timing only): median {:.1} ns", median(per));

    let mut per = Vec::new();
    for _ in 0..reps {
        let t = Instant::now();
        for _ in 0..iters {
            permute(black_box(&mut s));
        }
        per.push(t.elapsed().as_nanos() as f64 / iters as f64);
    }
    black_box(s);
    println!("permute R_P=22 (again, same run):  median {:.1} ns", median(per));

    let mut per = Vec::new();
    let mut a = Digest::from_limbs([1, 2, 3, 4]).unwrap();
    let b = Digest::from_limbs([5, 6, 7, 8]).unwrap();
    for _ in 0..reps {
        let t = Instant::now();
        for _ in 0..iters {
            a = compress(black_box(&a), black_box(&b));
        }
        per.push(t.elapsed().as_nanos() as f64 / iters as f64);
    }
    black_box(a);
    println!("compress (Merkle node):    median {:.1} ns", median(per));

    let mut per = Vec::new();
    for _ in 0..reps {
        let t = Instant::now();
        for _ in 0..iters {
            a = nullifier(black_box(&a), black_box(&b));
        }
        per.push(t.elapsed().as_nanos() as f64 / iters as f64);
    }
    black_box(a);
    println!("nullifier:                 median {:.1} ns", median(per));

    let msg: Vec<u64> = (0..32).collect();
    let mut per = Vec::new();
    let mut acc = 0u64;
    for _ in 0..reps {
        let t = Instant::now();
        for _ in 0..iters / 4 {
            acc ^= hash_elements(Domain::GENERIC, black_box(&msg)).unwrap().limbs()[0];
        }
        per.push(t.elapsed().as_nanos() as f64 / (iters / 4) as f64);
    }
    black_box(acc);
    println!("sponge 32 felts (5 perms): median {:.1} ns", median(per));

    // Full depth-22 path = 22 compressions.
    let mut per = Vec::new();
    for _ in 0..reps {
        let t = Instant::now();
        for _ in 0..iters / 22 {
            for _ in 0..22 {
                a = compress(black_box(&a), black_box(&b));
            }
        }
        per.push(t.elapsed().as_nanos() as f64 / (iters / 22) as f64);
    }
    black_box(a);
    println!("depth-22 path (22 nodes):  median {:.1} ns", median(per));
}
