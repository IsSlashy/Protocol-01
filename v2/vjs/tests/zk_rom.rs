//! WP7: the inputs of the random-oracle residual of compact-v2 SPEC 12.5
//! (Theorem H-ROM), measured on real VJS proofs at V48: N_u, the unopened
//! salted leaves per proof; N_P, the challenge-stream blocks of one replay
//! (the points S_v2^ROM programs); nu, the proof-of-work nonce, over 32
//! proofs of the 8 scenarios (okinds 0, 1 and 2). Every proof verifies. The
//! bound eps_ROM <= q_H N_u 2^-256 + q_H (N_P + nu + 2) 2^-256 + q_H^2 2^-256
//! is then evaluated from the measured counts at q_H = 2^64 and 2^80: a
//! distance between the laws of real and simulated proof strings, not a
//! soundness level.
#![cfg(feature = "prover")]
mod common;
mod zk;

use std::collections::BTreeSet;

use common::*;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::verify::replay_transcript;
use p01_transcript_v2::Sha2Backend;
use zk::*;

const PROOFS: usize = 32;

fn log2_sum(t: &[f64]) -> f64 {
    let m = t.iter().cloned().fold(f64::MIN, f64::max);
    m + t.iter().map(|x| (x - m).exp2()).sum::<f64>().log2()
}

#[test]
fn rom_residual_inputs_measured_on_real_vjs_proofs() {
    let scs = scenarios();
    let rows: Vec<(u64, usize, u64)> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..4)
            .map(|t| {
                let scs = &scs;
                s.spawn(move || {
                    (t..PROOFS)
                        .step_by(4)
                        .map(|i| {
                            let (name, sc) = &scs[i % scs.len()];
                            let pr = prove_h::<Sha2Backend>(&honest(sc), &mut rng(&format!("rom-{name}-{i}")));
                            verify::<S>(&pr, &sc.p).expect("verifies");
                            let v = ProofView::<S>::new(&pr).unwrap();
                            oracle::take_squeezes();
                            let ch = replay_transcript::<S, Prog>(&digest_h::<Prog>(&pr, &sc.p), &v).unwrap();
                            let np = oracle::take_squeezes();
                            let pairs: BTreeSet<usize> = ch.positions.iter().map(|&p| p as usize % P).collect();
                            (v.pow_nonce(), 2 * (P - pairs.len()), np)
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        hs.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    assert_eq!(rows.len(), PROOFS);
    let nus: Vec<u64> = rows.iter().map(|r| r.0).collect();
    let nu_mean = nus.iter().sum::<u64>() as f64 / PROOFS as f64;
    let nu_max = *nus.iter().max().unwrap();
    let mut sorted = nus.clone();
    sorted.sort_unstable();
    let nu_median = sorted[PROOFS / 2];
    let n_u_max = rows.iter().map(|r| r.1).max().unwrap();
    let np_set: BTreeSet<u64> = rows.iter().map(|r| r.2).collect();
    let np = *np_set.iter().max().unwrap();
    println!("ROM inputs over {PROOFS} proofs: nu mean {nu_mean:.0} median {nu_median} max {nu_max}; N_u max {n_u_max} (bound 2^17 = 131072); N_P values {np_set:?}");
    assert!(n_u_max <= 1 << 17);
    for qh in [64f64, 80f64] {
        let t1 = qh + (n_u_max as f64).log2() - 256.0;
        let t2 = qh + ((np + nu_max + 2) as f64).log2() - 256.0;
        let t3 = 2.0 * qh - 256.0;
        let total = log2_sum(&[t1, t2, t3]);
        println!("ROM q_H = 2^{qh}: terms 2^{t1:.2}, 2^{t2:.2}, 2^{t3:.2}; eps_ROM <= 2^{total:.4} [D from M]");
        assert!(total <= t3 + 0.001, "the q_H^2 term dominates");
    }
}
