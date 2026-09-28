//! Profile R is byte for byte the format WP4 committed (feature `test-air`).
//!
//! WP4b made the crate generic over the proof shape. These are the SHA-256 of
//! honest and deliberately faulty profile-R proofs made by the committed WP4
//! code (commit aced7834 on v2-dev, tree 5a485753), from the same witnesses
//! and the same deterministic sources as the tests of that commit. They were
//! printed by a scratch copy of that commit on 2026-09-27 (log
//! `v2-run/logs/v2c-wp4b/02-baseline-r-proof-hashes.log`). The shape-generic
//! prover must reproduce every byte: the transcript schedule, the draws, the
//! commitments, the openings and the header of profile R did not move.
#![cfg(feature = "test-air")]

#[macro_use]
mod each_shape;
mod common;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::params::*;
use p01_compact_v2::prover::{prove, prove_with_fault, Fault, ProverInput};
use p01_compact_v2::shape::FixedArray;
use p01_compact_v2::statement::PublicStatement;
use p01_compact_v2::test_air::{HashDrbg, TestSpendAir};
use p01_compact_v2::{Ext3, Felt, Shape};
use p01_transcript_v2::{Sha256, Sha2Backend as H};

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// (what, SHA-256 of the proof made by the committed WP4 code).
const WP4_PROOFS: [(&str, &str); 11] = [
    ("spend(1,0)", "c261f81eb1dec93e7ff5937e60cb654c1e326a5461453b0b5ddef0374043a073"),
    ("insert(2,0)", "a30171b5613372fa0e9ff848c77bf66de528c202a9279f76a22836c25b931ae2"),
    ("spend(3,0)", "5d05e38403544d19683084b5ab2d2aadc7dda5bda569a6eebe5d12b20b08642f"),
    ("spend(3,1)", "20e4e872bf93b93d5ea4a006e378be410d2f0ef092f8432d303a8bc6c450b44d"),
    ("spend(4,0)", "7a50eb86f400e29125b1fffcea43d4f466ed97fa8b1e4aa38b5ecd747c767a33"),
    ("insert(5,0)", "37a23ab1e59a52ac1431d76d6484316deb6fe5614782bc41951e307a5582e8b7"),
    ("spend(9,0)", "1da5788de3f836dda33e420eeabd5c16d07d338db0be336a2e0c905cb808643d"),
    ("spend(21,0)", "a0c2128714744f8ebcb08c2063ce03723e2eb3a5124250502b39e1b798eeec84"),
    ("fault-final-poly(31,0)", "c17c3008184403381f9d05de4ffc9bc9fc8e7058d32912f0625709ba5af6b396"),
    ("zeros", "cfc6e69b2cf9d12acb5ab63acc31c013090eac0eecd518cdeef2c2b7c6c90b44"),
    ("mask-rows-chosen(8)", "793c8904c061a28f23c534e3ed9647d8bcc37e1042593c7b6a6395979bf2e70f"),
];

fn make(what: &str) -> Vec<u8> {
    type R = ProfileR;
    match what {
        "spend(1,0)" => prove_main::<R>(1, 0),
        "insert(2,0)" => prove_alt::<R>(2, 0),
        "spend(3,0)" => prove_main::<R>(3, 0),
        "spend(3,1)" => prove_main::<R>(3, 1),
        "spend(4,0)" => prove_main::<R>(4, 0),
        "insert(5,0)" => prove_alt::<R>(5, 0),
        "spend(9,0)" => prove_main::<R>(9, 0),
        "spend(21,0)" => prove_main::<R>(21, 0),
        "fault-final-poly(31,0)" => {
            let (trace, pi) = (main_trace::<R>(31), R::main_pi(31));
            let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
            let fault = Fault::FinalPolyCoeff { index: 5, delta: Ext3::ONE };
            prove_with_fault::<TestSpendAir, H, _>(&input, &mut main_rng::<R>(31, 0), fault)
        }
        "zeros" => {
            let pi = PublicStatement::<R>::new(CIRCUIT_SPEND, <R as Shape>::PiLimbs::filled(0));
            let npi = <TestSpendAir as AirV2>::NUM_PUBLIC_INPUTS;
            let trace = R::build_main(&pi, &vec![Felt::ZERO; R::CONSTRAINED_COLUMNS - npi]).unwrap();
            let input = ProverInput { trace: &trace, public_inputs: &pi, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
            prove::<TestSpendAir, H, _>(&input, &mut Zeros)
        }
        "mask-rows-chosen(8)" => {
            // round_trip.rs, a_mask_row_takes_any_value, at profile R: columns 0, 15 and 30.
            let b = R::MASK_ROWS_MIN;
            let chosen = move |i: usize, v: Felt| match i / b {
                0 => Felt::ZERO,
                15 => -Felt::ONE,
                30 => Felt::from_u64_reduced((R::TRACE_LEN - b + i % b) as u64),
                _ => v,
            };
            let mut rng = Rewrite::new(HashDrbg::new([0x44; 32]), mask_row_draws::<R>(), chosen);
            prove_main_with::<R, _>(8, &mut rng)
        }
        other => panic!("no proof named {other}"),
    }
    .unwrap_or_else(|e| panic!("{what}: {e:?}"))
}

#[test]
fn profile_r_proofs_are_byte_for_byte_the_committed_wp4_proofs() {
    let got: Vec<(&str, String, usize)> = std::thread::scope(|s| {
        let handles: Vec<_> = WP4_PROOFS
            .iter()
            .map(|(what, _)| {
                s.spawn(move || {
                    let p = make(what);
                    (*what, hex(&H::hashv(&[&p])), p.len())
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().expect("prover thread")).collect()
    });
    for ((what, want), (name, sha, len)) in WP4_PROOFS.iter().zip(got.iter()) {
        assert_eq!(what, name);
        assert_eq!(*len, 98_496, "{what}");
        assert_eq!(sha, want, "{what}: the proof moved from the committed WP4 bytes");
    }
    // The column indices of the chosen-mask case are profile R's middle and last.
    assert_eq!((ProfileR::CONSTRAINED_COLUMNS / 2, ProfileR::CONSTRAINED_COLUMNS - 1), (15, 30));
}
