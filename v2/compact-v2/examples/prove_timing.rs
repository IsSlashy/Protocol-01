//! Native wall-clock timing of the compact-v2 prover and verifier on the TEST
//! AIR (feature `test-air`): one thread, one proof at a time. It times the
//! proof system at the v2 shape (n = 1,024, |D0| = 32,768, 34 trace-tree
//! columns, 8 chunks, 5 folds, 36 queries, 16 grinding bits). The real C6v2
//! and C7v2 AIRs (WP5) have their own composition cost, and grinding time
//! varies with the nonce, so this is a shape measurement, not a benchmark of
//! a deployed circuit.
//!
//!   cargo run --release --manifest-path v2/Cargo.toml -p p01-compact-v2 \
//!     --features test-air --example prove_timing -- [runs]

use std::time::{Duration, Instant};

use p01_compact_v2::layout::PROOF_BYTES;
use p01_compact_v2::params::{CIRCUIT_SPEND, NUM_FRAGMENTS};
use p01_compact_v2::prover::{prove, Csprng, ProverInput};
use p01_compact_v2::statement::{digest_for_proof, PublicInputs};
use p01_compact_v2::test_air::{build_trace, HashDrbg, TestSpendAir};
use p01_compact_v2::verify::{finalize, verify_fragment, FragmentReceipt};
use p01_compact_v2::Felt;
use p01_poseidon2::hash::Digest;
use p01_transcript_v2::Sha2Backend as H;

fn digest(n: u64) -> Digest {
    Digest::from_limbs([n, n + 1, n + 2, n + 3]).expect("small limbs are canonical")
}

fn median(v: &mut [Duration]) -> Duration {
    v.sort();
    v[v.len() / 2]
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1e3
}

fn main() {
    let runs: usize = std::env::args().nth(1).and_then(|a| a.parse().ok()).unwrap_or(15);
    let deployment = [0xD5u8; 32];
    let submitter = [0x5Bu8; 32];
    let pi = PublicInputs::Spend { nullifier: digest(10), root: digest(20), pool_tag: digest(30), bind: digest(40) };
    let (mut t_prove, mut t_frag, mut t_final) = (Vec::new(), Vec::new(), Vec::new());
    let mut nonces = Vec::new();
    for run in 0..runs {
        let mut rng = HashDrbg::new([run as u8; 32]);
        let mut secret = [Felt::ZERO; 15];
        rng.fill_felts(&mut secret);
        let trace = build_trace::<CIRCUIT_SPEND>(&pi, &secret).expect("witness");
        let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &deployment, submitter: &submitter };
        let t0 = Instant::now();
        let proof = prove::<TestSpendAir, H, _>(&input, &mut rng).expect("honest proof");
        t_prove.push(t0.elapsed());
        assert_eq!(proof.len(), PROOF_BYTES);
        nonces.push(u64::from_le_bytes(proof[8_632..8_640].try_into().unwrap()));
        let d = digest_for_proof::<H>(&proof, &pi, &deployment, &submitter).unwrap();
        let mut receipts = [FragmentReceipt { fragment: 0, transcript_state: [0; 32] }; NUM_FRAGMENTS];
        for (f, r) in receipts.iter_mut().enumerate() {
            let t1 = Instant::now();
            *r = verify_fragment::<H>(&d, &proof, f).expect("fragment");
            t_frag.push(t1.elapsed());
        }
        let t2 = Instant::now();
        finalize::<TestSpendAir, H>(&proof, &pi, &deployment, &submitter, &receipts).expect("phase 2");
        t_final.push(t2.elapsed());
    }
    let (min_p, max_p) = (*t_prove.iter().min().unwrap(), *t_prove.iter().max().unwrap());
    println!("compact-v2 test AIR, native, {runs} proofs, {} bytes each", PROOF_BYTES);
    println!("target: {} {}", std::env::consts::OS, std::env::consts::ARCH);
    println!("prove      median {:8.2} ms   min {:8.2} ms   max {:8.2} ms", ms(median(&mut t_prove)), ms(min_p), ms(max_p));
    println!("fragment   median {:8.3} ms   ({} fragment runs)", ms(median(&mut t_frag)), t_frag.len());
    println!("phase 2    median {:8.3} ms   (test AIR at z, digest and replay included)", ms(median(&mut t_final)));
    nonces.sort();
    println!("grinding nonces (sorted): {nonces:?}");
}
