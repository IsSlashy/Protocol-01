//! The phase-2 parts (`air::quotient_part_at_z`) sum to the AIR's q(z) on the
//! OOD frame of real VJS proofs (the split the verifier-v2 program runs across
//! transactions), and each part is needed: dropping any one changes the sum.

#![cfg(feature = "prover")]

mod common;

use common::*;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::params::ProfileV61;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::shape::Shape;
use p01_compact_v2::statement::digest_for_proof;
use p01_compact_v2::verify::replay_transcript;
use p01_compact_v2::Ext;
use p01_transcript_v2::Sha2Backend as H;
use p01_vjs::air::{quotient_part_at_z, PHASE2_PARTS};
use p01_vjs::layout::W_C;
use p01_vjs::VjsAirV61;

#[test]
fn the_phase_2_parts_sum_to_q_at_z() {
    for (name, sc) in [("payment", payment()), ("draw of two", two_envelopes(1))] {
        let b = honest(&sc);
        let proof = prove_built::<ProfileV61>(&b, name).expect("proof");
        let st = statement::<ProfileV61>(&b.public);
        let d = digest_for_proof::<ProfileV61, H>(&proof, &st, &DEPLOYMENT, &SUBMITTER).unwrap();
        let p = ProofView::<ProfileV61>::new(&proof).unwrap();
        let ch = replay_transcript::<ProfileV61, H>(&d, &p).unwrap();
        let f = p.ood_frame().unwrap();
        let pi = st.to_felts().unwrap();
        let cur = <&[Ext; W_C]>::try_from(&f.cur.as_ref()[..W_C]).unwrap();
        let nxt = <&[Ext; W_C]>::try_from(&f.next.as_ref()[..W_C]).unwrap();
        let g = ProfileV61::OMEGA_TRACE;
        let parts: Vec<Ext> = (0..PHASE2_PARTS)
            .map(|k| quotient_part_at_z(k, ch.z, g, cur, nxt, ch.alphas.as_ref(), pi.as_ref()).unwrap())
            .collect();
        let whole = VjsAirV61::quotient_at_z(ch.z, &f.cur, &f.next, &ch.alphas, &pi).unwrap();
        let sum = parts.iter().fold(Ext::ZERO, |a, x| a + *x);
        assert_eq!(sum, whole, "{name}");
        for k in 0..PHASE2_PARTS {
            assert!(!parts[k].is_zero(), "{name}: part {k} is zero");
            assert_ne!(sum - parts[k], whole, "{name}: part {k} matters");
        }
        assert!(quotient_part_at_z(PHASE2_PARTS, ch.z, g, cur, nxt, ch.alphas.as_ref(), pi.as_ref()).is_err());
    }
}
