//! Native cost of transcript operations (host CPU, software SHA-256 from `sha2`).
//! Run: cargo run -p p01-transcript-v2 --profile measure --example transcript_bench
use core::num::NonZeroU64;
use p01_transcript_v2::Ext;
use p01_transcript_v2::{statement_digest, Sha2Backend, Statement, Step, Transcript, GRINDING_BITS_V2};
use std::hint::black_box;
use std::time::Instant;

const REPS: usize = 7;

fn report(name: &str, mut runs: Vec<f64>, unit: &str, per: u64) {
    runs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    println!("{name:<44} median {:>10.2} {unit}   (min {:.2}, max {:.2}, {REPS} runs x {per})", runs[runs.len() / 2], runs[0], runs[runs.len() - 1]);
}

fn main() {
    let n = 100_000u64;
    let mut t = Transcript::<Sha2Backend>::new(&[1; 32]);
    let data = [7u8; 32];
    let mut runs = Vec::new();
    for _ in 0..REPS {
        let s = Instant::now();
        for _ in 0..n { t.absorb(Step::TraceCommit, 0, black_box(&data)); }
        runs.push(s.elapsed().as_nanos() as f64 / n as f64);
    }
    report("absorb 32 bytes", runs, "ns/op", n);

    let mut runs = Vec::new();
    let mut acc = Ext::ZERO;
    for _ in 0..REPS {
        let s = Instant::now();
        for _ in 0..n { acc += t.challenge_ext(Step::FriFold, 0); }
        runs.push(s.elapsed().as_nanos() as f64 / n as f64);
    }
    report("challenge_ext (1 ext + ratchet)", runs, "ns/op", n);

    let mut runs = Vec::new();
    let mut out = [0u64; 36];
    let dom = NonZeroU64::new(1 << 15).unwrap();
    for _ in 0..REPS {
        let s = Instant::now();
        for _ in 0..(n / 10) { t.challenge_indices(Step::QueryPositions, 0, dom, &mut out); }
        runs.push(s.elapsed().as_nanos() as f64 / (n / 10) as f64);
    }
    report("36 query positions in 2^15", runs, "ns/op", n / 10);

    let pis = [0u8; 8 * 8];
    let mut runs = Vec::new();
    for _ in 0..REPS {
        let s = Instant::now();
        for i in 0..n {
            let salt = [i as u8; 32];
            black_box(statement_digest::<Sha2Backend>(&Statement { version: 2, air_id: 1, circuit_id: 7, deployment: &[0; 32], submitter: &[1; 32], salt: &salt, public_inputs: &pis }).unwrap());
        }
        runs.push(s.elapsed().as_nanos() as f64 / n as f64);
    }
    report("statement digest (8 public inputs)", runs, "ns/op", n);

    // Grinding: 64 independent states, the average cost of the nonce search.
    let mut runs = Vec::new();
    let mut nonces = 0u64;
    for r in 0..REPS {
        let s = Instant::now();
        for k in 0..64u64 {
            let mut d = [0u8; 32];
            d[0] = r as u8;
            d[1] = k as u8;
            let mut g = Transcript::<Sha2Backend>::new(&d);
            g.absorb(Step::FriFinalPoly, 0, &k.to_le_bytes());
            nonces += g.grind(GRINDING_BITS_V2).unwrap() + 1;
        }
        runs.push(s.elapsed().as_secs_f64() * 1000.0 / 64.0);
    }
    report(&format!("grind {GRINDING_BITS_V2} bits (prover, per proof)"), runs, "ms/op", 64);
    println!(
        "mean hashes per {GRINDING_BITS_V2}-bit grind: {:.0} (expected 2^{GRINDING_BITS_V2} = {})  [{}]",
        nonces as f64 / (REPS as f64 * 64.0),
        1u64 << GRINDING_BITS_V2,
        acc.to_u64s()[0] & 1
    );
}
