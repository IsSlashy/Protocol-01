//! The adversarial receiver test at the level of the VJS AIR (the principal
//! goal of the founder, 2026-09-28: no receiver, a person or a merchant, can
//! link a payment to the real sender's wallet or identity).
//!
//! What a receiver gets from one VJS, at this crate's level: the 40 public
//! felts, the proof bytes and the opening of its own output. A merchant that
//! draws monthly envelopes also gets the opening of every envelope, and sees
//! the statement and proof of every creation and take-back of its
//! subscriber, a year of them. Each test builds exactly that view and looks
//! in it for every value that belongs to the sender or that the chain links
//! to the sender's wallet:
//!
//! - the key: sk and nk;
//! - for each input note, the dummy included: its owner digest T1 (and T2
//!   for an address-bound note or an envelope), X, the leaf L, the path
//!   nodes between the leaf and the root and the siblings that are not the
//!   empty-subtree constants, and the note's beta, psi and r;
//! - rho of a note created by a VJS: the public nullifier of the VJS that
//!   created it, so that VJS would be named;
//! - for a deposit note, X and the leaf, which the deposit published next to
//!   the depositor's address;
//! - the openings of the sender's own outputs (its change note).
//!
//! None may appear: not as a public felt, not in the receiver's own opening,
//! and not as an 8-byte little-endian word at any byte offset of the proof.
//! Felts below 2^32 (an index, a deposit's sequence number, a diversifier)
//! cannot be looked for this way without false matches; they are counted
//! and left to the hiding theorem (compact-v2 SPEC 12.4, WP7). And two
//! proofs of one sender (payments to two receivers, and a year of envelope
//! creations for one merchant) share no word at an equal offset outside the
//! structural constants, so a receiver cannot find the sender's other VJS
//! on chain by a fingerprint in the proof bytes. Every check has a positive
//! control that turns it red.
#![cfg(feature = "prover")]
mod common;

use std::collections::HashSet;

use common::*;
use p01_compact_v2::layout::H_MAGIC;
use p01_compact_v2::params::ProfileV48;
use p01_compact_v2::shape::Shape;
use p01_ext3::Felt;
use p01_poseidon2::tree::ZEROS_V2;
use p01_vjs::layout::{input_base, link_row, sub, S as STATE, W_C};
use p01_vjs::native::{self, digest_felts, Input, Output, Public, Witness, D4, DEPTH};

type V48 = ProfileV48;

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

/// Everything a receiver holds: the proof's 8-byte words at every byte
/// offset, and the felts of the statement and of its own opening.
struct View {
    words: HashSet<u64>,
    felts: HashSet<u64>,
}

impl View {
    fn new() -> Self {
        View { words: HashSet::new(), felts: HashSet::new() }
    }
    fn proof(&mut self, bytes: &[u8]) {
        self.words.extend(bytes.windows(8).map(|w| u64::from_le_bytes(w.try_into().unwrap())));
    }
    fn statement(&mut self, p: &Public) {
        self.felts.extend(p.to_limbs());
    }
    fn opening(&mut self, o: &Output) {
        self.felts.extend(o.o.iter().chain(o.psi.iter()).chain(o.r.iter()).map(|x| x.as_u64()));
        self.felts.insert(o.v);
    }
    fn felts_of(&mut self, xs: &[Felt]) {
        self.felts.extend(xs.iter().map(|x| x.as_u64()));
    }
    fn holds(&self, x: u64) -> bool {
        self.words.contains(&x) || self.felts.contains(&x)
    }
}

/// The sender's values, by name.
#[derive(Default)]
struct Secrets(Vec<(String, u64)>);

impl Secrets {
    fn add(&mut self, name: &str, xs: &[Felt]) {
        for (k, x) in xs.iter().enumerate() {
            self.0.push((format!("{name}[{k}]"), x.as_u64()));
        }
    }
    /// The high-entropy ones (at least 2^32) that the view contains, and how
    /// many were checked and skipped.
    fn found_in(&self, v: &View) -> (Vec<String>, usize, usize) {
        let mut found = vec![];
        let (mut checked, mut skipped) = (0, 0);
        for (name, x) in &self.0 {
            if *x < 1 << 32 {
                skipped += 1;
                continue;
            }
            checked += 1;
            if v.holds(*x) {
                found.push(name.clone());
            }
        }
        (found, checked, skipped)
    }
}

/// The path nodes between a leaf and the root (levels 1 to 21), and the
/// siblings that are not the empty-subtree constants.
fn path_values(leaf: &D4, idx: u32, siblings: &[D4; DEPTH]) -> Vec<D4> {
    let zeros: Vec<D4> = ZEROS_V2.iter().map(digest_felts).collect();
    let mut out = vec![];
    let mut cur = *leaf;
    for (l, sib) in siblings.iter().enumerate() {
        if *sib != zeros[l] {
            out.push(*sib);
        }
        cur = if (idx >> l) & 1 == 0 { native::node(&cur, sib) } else { native::node(sib, &cur) };
        if l + 1 < DEPTH {
            out.push(cur);
        }
    }
    out
}

/// Every value of the sender in a witness: its key, each input (dummy
/// included), and the outputs it owns (`own_outputs`).
fn sender_secrets(w: &Witness, p: &Public, own_outputs: &[usize]) -> Secrets {
    let nk = native::nk(&w.sk);
    let mut s = Secrets::default();
    s.add("sk", &w.sk);
    s.add("nk", &nk);
    for (i, inp) in w.inputs.iter().enumerate() {
        let n = format!("input{}", i + 1);
        s.add(&format!("{n}.T1"), &inp.t1(&nk));
        if inp.okind != 0 {
            s.add(&format!("{n}.T2"), &inp.t2());
        }
        s.add(&format!("{n}.X"), &inp.x(&nk));
        let leaf = inp.leaf(&nk, p.a);
        s.add(&format!("{n}.L"), &leaf);
        s.add(&format!("{n}.beta"), &inp.beta);
        s.add(&format!("{n}.psi"), &inp.psi);
        s.add(&format!("{n}.r"), &inp.r);
        s.add(&format!("{n}.rho"), &inp.rho);
        if !inp.is_dummy() {
            for (l, node) in path_values(&leaf, inp.idx, &inp.siblings).iter().enumerate() {
                s.add(&format!("{n}.path{l}"), node);
            }
        }
    }
    for &j in own_outputs {
        let o = &w.outputs[j];
        let n = format!("output{}", j + 1);
        s.add(&format!("{n}.o"), &o.o);
        s.add(&format!("{n}.X"), &o.x());
        s.add(&format!("{n}.psi"), &o.psi);
        s.add(&format!("{n}.r"), &o.r);
    }
    s
}

/// A receiver's view of a proved VJS: statement, proof, its own output.
fn receiver_view(proof: &[u8], p: &Public, own: &Output) -> View {
    let mut v = View::new();
    v.proof(proof);
    v.statement(p);
    v.opening(own);
    v
}

fn prove_scenario(sc: &Scenario, tag: &str) -> Vec<u8> {
    let b = honest(sc);
    let proof = prove_built::<V48>(&b, tag).expect("honest proof");
    verify::<V48>(&proof, &b.public).expect("honest proof verified");
    proof
}

/// 8-byte words at equal offsets (aligned), outside the structural ones:
/// magic, version and shape (offset 0) and the grinding nonce (a small
/// number whose upper bytes are zero in every proof).
fn shared_words(a: &[u8], b: &[u8]) -> Vec<usize> {
    assert_eq!(a.len(), b.len());
    (0..a.len() / 8 * 8)
        .step_by(8)
        .filter(|&off| a[off..off + 8] == b[off..off + 8] && off != H_MAGIC && off != V48::H_POW_NONCE)
        .collect()
}

/// A payment from a deposit note (kind 1): the deposit published its X, and
/// the program computed its leaf, next to the depositor's address.
fn payment_from_a_deposit() -> Scenario {
    let (sk, _) = key("depositor");
    let v_in = 500_000_000;
    let w = Witness {
        sk,
        inputs: [styx_input("depositor-door", v_in, 1, 41), dummy_input("depositor-dummy")],
        outputs: [output("payee-of-depositor", 120_000_000, 0), output("depositor-change", v_in - 120_000_000 - FEE, 0)],
        delta: 0,
    };
    Scenario { w, p: base_public() }.finish()
}

#[test]
fn a_payee_finds_no_value_of_the_sender_in_what_it_receives() {
    // A payment from a note created by a VJS, and one from a deposit note (its
    // X and leaf public since the deposit), each paid to a receiver that
    // holds output 1; output 2 is the sender's change.
    for (name, sc) in [("payment", payment()), ("payment from a deposit note", payment_from_a_deposit())] {
        assert_eq!(sc.check(), Ok(()), "{name}: the witness is in the relation");
        let proof = prove_scenario(&sc, name);
        let view = receiver_view(&proof, &sc.p, &sc.w.outputs[0]);
        let secrets = sender_secrets(&sc.w, &sc.p, &[1]);
        let (found, checked, skipped) = secrets.found_in(&view);
        println!("{name}: {checked} values of the sender looked for in {} proof words, {skipped} below 2^32 left to the theorem", view.words.len());
        assert!(checked >= 150, "{name}: the instrument looks for too few values ({checked})");
        assert!(found.is_empty(), "{name}: the receiver finds {found:?}");
        // Positive controls. (1) One felt of the sender's leaf written into the
        // proof bytes, at an offset that is not a multiple of 8.
        let leaf = sc.w.inputs[0].leaf(&native::nk(&sc.w.sk), sc.p.a);
        let mut planted = proof.clone();
        planted[4_001..4_009].copy_from_slice(&leaf[0].as_u64().to_le_bytes());
        let v2 = receiver_view(&planted, &sc.p, &sc.w.outputs[0]);
        assert!(secrets.found_in(&v2).0.iter().any(|x| x == "input1.L[0]"), "{name}: a planted leaf felt is not seen");
        // (2) What a cleartext opening of one trace row would hand the
        // receiver: the row of the link out of the leaf slot holds the leaf.
        let b = honest(&sc);
        let row = link_row(input_base(0) + sub::LC as usize);
        let mut v3 = receiver_view(&proof, &sc.p, &sc.w.outputs[0]);
        v3.felts_of(&(0..W_C).map(|c| b.trace.columns[c][row]).collect::<Vec<_>>());
        assert_eq!(b.trace.columns[STATE][row], leaf[0], "{name}: the leaf sits in lane 0 of that row");
        assert!(!secrets.found_in(&v3).0.is_empty(), "{name}: a trace row in the clear is not seen");
    }
}

#[test]
fn two_payments_of_one_sender_to_two_receivers_share_no_word_of_their_proofs() {
    // One sender pays two receivers from two of its notes. A receiver that
    // scans the chain for a word of its own payment's proof finds nothing in
    // the other payment: equal words at equal offsets only where every proof
    // has them. Positive control: the same witness proved twice from one
    // randomness seed shares every word.
    let (sk, _) = key("one-sender");
    let pay_to = |note: &str, idx: u32, payee: &str| {
        let v_in = 600_000_000;
        let w = Witness {
            sk,
            inputs: [styx_input(note, v_in, 0, idx), dummy_input(&format!("{note}-dummy"))],
            outputs: [output(payee, 200_000_000, 0), output(&format!("{note}-change"), v_in - 200_000_000 - FEE, 0)],
            delta: 0,
        };
        Scenario { w, p: base_public() }.finish()
    };
    let a = pay_to("sender-note-a", 70, "receiver-a");
    let b = pay_to("sender-note-b", 71, "receiver-b");
    let pa = prove_scenario(&a, "one-sender-a");
    let pb = prove_scenario(&b, "one-sender-b");
    let s = shared_words(&pa, &pb);
    assert!(s.is_empty(), "the two payments share words at offsets {s:?}");
    // Neither receiver finds a value of the sender, in its own view or in the other payment.
    for (sc, proof, other) in [(&a, &pa, &pb), (&b, &pb, &pa)] {
        let mut v = receiver_view(proof, &sc.p, &sc.w.outputs[0]);
        v.proof(other);
        let (found, checked, _) = sender_secrets(&a.w, &a.p, &[1]).found_in(&v);
        assert!(found.is_empty() && checked >= 150, "{found:?}");
        let (found, _, _) = sender_secrets(&b.w, &b.p, &[1]).found_in(&v);
        assert!(found.is_empty(), "{found:?}");
    }
    let b_built = honest(&a);
    let pa2 = prove_built::<V48>(&b_built, "one-sender-a").expect("honest");
    assert_eq!(pa2, pa, "one seed, one proof");
    let all: Vec<usize> = (0..pa.len() / 8 * 8).step_by(8).collect();
    let same = (0..pa.len() / 8 * 8).step_by(8).filter(|&o| pa[o..o + 8] == pa2[o..o + 8]).count();
    assert_eq!(same, all.len(), "the positive control shares every word");
}

/// One subscriber, one merchant: the envelope of month m (fresh d_S and
/// beta_S, a due slot one period after the last), created from the
/// subscriber's note of month m with its change.
struct Year {
    sk_s: D4,
    nk_s: D4,
    /// the merchant's Ed25519 key in 5 limbs (decision 92)
    pk_m: [Felt; 5],
}

const PRICE: u64 = 50_000_000;
const PERIOD: u64 = 6_480_000;

impl Year {
    fn new() -> Self {
        let (sk_s, nk_s) = key("year-subscriber");
        let mut r = Felts::new("year-plan");
        let pk_m: [Felt; 5] = core::array::from_fn(|k| if k < 4 { f(0x00FF_FFFF_FFFF_FFFF & r.next().as_u64()) } else { f(0x5EED) });
        Year { sk_s, nk_s, pk_m }
    }
    fn o_s(&self, m: u64) -> D4 {
        let mut r = Felts::new(&format!("year-o_s-{m}"));
        native::owner(&self.nk_s, f(100 + m), &r.arr())
    }
    fn t_due(&self, m: u64) -> Felt {
        f(T_HI + 100_000 + m * PERIOD)
    }
    fn creation(&self, m: u64) -> Scenario {
        let v_in = 200_000_000;
        let mut env = output(&format!("year-envelope-{m}"), PRICE, 2);
        env.o = native::env_owner(&self.o_s(m), &self.pk_m, self.t_due(m));
        let w = Witness {
            sk: self.sk_s,
            inputs: [styx_input(&format!("year-note-{m}"), v_in, 0, 200 + m as u32), dummy_input(&format!("year-dummy-{m}"))],
            outputs: [env, output(&format!("year-change-{m}"), v_in - PRICE - FEE, 0)],
            delta: 0,
        };
        Scenario { w, p: base_public() }.finish()
    }
}

#[test]
fn a_merchant_that_holds_a_year_of_envelopes_finds_no_value_of_the_subscriber_and_no_fingerprint() {
    // Twelve monthly envelopes of one subscriber, each created from another
    // of its notes. The merchant holds every envelope's opening (o_S, o_M,
    // t_due, psi, r, the price) and sees each creation's statement and proof.
    let y = Year::new();
    let mut proofs = vec![];
    let mut merchant = View::new();
    let mut secrets = Secrets::default();
    for m in 0..12 {
        let sc = y.creation(m);
        let proof = prove_scenario(&sc, &format!("year-{m}"));
        merchant.proof(&proof);
        merchant.statement(&sc.p);
        merchant.opening(&sc.w.outputs[0]);
        merchant.felts_of(&y.o_s(m));
        merchant.felts_of(&y.pk_m);
        merchant.felts_of(&[y.t_due(m)]);
        // The subscriber's values of this creation: its key, the input note
        // and the dummy, and its change (output 2); the envelope (output 1)
        // is the merchant's to know.
        let s = sender_secrets(&sc.w, &sc.p, &[1]);
        secrets.0.extend(s.0.into_iter().map(|(n, x)| (format!("month {m} {n}"), x)));
        proofs.push(proof);
    }
    let (found, checked, skipped) = secrets.found_in(&merchant);
    println!("a year of envelopes: {checked} values of the subscriber looked for, {skipped} below 2^32 left to the theorem");
    assert!(checked >= 12 * 150, "the instrument looks for too few values ({checked})");
    assert!(found.is_empty(), "the merchant finds {found:?}");
    // No fingerprint: no two creations share a word outside the structural ones.
    for a in 0..12 {
        for b in a + 1..12 {
            let s = shared_words(&proofs[a], &proofs[b]);
            assert!(s.is_empty(), "months {a} and {b} share words at offsets {s:?}");
        }
    }
    // Positive control: a view that holds nk (a merchant that learnt the
    // subscriber's viewing key) sees it.
    let mut leaky = View::new();
    leaky.felts_of(&y.nk_s);
    assert!(secrets.found_in(&leaky).0.iter().any(|n| n.ends_with("nk[0]")), "nk in the view is not seen");
}

#[test]
fn a_merchant_that_sees_a_take_back_finds_no_value_of_the_subscriber_beyond_the_envelope() {
    // The subscriber takes an envelope back (a pause): the merchant knows the
    // envelope and computes its nullifier, so it finds the take-back on
    // chain; the take-back's proof, statement and outputs give it nothing of
    // the subscriber's beyond that envelope: not nk, not the fresh note the
    // subscriber takes the value back into, not the dummy.
    let sc = envelope_take_back();
    let proof = prove_scenario(&sc, "take-back-view");
    let mut v = View::new();
    v.proof(&proof);
    v.statement(&sc.p);
    let inp: &Input = &sc.w.inputs[0];
    // The merchant's knowledge of the envelope: its whole opening.
    v.felts_of(&inp.pk);
    v.felts_of(&inp.o_ref);
    v.felts_of(&[inp.t_exp]);
    v.felts_of(&inp.psi);
    v.felts_of(&inp.r);
    v.felts_of(&inp.rho);
    let nk = native::nk(&sc.w.sk);
    v.felts_of(&inp.t2());
    v.felts_of(&inp.x(&nk));
    v.felts_of(&inp.leaf(&nk, sc.p.a));
    let mut s = Secrets::default();
    s.add("sk", &sc.w.sk);
    s.add("nk", &nk);
    s.add("envelope.beta_S", &inp.beta);
    let d = &sc.w.inputs[1];
    s.add("dummy.T1", &d.t1(&nk));
    s.add("dummy.beta", &d.beta);
    s.add("dummy.psi", &d.psi);
    s.add("dummy.rho", &d.rho);
    s.add("dummy.X", &d.x(&nk));
    s.add("dummy.L", &d.leaf(&nk, sc.p.a));
    for j in 0..2 {
        let o = &sc.w.outputs[j];
        s.add(&format!("output{}.o", j + 1), &o.o);
        s.add(&format!("output{}.X", j + 1), &o.x());
        s.add(&format!("output{}.psi", j + 1), &o.psi);
        s.add(&format!("output{}.r", j + 1), &o.r);
    }
    let (found, checked, _) = s.found_in(&v);
    assert!(checked >= 80, "the instrument looks for too few values ({checked})");
    assert!(found.is_empty(), "the merchant finds {found:?}");
    // Positive control: the envelope's own T1 (o_S, which the merchant holds)
    // is found, as it must be: the instrument reads the merchant's knowledge.
    let mut known = Secrets::default();
    known.add("o_S", &inp.pk[..4]);
    assert_eq!(known.found_in(&v).0.len(), 4);
}
