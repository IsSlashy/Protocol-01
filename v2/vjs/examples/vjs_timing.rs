//! The VJS prover's native time on profile V61, and what phase 2 computes.
//!
//! - For each scenario of the fixtures (a payment, a merge with a deposit note,
//!   an exit with an abandon, a claim, a refund, an envelope creation, a draw,
//!   a take-back), the contrasting witnesses of M8 (outputs of V_min, large
//!   amounts, an input of 2^40 - 1, delta = V_min - 1, two dummy inputs and two
//!   zero outputs) and the draw and take-back of two envelopes, 5 proofs from 5
//!   sources: the median, min and max of `prove`, then of one fragment's
//!   verification and of phase 2 (`finalize`).
//! - The field operations of `quotient_at_z` (phase 2's AIR identity), counted
//!   by running the same code on a counting F_p^4 type: multiplications (and
//!   among them those with an operand in the base field, and the squares),
//!   additions and inversions.
//!
//! cargo run --release -p p01-vjs --features prover,std --example vjs_timing
//! (`VJS_TIMING_RUNS=n` sets the proofs per scenario, 5 by default).
#[path = "../tests/common/mod.rs"]
#[allow(unused_imports)]
mod common;

use std::cell::Cell;
use std::ops::{Add, Mul, Neg, Sub};
use std::time::Instant;

use common::*;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::statement::digest_for_proof;
use p01_compact_v2::verify::{finalize, replay_transcript, verify_fragment, FragmentReceipt};
use p01_compact_v2::shape::{FixedArray, Shape};
use p01_compact_v2::{Ext, Felt};
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::air::{ctx_at, Invert};
use p01_vjs::constraints::composition;
use p01_vjs::fe::Fe;
use p01_vjs::layout::W_C;
use p01_vjs::VjsAirV61;

thread_local! {
    static MULS: Cell<u64> = const { Cell::new(0) };
    static ADDS: Cell<u64> = const { Cell::new(0) };
    static INVS: Cell<u64> = const { Cell::new(0) };
    static BASE_MULS: Cell<u64> = const { Cell::new(0) };
    static SQUARES: Cell<u64> = const { Cell::new(0) };
}

/// One more operation of a kind.
fn bump(counter: &'static std::thread::LocalKey<Cell<u64>>) {
    counter.with(|c| c.set(c.get() + 1));
}

/// F_p^4 that counts what it computes (a base-field constant multiply counts
/// as a multiplication too, as the SBF verifier would do it).
#[derive(Clone, Copy, Debug, PartialEq)]
struct Counted(Ext);

impl Add for Counted {
    type Output = Counted;
    fn add(self, r: Counted) -> Counted {
        bump(&ADDS);
        Counted(self.0 + r.0)
    }
}
impl Sub for Counted {
    type Output = Counted;
    fn sub(self, r: Counted) -> Counted {
        bump(&ADDS);
        Counted(self.0 - r.0)
    }
}
impl Mul for Counted {
    type Output = Counted;
    fn mul(self, r: Counted) -> Counted {
        bump(&MULS);
        if self.0.is_base() || r.0.is_base() {
            bump(&BASE_MULS);
        } else if self.0 == r.0 {
            bump(&SQUARES);
        }
        Counted(self.0 * r.0)
    }
}
impl Neg for Counted {
    type Output = Counted;
    fn neg(self) -> Counted {
        Counted(-self.0)
    }
}
impl Fe for Counted {
    fn cst(v: u64) -> Self {
        Counted(Ext::from_base(Felt::from_u64_reduced(v)))
    }
    fn felt(v: Felt) -> Self {
        Counted(Ext::from_base(v))
    }
    fn weigh(self, alpha: Ext) -> Ext {
        bump(&MULS);
        alpha * self.0
    }
}
impl Invert for Counted {
    fn invert(self) -> Option<Self> {
        bump(&INVS);
        self.0.inv().map(Counted)
    }
}

fn stats(v: &mut [f64]) -> (f64, f64, f64) {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    (v[v.len() / 2], v[0], v[v.len() - 1])
}

fn main() {
    type S = ProfileV61;
    let list = contrasting();
    for (name, sc) in &list {
        assert_eq!(sc.check(), Ok(()), "{name}: the witness is in the relation");
    }
    let runs: usize = std::env::var("VJS_TIMING_RUNS").ok().and_then(|v| v.parse().ok()).unwrap_or(5);
    println!("VJS proving time, profile V61, native release build, one thread per proof, {runs} runs each (ms)");
    println!("{:<20} {:>9} {:>9} {:>9}   {:>8} {:>8}   {:>8} {:>8}", "scenario", "median", "min", "max", "frag med", "frag max", "ph2 med", "ph2 max");
    let mut all = Vec::new();
    let mut last_proof = Vec::new();
    for (name, sc) in &list {
        let b = honest(sc);
        let st = statement::<S>(&b.public);
        let (mut tp, mut tf, mut t2) = (Vec::new(), Vec::new(), Vec::new());
        for run in 0..runs {
            let mut src = rng(&format!("timing-{name}-{run}"));
            let t0 = Instant::now();
            let proof = prove_trace::<S>(&b.trace, &b.public, &mut src).expect("honest");
            tp.push(t0.elapsed().as_secs_f64() * 1e3);
            let digest = digest_for_proof::<S, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER).unwrap();
            let t0 = Instant::now();
            let r0 = verify_fragment::<S, H>(&digest, &proof, 0).unwrap();
            tf.push(t0.elapsed().as_secs_f64() * 1e3);
            let mut rs = <S as Shape>::Receipts::filled(FragmentReceipt::EMPTY);
            rs.as_mut()[0] = r0;
            for f in 1..S::NUM_FRAGMENTS {
                rs.as_mut()[f] = verify_fragment::<S, H>(&digest, &proof, f).unwrap();
            }
            let t0 = Instant::now();
            finalize::<VjsAirV61, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER, &rs).expect("phase 2");
            t2.push(t0.elapsed().as_secs_f64() * 1e3);
            last_proof = proof;
        }
        all.extend_from_slice(&tp);
        let (m, lo, hi) = stats(&mut tp);
        let (fm, _, fh) = stats(&mut tf);
        let (pm, _, ph) = stats(&mut t2);
        println!("{name:<20} {m:>9.2} {lo:>9.2} {hi:>9.2}   {fm:>8.3} {fh:>8.3}   {pm:>8.3} {ph:>8.3}");
    }
    let (m, lo, hi) = stats(&mut all);
    println!("{:<20} {m:>9.2} {lo:>9.2} {hi:>9.2}   ({} proofs)", "all", all.len());

    // Phase 2's AIR identity: the operations of quotient_at_z on the last proof's frame.
    let st = statement::<S>(&list.last().unwrap().1.p);
    let view = ProofView::<S>::new(&last_proof).unwrap();
    let digest = digest_for_proof::<S, H>(&last_proof, &st, &DEPLOYMENT, &SUBMITTER).unwrap();
    let ch = replay_transcript::<S, H>(&digest, &view).unwrap();
    let frame = view.ood_frame().unwrap();
    let pf = st.to_felts().unwrap();
    let z = Counted(ch.z);
    let (m0, a0, i0) = (MULS.with(|c| c.get()), ADDS.with(|c| c.get()), INVS.with(|c| c.get()));
    let ctx = ctx_at(z, S::OMEGA_TRACE).unwrap();
    let (m1, a1, i1) = (MULS.with(|c| c.get()), ADDS.with(|c| c.get()), INVS.with(|c| c.get()));
    let cur: [Counted; W_C] = core::array::from_fn(|k| Counted(frame.cur.as_ref()[k]));
    let nxt: [Counted; W_C] = core::array::from_fn(|k| Counted(frame.next.as_ref()[k]));
    let p: [Counted; 40] = core::array::from_fn(|k| Counted(Ext::from_base(pf.as_ref()[k])));
    let q = composition(&ctx, &cur, &nxt, &p, ch.alphas.as_ref());
    let (m2, a2, i2) = (MULS.with(|c| c.get()), ADDS.with(|c| c.get()), INVS.with(|c| c.get()));
    let direct = <VjsAirV61 as p01_compact_v2::air::AirV2>::quotient_at_z(ch.z, &frame.cur, &frame.next, &ch.alphas, &pf).unwrap();
    assert_eq!(q, direct, "the counted run computes quotient_at_z");
    println!("quotient_at_z, F_p^4 operations: context {} mul, {} add, {} inv; constraints {} mul, {} add, {} inv; total {} mul, {} add, {} inv",
        m1 - m0, a1 - a0, i1 - i0, m2 - m1, a2 - a1, i2 - i1, m2 - m0, a2 - a0, i2 - i0);
    println!("of the {} mul: {} with an operand in the base field, {} squares, {} other",
        m2 - m0, BASE_MULS.with(|c| c.get()), SQUARES.with(|c| c.get()),
        (m2 - m0) - BASE_MULS.with(|c| c.get()) - SQUARES.with(|c| c.get()));
    let reps = 200;
    let t0 = Instant::now();
    for _ in 0..reps {
        let _ = <VjsAirV61 as p01_compact_v2::air::AirV2>::quotient_at_z(ch.z, &frame.cur, &frame.next, &ch.alphas, &pf).unwrap();
    }
    println!("quotient_at_z native: {:.3} ms per call (mean of {reps})", t0.elapsed().as_secs_f64() * 1e3 / reps as f64);
}
