//! Native wall-clock timing of the compact-v2 prover and verifier on the TEST
//! AIR (feature `test-air`): one thread, one proof at a time, for one proof
//! shape. It times the proof system at that shape (profile R: n = 1,024,
//! |D0| = 32,768, 34 trace-tree columns, 36 queries; profile V48: n = 4,096,
//! |D0| = 131,072, 64 trace-tree columns, 48 queries; profile V36: V48 with
//! 36 queries; all with 8 chunks, 5 folds and 16 grinding bits). The real
//! AIRs (WP5) have their own composition
//! cost, and grinding time varies with the nonce, so this is a shape
//! measurement, not a benchmark of a deployed circuit.
//!
//!   cargo run --release --manifest-path v2/Cargo.toml -p p01-compact-v2 \
//!     --features test-air --example prove_timing -- [runs] [R|V48|V36]

use std::time::{Duration, Instant};

use p01_compact_v2::prover::{prove, AirProver, Csprng, ProverInput};
use p01_compact_v2::shape::FixedArray;
use p01_compact_v2::statement::{digest_for_proof, PublicStatement};
use p01_compact_v2::params::{ProfileV36, ProfileV48, CIRCUIT_VJS};
use p01_compact_v2::test_air::{build_trace, HashDrbg, TestAir, TestSpendAir};
use p01_compact_v2::verify::{finalize, verify_fragment, FragmentReceipt};
use p01_compact_v2::{Felt, Shape};
use p01_transcript_v2::Sha2Backend as H;

fn median(v: &mut [Duration]) -> Duration {
    v.sort();
    v[v.len() / 2]
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1e3
}

/// Times `runs` proofs of the test AIR `A` of the shape `A::Shape`, the
/// witness of each built by `build` from a secret drawn from the run's source.
fn time<A: AirProver>(runs: usize, build: impl Fn(&PublicStatement<A::Shape>, &[Felt]) -> p01_compact_v2::prover::Trace) {
    let deployment = [0xD5u8; 32];
    let submitter = [0x5Bu8; 32];
    let npi = A::NUM_PUBLIC_INPUTS;
    let mut limbs = <<A::Shape as Shape>::PiLimbs as FixedArray<u64>>::filled(0);
    for (i, l) in limbs.as_mut().iter_mut().take(npi).enumerate() {
        *l = 10 + i as u64;
    }
    let pi = PublicStatement::<A::Shape>::new(A::CIRCUIT_ID, limbs);
    let (mut t_prove, mut t_frag, mut t_final) = (Vec::new(), Vec::new(), Vec::new());
    let mut nonces = Vec::new();
    let (proof_bytes, pow_at) = (<A::Shape as Shape>::PROOF_BYTES, <A::Shape as Shape>::H_POW_NONCE);
    for run in 0..runs {
        let mut rng = HashDrbg::new([run as u8; 32]);
        let mut secret = vec![Felt::ZERO; <A::Shape as Shape>::CONSTRAINED_COLUMNS - npi];
        rng.fill_felts(&mut secret);
        let trace = build(&pi, &secret);
        let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &deployment, submitter: &submitter };
        let t0 = Instant::now();
        let proof = prove::<A, H, _>(&input, &mut rng).expect("honest proof");
        t_prove.push(t0.elapsed());
        assert_eq!(proof.len(), proof_bytes);
        nonces.push(u64::from_le_bytes(proof[pow_at..pow_at + 8].try_into().unwrap()));
        let d = digest_for_proof::<A::Shape, H>(&proof, &pi, &deployment, &submitter).unwrap();
        let mut receipts = <<A::Shape as Shape>::Receipts as FixedArray<FragmentReceipt>>::filled(FragmentReceipt::EMPTY);
        for (f, r) in receipts.as_mut().iter_mut().enumerate() {
            let t1 = Instant::now();
            *r = verify_fragment::<A::Shape, H>(&d, &proof, f).expect("fragment");
            t_frag.push(t1.elapsed());
        }
        let t2 = Instant::now();
        finalize::<A, H>(&proof, &pi, &deployment, &submitter, &receipts).expect("phase 2");
        t_final.push(t2.elapsed());
    }
    let (min_p, max_p) = (*t_prove.iter().min().unwrap(), *t_prove.iter().max().unwrap());
    println!(
        "compact-v2 test AIR, profile {}, native, {runs} proofs, {} bytes each, {} fragments of at most {} queries",
        <A::Shape as Shape>::LABEL,
        proof_bytes,
        <A::Shape as Shape>::NUM_FRAGMENTS,
        <A::Shape as Shape>::QUERIES_PER_FRAGMENT
    );
    println!("target: {} {}", std::env::consts::OS, std::env::consts::ARCH);
    println!("prove      median {:8.2} ms   min {:8.2} ms   max {:8.2} ms", ms(median(&mut t_prove)), ms(min_p), ms(max_p));
    println!("fragment   median {:8.3} ms   ({} fragment runs)", ms(median(&mut t_frag)), t_frag.len());
    println!("phase 2    median {:8.3} ms   (test AIR at z, digest and replay included)", ms(median(&mut t_final)));
    nonces.sort();
    println!("grinding nonces (sorted): {nonces:?}");
}

fn main() {
    let runs: usize = std::env::args().nth(1).and_then(|a| a.parse().ok()).unwrap_or(15);
    let shape = std::env::args().nth(2).unwrap_or_else(|| "R".into());
    match shape.as_str() {
        "R" => time::<TestSpendAir>(runs, |pi, s| build_trace::<_, { p01_compact_v2::params::CIRCUIT_SPEND }>(pi, s).expect("witness")),
        "V48" => time::<TestAir<ProfileV48, CIRCUIT_VJS>>(runs, |pi, s| build_trace::<_, CIRCUIT_VJS>(pi, s).expect("witness")),
        "V36" => time::<TestAir<ProfileV36, CIRCUIT_VJS>>(runs, |pi, s| build_trace::<_, CIRCUIT_VJS>(pi, s).expect("witness")),
        other => panic!("unknown shape {other:?}: expected R, V48 or V36"),
    }
}
