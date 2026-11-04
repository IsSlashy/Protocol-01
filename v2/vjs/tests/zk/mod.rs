//! WP7 shared code: the programmed oracle, the simulator S_v2 and S_v2^ROM
//! (compact-v2 SPEC 12.4 and 12.5), the relation battery (V6) and the view
//! extraction (V1, V8), on the VJS AIR at profile V61 (n = 4,096, F_p^4).
#![allow(dead_code)]

pub mod oracle;
pub mod sim;

use std::collections::{BTreeMap, BTreeSet};

use crate::common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::domain::lde_x;
use p01_compact_v2::params::{ProfileV61, BLOWUP};
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::prover::{prove, Csprng, ProverInput};
use p01_compact_v2::shape::{FixedArray, Shape};
use p01_compact_v2::verify::{recombine_quotient, replay_transcript, verify_fragment, verify_phase2, Challenges};
use p01_compact_v2::{Ext, Felt};
use p01_transcript_v2::{Sha256, Sha2Backend};
use p01_vjs::native::Public;
use p01_vjs::trace::Built;
use p01_vjs::VjsAir;

pub use oracle::{Prog, Program};

pub type S = ProfileV61;
pub type A = VjsAir<ProfileV61>;
/// g·x_i = x_(i + BLOWUP): the trace generator is omega_LDE^BLOWUP.
pub const B: usize = BLOWUP;
pub const P: usize = <S as Shape>::PAIR_LEAVES;
pub const L: usize = <S as Shape>::LDE_SIZE;
pub const WC: usize = <S as Shape>::CONSTRAINED_COLUMNS;

pub fn x_of(idx: usize) -> Felt {
    lde_x::<S>(idx % L)
}

pub fn prove_h<H: Sha256>(b: &Built, rng: &mut impl Csprng) -> Vec<u8> {
    let st = statement::<S>(&b.public);
    let input = ProverInput { trace: &b.trace, public_inputs: &st, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    prove::<A, H, _>(&input, rng).expect("an honest witness proves")
}

pub fn digest_h<H: Sha256>(proof: &[u8], p: &Public) -> [u8; 32] {
    let v = ProofView::<S>::new(proof).unwrap();
    p01_compact_v2::statement::digest::<S, H>(&statement::<S>(p), &DEPLOYMENT, &SUBMITTER, v.salt()).unwrap()
}

pub fn challenges_h<H: Sha256>(proof: &[u8], p: &Public) -> Challenges<S> {
    replay_transcript::<S, H>(&digest_h::<H>(proof, p), &ProofView::new(proof).unwrap()).unwrap()
}

/// The opened LDE indices: x_j and -x_j = x_(j + |D0|/2) for each pair j.
pub fn opened(positions: &[u64]) -> BTreeSet<usize> {
    positions.iter().flat_map(|&p| [p as usize % P, p as usize % P + P]).collect()
}

pub fn cols(v: &[Felt]) -> <S as Shape>::Cols {
    <S as Shape>::Cols::filled(Ext::ZERO).map_from(v)
}

trait MapFrom {
    fn map_from(self, v: &[Felt]) -> Self;
}
impl<const N: usize> MapFrom for [Ext; N] {
    fn map_from(mut self, v: &[Felt]) -> Self {
        for (o, x) in self.iter_mut().zip(v) {
            *o = Ext::from_base(*x);
        }
        self
    }
}

pub fn seed(tag: &str) -> [u8; 32] {
    Sha2Backend::hashv(&[b"wp7", tag.as_bytes()])
}

pub fn program(tag: &str, positions: Option<Vec<u64>>, nu: u64) -> Program {
    Program { seed: seed(tag), positions, nu }
}

/// q positions with a forced coincidence: g·x_a = x_b for the pairs of
/// queries 0 and 1 (and g·(-x_a) = -x_b), the other pairs spread.
pub fn positions_with_coincidence(a: usize) -> Vec<u64> {
    let n = <S as Shape>::NUM_QUERIES;
    let mut v = vec![a as u64, ((a + B) % P) as u64];
    let mut k = 1u64;
    while v.len() < n {
        let j = (a as u64 + 7_919 * k * 64 + 3) % P as u64;
        k += 1;
        let clash = v.iter().any(|&u| {
            let (u, j) = (u as usize % P, j as usize);
            u == j || (u + B) % P == j || (j + B) % P == u
        });
        if !clash {
            v.push(if k.is_multiple_of(2) { j } else { j + P as u64 });
        }
    }
    v
}

/// One opened row: the w_c constrained felts and the 4 mask felts, and the 8
/// chunk values, at LDE index idx.
pub struct Opened {
    pub row: Vec<Felt>,
    pub quot: [Ext; 8],
}

pub fn openings(proof: &[u8], positions: &[u64]) -> BTreeMap<usize, Opened> {
    let v = ProofView::<S>::new(proof).unwrap();
    let mut m = BTreeMap::new();
    for (q, &pos) in positions.iter().enumerate() {
        let j = pos as usize % P;
        let qv = v.query(q);
        m.insert(j, Opened { row: qv.trace_lo().unwrap().to_vec(), quot: qv.quot_lo().unwrap() });
        m.insert(j + P, Opened { row: qv.trace_hi().unwrap().to_vec(), quot: qv.quot_hi().unwrap() });
    }
    m
}

/// V6, the relation battery, on any proof string under the backend H: the
/// phase-2 identity at z, the per-row identity at every coincidence
/// g·x_i = ±x_j, and every fragment (both Merkle openings, the folds, the
/// terminal check). Returns the number of coincidences checked.
pub fn battery<H: Sha256>(proof: &[u8], p: &Public) -> Result<usize, String> {
    let ch = challenges_h::<H>(proof, p);
    let v = ProofView::<S>::new(proof).unwrap();
    let frame = v.ood_frame().map_err(|e| format!("frame {e:?}"))?;
    let pi = statement::<S>(p).to_felts().unwrap();
    verify_phase2::<A>(&ch, &frame, &pi).map_err(|e| format!("phase 2 {e:?}"))?;
    let rows = openings(proof, ch.positions.as_ref());
    let mut coincidences = 0;
    for (&i, o) in rows.iter() {
        let Some(nx) = rows.get(&((i + B) % L)) else { continue };
        let x = Ext::from_base(x_of(i));
        let q = A::quotient_at_z(x, &cols(&o.row[..WC]), &cols(&nx.row[..WC]), &ch.alphas, &pi)
            .map_err(|e| format!("q at x_{i}: {e:?}"))?;
        if recombine_quotient::<S>(x, &o.quot) != q {
            return Err(format!("per-row identity fails at x_{i} (g·x_{i} = x_{})", (i + B) % L));
        }
        coincidences += 1;
    }
    let d = digest_h::<H>(proof, p);
    for f in 0..<S as Shape>::NUM_FRAGMENTS {
        verify_fragment::<S, H>(&d, proof, f).map_err(|e| format!("fragment {f}: {e:?}"))?;
    }
    Ok(coincidences)
}

/// The value fields of the wire as felts, by category: 0 constrained trace
/// felts, 1 mask felts (R), 2 chunk values at ±x_j, 3 OOD values, 4 FRI
/// siblings, 5 final polynomial, in wire order.
pub fn values(proof: &[u8]) -> Vec<(u8, Felt)> {
    let v = ProofView::<S>::new(proof).unwrap();
    let mut out = Vec::new();
    let ext = |out: &mut Vec<(u8, Felt)>, c: u8, e: Ext| out.extend(e.coeffs().map(|f| (c, f)));
    let frame = v.ood_frame().unwrap();
    for e in frame.cur.iter().chain(frame.next.iter()).chain(frame.quot.iter()) {
        ext(&mut out, 3, *e);
    }
    for e in v.final_poly().unwrap().iter() {
        ext(&mut out, 5, *e);
    }
    for q in 0..<S as Shape>::NUM_QUERIES {
        let qv = v.query(q);
        for row in [qv.trace_lo().unwrap(), qv.trace_hi().unwrap()] {
            for (c, f) in row.iter().enumerate() {
                out.push((if c < WC { 0 } else { 1 }, *f));
            }
        }
        for e in qv.quot_lo().unwrap().iter().chain(qv.quot_hi().unwrap().iter()) {
            ext(&mut out, 2, *e);
        }
        for i in 1..=4 {
            ext(&mut out, 4, qv.fri_sibling(i).unwrap());
        }
    }
    out
}
