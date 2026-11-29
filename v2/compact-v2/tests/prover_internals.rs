//! The prover's FRI layer 0 (`prover::deep_layer0`, computed from the
//! coefficients of the trace columns and of the chunks) against the verifier's
//! own formula, `deep::deep_at`, at every point of D0 (lane prover, decision
//! D13). Random columns, chunks, OOD frame, DEEP draw and z: the identity
//! holds for any of them, not only for an honest proof's.

#![cfg(feature = "prover")]

use p01_compact_v2::deep::{deep_at, DeepCoeffs, DeepPrecomp, OodFrame};
use p01_compact_v2::domain::SHIFT;
use p01_compact_v2::ntt::LdePlan;
use p01_compact_v2::params::{ProfileV61, QUOTIENT_SEGMENTS};
use p01_compact_v2::prover::deep_layer0;
use p01_compact_v2::shape::{FixedArray, Shape};
use p01_compact_v2::{Error, Ext, Felt};

struct Xs(u64);

impl Xs {
    fn felt(&mut self) -> Felt {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        Felt::from_u64_reduced(self.0)
    }
    fn ext(&mut self) -> Ext {
        Ext::new(self.felt(), self.felt(), self.felt(), self.felt())
    }
}

fn layer0_matches_deep_at<S: Shape>(seed: u64) {
    let mut r = Xs(seed | 1);
    let n = S::TRACE_LEN;
    let trace_coeffs: Vec<Vec<Felt>> = (0..S::TRACE_TREE_WIDTH).map(|_| (0..n).map(|_| r.felt()).collect()).collect();
    let chunks: Vec<Vec<Ext>> = (0..QUOTIENT_SEGMENTS).map(|_| (0..n).map(|_| r.ext()).collect()).collect();
    let mut frame = OodFrame::<S>::zero();
    for v in frame.cur.as_mut().iter_mut().chain(frame.next.as_mut().iter_mut()).chain(frame.quot.iter_mut()) {
        *v = r.ext();
    }
    let mut draw = S::DeepDraw::filled(Ext::ZERO);
    for v in draw.as_mut().iter_mut() {
        *v = r.ext();
    }
    let co = DeepCoeffs::<S>::from_draw(&draw);
    let z = r.ext();
    let pre = DeepPrecomp::new(z, S::OMEGA_TRACE, &frame, &co).expect("z outside F_p");

    let plan = LdePlan::new(S::TRACE_LEN_LOG2, S::LDE_LOG2, SHIFT);
    let lde: Vec<Vec<Felt>> = trace_coeffs.iter().map(|c| plan.evaluate(c)).collect();
    let chunk_lde: Vec<Vec<Ext>> = chunks.iter().map(|c| plan.evaluate_ext(c)).collect();
    let mut xs = Vec::with_capacity(S::LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..S::LDE_SIZE {
        xs.push(x);
        x *= S::OMEGA_LDE;
    }

    let got = deep_layer0::<S>(&pre, &co, &plan, &xs, &trace_coeffs, &chunks, &lde).expect("layer 0");
    assert_eq!(got.len(), S::LDE_SIZE);
    let mut row = S::Row::filled(Felt::ZERO);
    for p in 0..S::LDE_SIZE {
        for (c, v) in row.as_mut().iter_mut().enumerate() {
            *v = lde[c][p];
        }
        let quot: [Ext; QUOTIENT_SEGMENTS] = core::array::from_fn(|j| chunk_lde[j][p]);
        let want = deep_at::<S>(&pre, &co, xs[p], &row, &quot).expect("x off {z, z·g}");
        assert_eq!(got[p], want, "point {p}");
    }

    // The wrong widths are refused, not read out of bounds.
    let short = &lde[..S::TRACE_TREE_WIDTH - 1];
    assert_eq!(deep_layer0::<S>(&pre, &co, &plan, &xs, &trace_coeffs, &chunks, short), Err(Error::ProverInvariant));
    assert_eq!(
        deep_layer0::<S>(&pre, &co, &plan, &xs, &trace_coeffs, &chunks[..QUOTIENT_SEGMENTS - 1], &lde),
        Err(Error::ProverInvariant)
    );
}

#[test]
fn deep_layer0_is_deep_at_on_every_point_of_d0() {
    layer0_matches_deep_at::<ProfileV61>(0x5eed_d13a);
    layer0_matches_deep_at::<ProfileV61>(0x0dd5_eed5);
}
