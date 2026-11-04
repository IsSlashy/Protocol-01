//! WP7 V1 and V9 (compact-v2 SPEC 12.7) on real VJS proofs at V61.
//! V1: every byte of the wire lies in exactly one named field, and the value
//! fields carry exactly the 13,842 base dimensions of the IOP view; a next-row
//! block or an R value at z put back on the wire breaks the count (controls).
//! V9: two proofs of one witness share no trace or quotient leaf salt, and no
//! salt repeats across leaves; the same randomness twice gives the same proof
//! (control). The word-level part of V9 is `tests/receiver_view.rs`.
#![cfg(feature = "prover")]
mod common;
mod zk;

use std::collections::BTreeSet;

use common::*;
use p01_compact_v2::layout::*;
use p01_compact_v2::params::{COMMITMENT_BYTES, FRI_COMMITTED_LAYERS};
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::shape::Shape;
use p01_compact_v2::Felt;
use p01_transcript_v2::Sha2Backend;
use p01_vjs::native::Public;
use zk::*;

/// (name, offset, length, value base dimensions)
type Field = (&'static str, usize, usize, usize);

fn fields(next_row_block: bool, r_at_z: bool) -> Vec<Field> {
    let ood = <S as Shape>::OOD_BYTES + if r_at_z { EXT_BYTES } else { 0 };
    let mut f: Vec<Field> = vec![
        ("magic", H_MAGIC, 4, 0),
        ("version", H_VERSION, 2, 0),
        ("shape", H_SHAPE, 2, 0),
        ("statement salt", H_SALT, 32, 0),
        ("trace cap", H_TRACE_CAP, COMMITMENT_BYTES, 0),
        ("quotient cap", H_QUOTIENT_CAP, COMMITMENT_BYTES, 0),
        ("ood", H_OOD, ood, ood / FELT_BYTES),
    ];
    let shift = ood - <S as Shape>::OOD_BYTES;
    for i in 1..=FRI_COMMITTED_LAYERS {
        f.push(("fri cap", h_fri_cap::<S>(i) + shift, COMMITMENT_BYTES, 0));
    }
    let fp = <S as Shape>::FINAL_POLY_BYTES;
    f.push(("final poly", <S as Shape>::H_FINAL_POLY + shift, fp, fp / FELT_BYTES));
    f.push(("pow nonce", <S as Shape>::H_POW_NONCE + shift, 8, 0));
    let extra = if next_row_block { 2 * WC * FELT_BYTES } else { 0 };
    let qb = <S as Shape>::QUERY_BYTES + extra;
    let (rb, qr) = (<S as Shape>::ROW_BYTES, QROW_BYTES);
    for q in 0..<S as Shape>::NUM_QUERIES {
        let b = <S as Shape>::HEADER_BYTES + shift + q * qb;
        f.push(("trace lo", b + Q_TRACE_LO, rb, rb / FELT_BYTES));
        f.push(("trace hi", b + <S as Shape>::Q_TRACE_HI, rb, rb / FELT_BYTES));
        f.push(("trace salt", b + <S as Shape>::Q_TRACE_SALT, SALT_BYTES, 0));
        f.push(("trace path", b + <S as Shape>::Q_TRACE_PATH, <S as Shape>::PATH0_BYTES, 0));
        f.push(("quot lo", b + <S as Shape>::Q_QUOT_LO, qr, qr / FELT_BYTES));
        f.push(("quot hi", b + <S as Shape>::Q_QUOT_HI, qr, qr / FELT_BYTES));
        f.push(("quot salt", b + <S as Shape>::Q_QUOT_SALT, SALT_BYTES, 0));
        f.push(("quot path", b + <S as Shape>::Q_QUOT_PATH, <S as Shape>::PATH0_BYTES, 0));
        for i in 1..=FRI_COMMITTED_LAYERS {
            f.push(("fri sibling", b + q_fri_sibling::<S>(i), EXT_BYTES, EXT_BYTES / FELT_BYTES));
            f.push(("fri path", b + q_fri_path::<S>(i), fri_path_len::<S>(i) * 32, 0));
        }
        if next_row_block {
            f.push(("next rows", b + <S as Shape>::QUERY_BYTES, extra, extra / FELT_BYTES));
        }
    }
    f.sort_by_key(|x| x.1);
    f
}

/// (tiles [0, len) exactly once, total length, value dims)
fn tiling(f: &[Field]) -> (bool, usize, usize) {
    let mut end = 0;
    let mut ok = true;
    for x in f {
        ok &= x.1 == end;
        end = x.1 + x.2;
    }
    (ok, end, f.iter().map(|x| x.3).sum())
}

#[test]
fn v1_every_byte_of_a_vjs_proof_is_in_one_named_field_and_the_view_is_13842_dims() {
    let sc = claim();
    let proof = prove_h::<Sha2Backend>(&honest(&sc), &mut rng("v1"));
    let f = fields(false, false);
    let (ok, len, dims) = tiling(&f);
    assert!(ok && len == proof.len() && len == <S as Shape>::PROOF_BYTES, "exact tiling");
    assert_eq!(dims, <S as Shape>::VIEW_DIMS);
    assert_eq!(dims, 13_842);
    assert_eq!(values(&proof).len(), dims, "the V8 extraction reads the same coordinates");
    for x in f.iter().filter(|x| x.3 > 0) {
        for w in proof[x.1..x.1 + x.2].chunks(FELT_BYTES) {
            assert!(Felt::from_le_bytes(w.try_into().unwrap()).is_ok(), "{}: canonical felts", x.0);
        }
    }
    let (_, len_n, dims_n) = tiling(&fields(true, false));
    let (_, len_r, dims_r) = tiling(&fields(false, true));
    println!("V1: {} fields tile {len} bytes, view {dims} base dims; controls: next-row block {dims_n} dims / {len_n} bytes, R at z {dims_r} dims / {len_r} bytes", f.len());
    assert!(dims_n != dims && len_n != len, "control: a next-row block moves the count");
    assert!(dims_r != dims && len_r != len, "control: R opened at z moves the count");
}

fn salts<H: p01_transcript_v2::Sha256>(proof: &[u8], p: &Public) -> Vec<Vec<u8>> {
    let pos = challenges_h::<H>(proof, p).positions;
    let v = ProofView::<S>::new(proof).unwrap();
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for (q, &x) in pos.iter().enumerate() {
        if seen.insert(x as usize % P) {
            out.push(v.query(q).trace_salt().to_vec());
            out.push(v.query(q).quot_salt().to_vec());
        }
    }
    out
}

#[test]
fn v9_no_salt_repeats_across_leaves_or_proofs_of_one_witness() {
    let sc = envelope_draw();
    let b = honest(&sc);
    let (p1, p2) = (prove_h::<Sha2Backend>(&b, &mut rng("v9-a")), prove_h::<Sha2Backend>(&b, &mut rng("v9-b")));
    let (s1, s2) = (salts::<Sha2Backend>(&p1, &sc.p), salts::<Sha2Backend>(&p2, &sc.p));
    let all: BTreeSet<Vec<u8>> = s1.iter().chain(s2.iter()).cloned().collect();
    assert_eq!(all.len(), s1.len() + s2.len(), "every opened leaf salt is distinct across leaves and proofs");
    assert!(all.iter().all(|s| s.iter().any(|&b| b != 0)), "no zero salt");
    let header_salts: BTreeSet<&[u8]> = [&p1[H_SALT..H_SALT + 32], &p2[H_SALT..H_SALT + 32]].into_iter().collect();
    assert_eq!(header_salts.len(), 2, "statement salts differ");
    // Control: the same randomness twice gives the same proof, salts included.
    assert_eq!(p1, prove_h::<Sha2Backend>(&b, &mut rng("v9-a")));
    println!("V9: {} opened leaf salts over two proofs of one witness, all distinct and non-zero; control: same randomness, same proof", all.len());
}

#[test]
fn v9_the_same_leaf_opened_in_two_proofs_of_one_witness_has_two_salts() {
    // One challenge tuple (programmed oracle): both proofs open the same
    // leaves, so a salt seed reused across proofs, or a salt computed from
    // public data alone, shows as an equal salt at an equal leaf.
    let sc = payment();
    let b = honest(&sc);
    oracle::set(Some(program("v9-fixed", None, 4)));
    let (p1, p2) = (prove_h::<Prog>(&b, &mut rng("v9-fixed-a")), prove_h::<Prog>(&b, &mut rng("v9-fixed-b")));
    let (s1, s2) = (salts::<Prog>(&p1, &sc.p), salts::<Prog>(&p2, &sc.p));
    assert_eq!(s1.len(), s2.len());
    let equal = s1.iter().zip(s2.iter()).filter(|(a, b)| a == b).count();
    let control = salts::<Prog>(&prove_h::<Prog>(&b, &mut rng("v9-fixed-a")), &sc.p);
    println!("V9 fixed challenges: {} leaf salts per proof, {equal} equal at an equal leaf; control: same randomness, {} equal", s1.len(), control.iter().zip(s1.iter()).filter(|(a, b)| a == b).count());
    assert_eq!(equal, 0, "no salt repeats at an equal leaf across proofs");
    assert_eq!(control, s1, "control: same randomness, same salts");
}
