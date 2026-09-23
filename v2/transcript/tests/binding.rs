//! "Changing ANY absorbed input changes every later challenge", and the
//! statement digest binds every field, the submitter included (audit F05 /
//! F55 / F70: a proof copied to another submitter must not verify).

mod common;
use common::*;
use p01_ext3::{Ext3, MODULUS};
use p01_transcript_v2::{statement_digest, Error, Sha2Backend, Statement};

/// Index (in `challenges()` order) of the first challenge drawn after each input.
fn first_affected(input: &str, p: &p01_transcript_v2::Params) -> usize {
    let c = p.num_composition_coeffs;
    let d = p.num_deep_coeffs;
    match input {
        "digest" | "trace" => 0,
        "quotient" => c,         // z
        "ood" => c + 1,          // deep[0]
        s if s.starts_with("fri") => c + 1 + d + s[3..].parse::<usize>().unwrap(),
        "final" => c + 1 + d + p.num_fri_layers as usize, // queries
        _ => unreachable!(),
    }
}

fn assert_split(name: &str, base: &Outputs, other: &Outputs, first: usize) {
    let a = challenges(base);
    let b = challenges(other);
    assert_eq!(a.len(), b.len());
    for (i, ((la, ca), (_, cb))) in a.iter().zip(b.iter()).enumerate() {
        if i < first {
            assert_eq!(ca, cb, "{name}: {la} was drawn BEFORE the change and must not move");
        } else {
            assert_ne!(ca, cb, "{name}: {la} was drawn AFTER the change and must move");
        }
    }
    assert_ne!(base.final_state, other.final_state, "{name}: final state");
}

#[test]
fn every_absorbed_input_moves_every_later_challenge() {
    let p = params();
    let base_in = fixed_inputs([0x11; 32]);
    let base = run(&base_in, None).unwrap();

    // Several byte positions per byte-string input: first, middle, last.
    let flips = |len: usize| vec![0usize, len / 2, len - 1];

    for pos in flips(32) {
        let mut x = base_in.clone();
        x.digest[pos] ^= 0x01;
        assert_split(&format!("digest[{pos}]"), &base, &run(&x, None).unwrap(), first_affected("digest", &p));
    }
    for pos in flips(p.commitment_bytes) {
        let mut x = base_in.clone();
        x.trace[pos] ^= 0x80;
        assert_split(&format!("trace[{pos}]"), &base, &run(&x, None).unwrap(), first_affected("trace", &p));
        let mut x = base_in.clone();
        x.quotient[pos] ^= 0x80;
        assert_split(&format!("quotient[{pos}]"), &base, &run(&x, None).unwrap(), first_affected("quotient", &p));
        for layer in 0..p.num_fri_layers as usize {
            let mut x = base_in.clone();
            x.fri[layer][pos] ^= 0x80;
            let name = format!("fri{layer}");
            assert_split(&format!("{name}[{pos}]"), &base, &run(&x, None).unwrap(), first_affected(&name, &p));
        }
    }
    for k in 0..p.num_ood_evals {
        for limb in 0..3 {
            let mut x = base_in.clone();
            let mut c = x.ood[k].to_u64s();
            c[limb] = (c[limb] + 1) % MODULUS;
            x.ood[k] = Ext3::from_canonical_u64s(c).unwrap();
            assert_split(&format!("ood[{k}].{limb}"), &base, &run(&x, None).unwrap(), first_affected("ood", &p));
        }
    }
    for k in 0..p.fri_final_poly_len {
        let mut x = base_in.clone();
        x.final_poly[k] += Ext3::ONE;
        assert_split(&format!("final[{k}]"), &base, &run(&x, None).unwrap(), first_affected("final", &p));
    }
}

#[test]
fn a_different_valid_nonce_moves_the_query_positions() {
    // Find the next valid nonce after the smallest one; the verifier accepts
    // both, and the query positions must differ (the nonce is absorbed).
    let inp = fixed_inputs([0x22; 32]);
    let base = run(&inp, None).unwrap();
    let mut n = base.nonce + 1;
    let other = loop {
        if let Ok(o) = run(&inp, Some(n)) {
            break o;
        }
        n += 1;
    };
    assert_eq!(base.comp, other.comp);
    assert_eq!(base.z, other.z);
    assert_eq!(base.deep, other.deep);
    assert_eq!(base.folds, other.folds);
    assert_ne!(base.queries, other.queries);
}

// ------------------------------------------------------------------ statement digest

struct S {
    version: u16,
    air_id: u16,
    circuit_id: u16,
    deployment: [u8; 32],
    submitter: [u8; 32],
    salt: [u8; 32],
    pis: Vec<u8>,
}

fn base_stmt() -> S {
    S {
        version: 2,
        air_id: 7,
        circuit_id: 1,
        deployment: [3; 32],
        submitter: [0xA1; 32],
        salt: [0x5A; 32],
        pis: [1u64, 2, 3, MODULUS - 1].iter().flat_map(|v| v.to_le_bytes()).collect(),
    }
}

fn dig(s: &S) -> Result<[u8; 32], Error> {
    statement_digest::<Sha2Backend>(&Statement {
        version: s.version,
        air_id: s.air_id,
        circuit_id: s.circuit_id,
        deployment: &s.deployment,
        submitter: &s.submitter,
        salt: &s.salt,
        public_inputs: &s.pis,
    })
}

#[test]
fn statement_digest_changes_with_the_submitter() {
    let a = dig(&base_stmt()).unwrap();
    for pos in [0usize, 13, 31] {
        let mut s = base_stmt();
        s.submitter[pos] ^= 1;
        assert_ne!(dig(&s).unwrap(), a, "submitter byte {pos}");
    }
}

#[test]
fn statement_digest_binds_every_field() {
    let a = dig(&base_stmt()).unwrap();
    type Edit = Box<dyn Fn(&mut S)>;
    let variants: Vec<(&str, Edit)> = vec![
        ("version", Box::new(|s| s.version ^= 1)),
        ("air_id", Box::new(|s| s.air_id ^= 1)),
        ("circuit_id", Box::new(|s| s.circuit_id ^= 1)),
        ("deployment", Box::new(|s| s.deployment[31] ^= 1)),
        ("salt", Box::new(|s| s.salt[0] ^= 1)),
        ("pi value", Box::new(|s| s.pis[0] ^= 1)),
        ("pi count", Box::new(|s| s.pis.truncate(24))),
        ("pi appended zero", Box::new(|s| s.pis.extend_from_slice(&[0u8; 8]))),
    ];
    for (name, f) in variants {
        let mut s = base_stmt();
        f(&mut s);
        assert_ne!(dig(&s).unwrap(), a, "{name}");
    }
    assert_eq!(dig(&base_stmt()).unwrap(), a, "deterministic");
}

#[test]
fn statement_digest_refuses_non_canonical_public_inputs() {
    // base_stmt() has 4 public inputs: the first, a middle and the last index
    // (round 2: a check skipping index 0 or index 3 survived the index-1 case).
    assert_eq!(base_stmt().pis.len(), 32);
    for index in [0usize, 1, 3] {
        for v in [MODULUS, MODULUS + 1, u64::MAX] {
            let mut s = base_stmt();
            s.pis[8 * index..8 * index + 8].copy_from_slice(&v.to_le_bytes());
            assert_eq!(dig(&s), Err(Error::NonCanonicalPublicInput { index }), "index {index} v={v}");
        }
    }
    // a single public input that is non-canonical is both the first and the last
    let mut s = base_stmt();
    s.pis = MODULUS.to_le_bytes().to_vec();
    assert_eq!(dig(&s), Err(Error::NonCanonicalPublicInput { index: 0 }));
    let mut s = base_stmt();
    s.pis.push(0);
    assert_eq!(dig(&s), Err(Error::PublicInputsLength { got: 33 }));
}

#[test]
fn a_proof_copied_to_another_submitter_gets_different_challenges() {
    // Same statement, same proof bytes, only the signer differs: the verifier
    // recomputes the digest with its actual signer, so every challenge moves
    // and the copied openings answer the wrong query positions.
    let owner = dig(&base_stmt()).unwrap();
    let mut s = base_stmt();
    s.submitter = [0xB2; 32];
    let copier = dig(&s).unwrap();
    let a = run(&fixed_inputs(owner), None).unwrap();
    let mut inp = fixed_inputs(copier);
    // The copier replays the owner's nonce: the verifier path must reject it
    // or, if by chance it passes the 16-bit check, draw different positions.
    match run(&inp, Some(a.nonce)) {
        Err(Error::PowRejected) => {}
        Err(e) => panic!("unexpected error {e:?}"),
        Ok(o) => assert_ne!(o.queries, a.queries),
    }
    inp.digest = copier;
    let b = run(&inp, None).unwrap();
    assert_split("submitter", &a, &b, 0);
}
