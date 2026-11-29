//! SPEC-DELTA-V2-VALUE 12.1, family "Hiding conditions", on the VJS AIR:
//!
//! - a constraint that reads a mask row (A4b) cannot be met: the prover's
//!   mask rows are random, so an AIR with one more constraint on the
//!   transition from the last witness row into mask row W is refused
//!   by `prove`; the same constraint one row earlier proves and verifies.
//!   The row check (founder decision D21) cannot see a mask row, so what
//!   refuses it is the prover's tail check on D_q: one pole cannot alias
//!   there, which shows that check still runs;
//! - a composition polynomial at the degree bound (A4c) is refused: the VJS
//!   composition plus alpha_0 x^31,907 is refused, plus alpha_0 x^31,906
//!   proves and verifies (the verifier adding the same term at z).
#![cfg(feature = "prover")]
mod common;

use core::marker::PhantomData;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::prover::{prove, AirProver, ProverInput, Trace, TraceLde};
use p01_compact_v2::shape::Shape;
use p01_compact_v2::verify::verify_proof;
use p01_compact_v2::Error;
use p01_compact_v2::{Ext, Felt};
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::layout::{BAL, WITNESS_ROWS};
use p01_vjs::VjsAirV61;

/// The VJS AIR plus BAL(g x) = BAL(x) enforced at row `ROW` alone.
struct ExtraRow<const ROW: usize>;

fn g() -> Felt {
    ProfileV61::OMEGA_TRACE
}

impl<const ROW: usize> AirV2 for ExtraRow<ROW> {
    type Shape = ProfileV61;
    const CIRCUIT_ID: u16 = <VjsAirV61 as AirV2>::CIRCUIT_ID;
    const NUM_PUBLIC_INPUTS: usize = 40;
    const NUM_CONSTRAINTS: usize = <VjsAirV61 as AirV2>::NUM_CONSTRAINTS + 1;
    fn quotient_at_z(
        z: Ext,
        cur: &<ProfileV61 as Shape>::Cols,
        next: &<ProfileV61 as Shape>::Cols,
        alphas: &<ProfileV61 as Shape>::Alphas,
        pi: &<ProfileV61 as Shape>::PiFelts,
    ) -> Result<Ext, Error> {
        let q = VjsAirV61::quotient_at_z(z, cur, next, alphas, pi)?;
        let extra = (next[BAL] - cur[BAL]) * (z - Ext::from_base(g().exp(ROW as u64))).inv().unwrap();
        Ok(q + alphas[255] * extra)
    }
}

impl<const ROW: usize> AirProver for ExtraRow<ROW> {
    const WITNESS_ROWS: usize = WITNESS_ROWS;
    fn rows_hold(trace: &Trace, pi: &<ProfileV61 as Shape>::PiFelts) -> bool {
        VjsAirV61::rows_hold(trace, pi)
    }
    fn composition_on_lde(lde: &TraceLde<'_, ProfileV61>, alphas: &<ProfileV61 as Shape>::Alphas, pi: &<ProfileV61 as Shape>::PiFelts) -> Vec<Ext> {
        let mut q = VjsAirV61::composition_on_lde(lde, alphas, pi);
        let r = g().exp(ROW as u64);
        for (p, v) in q.iter_mut().enumerate() {
            let c = lde.next(BAL, p) - lde.cur(BAL, p);
            *v += alphas[255].mul_base(c * (lde.x(p) - r).inv().unwrap());
        }
        q
    }
}

/// The VJS composition plus alpha_0 x^D, in both halves.
struct Degree<const D: u64>(PhantomData<()>);

impl<const D: u64> AirV2 for Degree<D> {
    type Shape = ProfileV61;
    const CIRCUIT_ID: u16 = <VjsAirV61 as AirV2>::CIRCUIT_ID;
    const NUM_PUBLIC_INPUTS: usize = 40;
    const NUM_CONSTRAINTS: usize = <VjsAirV61 as AirV2>::NUM_CONSTRAINTS;
    fn quotient_at_z(
        z: Ext,
        cur: &<ProfileV61 as Shape>::Cols,
        next: &<ProfileV61 as Shape>::Cols,
        alphas: &<ProfileV61 as Shape>::Alphas,
        pi: &<ProfileV61 as Shape>::PiFelts,
    ) -> Result<Ext, Error> {
        Ok(VjsAirV61::quotient_at_z(z, cur, next, alphas, pi)? + alphas[0] * z.exp_u64(D))
    }
}

impl<const D: u64> AirProver for Degree<D> {
    const WITNESS_ROWS: usize = WITNESS_ROWS;
    fn rows_hold(trace: &Trace, pi: &<ProfileV61 as Shape>::PiFelts) -> bool {
        VjsAirV61::rows_hold(trace, pi)
    }
    fn composition_on_lde(lde: &TraceLde<'_, ProfileV61>, alphas: &<ProfileV61 as Shape>::Alphas, pi: &<ProfileV61 as Shape>::PiFelts) -> Vec<Ext> {
        let mut q = VjsAirV61::composition_on_lde(lde, alphas, pi);
        for (p, v) in q.iter_mut().enumerate() {
            *v += alphas[0].mul_base(lde.x(p).exp(D));
        }
        q
    }
}

fn prove_with<A: AirProver<Shape = ProfileV61>>(sc: &Scenario, tag: &str) -> Result<Vec<u8>, Error> {
    let b = honest(sc);
    let st = statement::<ProfileV61>(&b.public);
    let input = ProverInput { trace: &b.trace, public_inputs: &st, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    prove::<A, H, _>(&input, &mut rng(tag))
}

#[test]
fn a_constraint_that_reads_a_mask_row_is_refused() {
    let sc = payment();
    // Row W - 1 -> W: BAL of mask row W is random. The witness passes the row
    // check (its rows hold every constraint; the extra one reads a mask row),
    // so the refusal is the tail check's.
    let b = honest(&sc);
    let pf = statement::<ProfileV61>(&b.public).to_felts().unwrap();
    assert!(<ExtraRow<{ WITNESS_ROWS - 1 }> as AirProver>::rows_hold(&b.trace, &pf));
    assert_eq!(prove_with::<ExtraRow<{ WITNESS_ROWS - 1 }>>(&sc, "mask").err(), Some(Error::Air));
    // Control: the same constraint on the last witness transition proves and verifies.
    let proof = prove_with::<ExtraRow<{ WITNESS_ROWS - 2 }>>(&sc, "no-mask").expect("control");
    let st = statement::<ProfileV61>(&sc.p);
    verify_proof::<ExtraRow<{ WITNESS_ROWS - 2 }>, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER).expect("control verifies");
}

#[test]
fn a_composition_at_the_degree_bound_is_refused() {
    assert_eq!(ProfileV61::COMPOSITION_DEGREE_BOUND, 31_907);
    let sc = payment();
    assert_eq!(prove_with::<Degree<31_907>>(&sc, "deg").err(), Some(Error::Air));
    let proof = prove_with::<Degree<31_906>>(&sc, "deg-1").expect("degree 31,906 proves");
    let st = statement::<ProfileV61>(&sc.p);
    verify_proof::<Degree<31_906>, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER).expect("and verifies");
    // The plain VJS AIR refuses that proof at phase 2 (its q(z) has no x^31,906 term).
    assert_eq!(verify_proof::<VjsAirV61, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER).err(), Some(Error::Phase2Mismatch));
}
