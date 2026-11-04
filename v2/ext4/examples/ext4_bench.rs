//! Native cost of the F_p^4 operations (dependent chains, so this is latency
//! per operation on the host CPU, not SBF compute units).
//! Run: cargo run -p p01-ext4 --profile measure --example ext4_bench
use p01_ext4::{Ext4, Felt};
use std::hint::black_box;
use std::time::Instant;

const REPS: usize = 7;

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[v.len() / 2]
}

fn time<F: FnMut() -> u64>(name: &str, iters: u64, mut f: F) {
    let mut runs = Vec::new();
    let mut sink = 0u64;
    for _ in 0..REPS {
        let t = Instant::now();
        sink ^= f();
        runs.push(t.elapsed().as_nanos() as f64 / iters as f64);
    }
    let (lo, hi) = (runs.iter().cloned().fold(f64::MAX, f64::min), runs.iter().cloned().fold(0.0, f64::max));
    println!("{name:<40} median {:>9.2} ns/op   (min {:.2}, max {:.2}, {REPS} runs x {iters} ops)  [{}]", median(runs), lo, hi, sink & 1);
}

fn main() {
    let a = Ext4::from_canonical_u64s([0x1234_5678_9abc_def0, 0x0fed_cba9_8765_4321, 0x1122_3344_5566_7788, 0x99aa_bbcc_ddee_ff00]).unwrap();
    let b = Ext4::from_canonical_u64s([0xdead_beef_0bad_f00d, 0x0123_4567_89ab_cdef, 0x7777_8888_9999_aaaa, 0x0f0f_0f0f_f0f0_f0f0]).unwrap();
    let s = Felt::from_canonical(0x5555_6666_7777_8888).unwrap();
    const N: u64 = 2_000_000;

    time("Felt mul", N, || { let mut x = black_box(s); for _ in 0..N { x = x.mul(black_box(s)); } x.as_u64() });
    time("Ext4 add", N, || { let mut x = black_box(a); for _ in 0..N { x += black_box(b); } x.to_u64s()[0] });
    time("Ext4 mul (wide sums, the verifier's)", N, || { let mut x = black_box(a); for _ in 0..N { x *= black_box(b); } x.to_u64s()[0] });
    time("Ext4 mul (schoolbook, 16 base muls)", N, || { let mut x = black_box(a); for _ in 0..N { x = x.mul_schoolbook(black_box(b)); } x.to_u64s()[0] });
    time("Ext4 mul (Karatsuba, 9 base muls)", N, || { let mut x = black_box(a); for _ in 0..N { x = x.mul_karatsuba(black_box(b)); } x.to_u64s()[0] });
    time("Ext4 square", N, || { let mut x = black_box(a); for _ in 0..N { x = x.square(); } x.to_u64s()[0] });
    time("Ext4 mul by base scalar", N, || { let mut x = black_box(a); for _ in 0..N { x = x.mul_base(black_box(s)); } x.to_u64s()[0] });
    time("Ext4 frobenius", N, || { let mut x = black_box(a); for _ in 0..N { x = x.frobenius(); } x.to_u64s()[0] });
    time("Ext4 inverse (norm)", 20_000, || { let mut x = black_box(a); for _ in 0..20_000 { x = (x + Ext4::ONE).inv().unwrap(); } x.to_u64s()[0] });
}
