//! Where the VJS prover's time goes, stage by stage (lane prover, decision
//! D13): for each scenario of `vjs_timing` (or the ones named in
//! `VJS_STAGES_ONLY`, comma-separated), `VJS_STAGES_RUNS` proofs (3 by
//! default) through `prove_with_stage_clock`, then the median time of every
//! stage of `p01_compact_v2::prover::Stage` over all the proofs, and its share
//! of the median proof.
//!
//! cargo run --release -p p01-vjs --features prover,std --example prove_stages
#[path = "../tests/common/mod.rs"]
#[allow(unused_imports, dead_code)]
mod common;

use std::cell::RefCell;
use std::time::Instant;

use common::*;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::prover::{prove_with_stage_clock, ProverInput, Stage};
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::VjsAirV61;

const STAGES: [Stage; 13] = [
    Stage::Setup,
    Stage::TraceLde,
    Stage::TraceTree,
    Stage::Composition,
    Stage::CompositionSplit,
    Stage::ChunkLde,
    Stage::QuotientTree,
    Stage::Ood,
    Stage::DeepLayer0,
    Stage::Fri,
    Stage::FinalPoly,
    Stage::Grinding,
    Stage::Serialise,
];

fn median(v: &mut [f64]) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = v.len();
    if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2.0 }
}

fn main() {
    type S = ProfileV61;
    let runs: usize = std::env::var("VJS_STAGES_RUNS").ok().and_then(|v| v.parse().ok()).unwrap_or(3);
    let only: Option<Vec<String>> =
        std::env::var("VJS_STAGES_ONLY").ok().map(|v| v.split(',').map(|s| s.trim().to_string()).collect());
    let list: Vec<_> = contrasting()
        .into_iter()
        .filter(|(n, _)| only.as_ref().map_or(true, |o| o.iter().any(|x| x == n)))
        .collect();
    let mut per_stage: Vec<Vec<f64>> = vec![Vec::new(); STAGES.len()];
    let mut totals = Vec::new();
    for (name, sc) in &list {
        let b = honest(sc);
        let st = statement::<S>(&b.public);
        for run in 0..runs {
            let marks: RefCell<Vec<(Stage, Instant)>> = RefCell::new(Vec::with_capacity(STAGES.len()));
            let input = ProverInput { trace: &b.trace, public_inputs: &st, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
            let mut src = rng(&format!("stages-{name}-{run}"));
            let t0 = Instant::now();
            prove_with_stage_clock::<VjsAirV61, H, _, _>(&input, &mut src, |s| marks.borrow_mut().push((s, Instant::now())))
                .expect("honest");
            let marks = marks.into_inner();
            assert_eq!(marks.iter().map(|m| m.0).collect::<Vec<_>>(), STAGES.to_vec(), "every stage once, in order");
            let mut prev = t0;
            for (k, (_, t)) in marks.iter().enumerate() {
                per_stage[k].push(t.duration_since(prev).as_secs_f64() * 1e3);
                prev = *t;
            }
            totals.push(prev.duration_since(t0).as_secs_f64() * 1e3);
        }
    }
    let total = median(&mut totals);
    println!(
        "VJS prover stages, profile V61, native release, one thread, {} proofs ({} scenarios x {runs}); median ms per stage",
        totals.len(),
        list.len()
    );
    let mut sum = 0.0;
    for (k, s) in STAGES.iter().enumerate() {
        let m = median(&mut per_stage[k]);
        sum += m;
        println!("{:<18} {:>9.2} ms {:>6.1} %", format!("{s:?}"), m, 100.0 * m / total);
    }
    println!("{:<18} {:>9.2} ms (sum of stage medians {:.2})", "proof (median)", total, sum);
}
