//! Byte equality of the blob's prover surface (lane prover, frontier run
//! 2026-11-03, founder decision D13): the wasm fixture (the payment witness
//! and statement in the blob's codec) proved through `prove_vjs_with` with
//! the deterministic source `bytes-wasm-fixture#k` must give the bytes
//! recorded on 516b914e (`v2/vjs/tests/golden/`). The fixture is the one the
//! wasm32 timing of lane ext4 proves (`ext4-scripts/fixture-dump`).
#[path = "../../vjs/tests/common/mod.rs"]
#[allow(unused_imports, dead_code)]
mod common;
#[path = "../../vjs/tests/golden/mod.rs"]
mod golden;

use common::*;
use golden::{check, line, record, wasm_label, SEEDS};
use p01_v2_wasm::codec::{encode_public, encode_witness};
use p01_v2_wasm::prove_vjs_with;

#[test]
fn the_wasm_fixture_proves_to_the_recorded_bytes() {
    let sc = payment();
    let (wb, pb) = (encode_witness(&sc.w), encode_public(&sc.p));
    let lines: Vec<String> = (0..SEEDS)
        .map(|k| {
            let proof = prove_vjs_with(&wb, &pb, &DEPLOYMENT, &SUBMITTER, 61, &mut rng(&format!("bytes-wasm-fixture#{k}")))
                .expect("honest proof");
            line(&wasm_label(k), &proof)
        })
        .collect();
    if record(&lines) {
        return;
    }
    let errors: Vec<String> = lines.iter().filter_map(|l| check(l).err()).collect();
    assert!(errors.is_empty(), "{}", errors.join("\n"));
}
