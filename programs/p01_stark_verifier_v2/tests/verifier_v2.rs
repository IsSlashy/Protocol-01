//! p01_stark_verifier_v2 against its real .so in litesvm (WP6): honest VJS
//! proofs from the v2/vjs prover accepted end to end (per-flow and leased
//! buffers, the payment and the subscription flows), every forged class
//! refused, replays refused, the lease rules of SPEC-DELTA 6.9 / 12.4, and the
//! consumer-PDA rule of finalize and expire_lease. Measured CU, transaction
//! sizes and counts are printed as `[measure]` lines.

mod common;

use common::*;
use p01_compact_v2::layout::{chunk_range, q_fri_path, q_fri_sibling, query_offset, H_MAGIC, H_OOD, H_SALT, H_SHAPE, H_TRACE_CAP, H_VERSION};
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::shape::{fragment_queries, Shape};
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer;

const BUF_PROOF: usize = 64;

fn offset_in(proof: &[u8], s: &[u8]) -> usize {
    s.as_ptr() as usize - proof.as_ptr() as usize
}

/// The chunk holding payload byte `off`.
fn chunk_of(off: usize) -> usize {
    (0..NUM_CHUNKS).find(|&c| (chunk_range::<S>(c).0..chunk_range::<S>(c).1).contains(&off)).unwrap()
}

/// Rewrite the chunk holding payload byte `off` with that byte changed by `edit`.
fn rewrite_byte(rig: &mut Rig, signer: &Keypair, buf: &Address, leased: bool, payload: &[u8], off: usize, edit: impl Fn(&mut [u8], usize)) {
    let c = chunk_of(off);
    let (a, b) = chunk_range::<S>(c);
    let mut bytes = payload[a..b].to_vec();
    edit(&mut bytes, off - a);
    rig.must(&[ix_write_chunk(&signer.pubkey(), buf, leased, c as u8, &bytes)], &[signer], "rewrite chunk");
}

fn restore(rig: &mut Rig, signer: &Keypair, buf: &Address, leased: bool, payload: &[u8], off: usize) {
    let c = chunk_of(off);
    let (a, b) = chunk_range::<S>(c);
    rig.must(&[ix_write_chunk(&signer.pubkey(), buf, leased, c as u8, &payload[a..b])], &[signer], "restore chunk");
}

/// A per-flow buffer of the submitter, written with `fl`'s payload.
fn per_flow_written(rig: &mut Rig, fl: &Flow) -> (Address, Vec<Address>) {
    let sub = submitter();
    let (buf, _) = rig.create_per_flow(&sub);
    let buf = buf.pubkey();
    rig.write_all(&sub, &buf, false, &fl.payload);
    (buf, per_flow_receipts(&buf))
}

fn verify_one(rig: &mut Rig, buf: &Address, receipt: &Address, leased: bool, digest: &[u8; 32], f: u8) -> Result<Sent, Failed> {
    let p = Keypair::new();
    rig.fund(&p, 100_000_000);
    rig.send(&[ix_verify_fragment(&p.pubkey(), buf, receipt, leased, digest, f)], &[&p])
}

fn verify_refused(rig: &mut Rig, buf: &Address, receipt: &Address, leased: bool, digest: &[u8; 32], f: u8, code: u32, what: &str) {
    let p = Keypair::new();
    rig.fund(&p, 100_000_000);
    rig.refused(&[ix_verify_fragment(&p.pubkey(), buf, receipt, leased, digest, f)], &[&p], code, what);
}

#[test]
fn per_flow_payment_is_accepted_end_to_end_and_pays_all_rent_back() {
    let fl = flow("payment");
    let mut rig = Rig::new();
    let sub = submitter();
    let before = rig.balance(&sub.pubkey());
    let (bufkp, a) = rig.create_per_flow(&sub);
    let buf = bufkp.pubkey();
    measure(&format!("tx A (CreateAccount + init_buffer, {NUM_RECEIPTS} receipts): cu {} size {} B accounts {}", a.cu, a.size, a.accounts));
    let writes = rig.write_all(&sub, &buf, false, &fl.payload);
    let wmax = writes.iter().map(|s| s.cu).max().unwrap();
    let smax = writes.iter().map(|s| s.size).max().unwrap();
    measure(&format!("write_chunk x{}: cu max {} size max {} B accounts {}", writes.len(), wmax, smax, writes[0].accounts));
    let rs = per_flow_receipts(&buf);
    let frags = rig.verify_all(&buf, &rs, false, &fl);
    for (f, s) in frags.iter().enumerate() {
        let what = if f < NUM_FRAGMENTS {
            let (q0, q1) = fragment_queries::<S>(f);
            format!("verify_fragment {f} ({} queries, batch inversion)", q1 - q0)
        } else {
            format!("verify_phase2_part {}", f - NUM_FRAGMENTS)
        };
        measure(&format!("{what}: cu {} = {:.1}% of {CU_CAP}, x1.46 = {:.1}%; size {} B accounts {}", s.cu, 100.0 * s.cu as f64 / CU_CAP as f64, 146.0 * s.cu as f64 / CU_CAP as f64, s.size, s.accounts));
    }
    let worst = frags.iter().map(|s| s.cu).max().unwrap();
    assert!(worst <= CU_CAP, "worst fragment {worst} over the cap");
    let fin = rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs, None, 8, &fl.limbs).expect("finalize");
    measure(&format!("pool tx = mock CPI finalize (phase 2, per-flow close): cu {} = {:.1}% of {CU_CAP}; size {} B accounts {}", fin.cu, 100.0 * fin.cu as f64 / CU_CAP as f64, fin.size, fin.accounts));
    let mut want = vec![8u8, 0];
    want.extend_from_slice(&fl.digest);
    assert_eq!(fin.ret, want, "return data = circuit 8 LE || digest");
    assert_eq!(rig.owner(&buf), None, "buffer closed");
    for r in &rs {
        assert_eq!(rig.owner(r), None, "receipt closed");
    }
    let n_tx = 1 + writes.len() + frags.len() + 1;
    assert_eq!(n_tx, 1 + NUM_CHUNKS + NUM_RECEIPTS + 1);
    measure(&format!("per-flow flow: {n_tx} transactions (1 create + {} chunks + {} fragments and phase-2 parts + 1 pool)", writes.len(), frags.len()));
    // Every lamport of rent came back: the submitter paid only fees (the rig's
    // payer pays fees; the submitter signs A, the writes and the pool tx).
    assert_eq!(rig.balance(&sub.pubkey()), before, "all rent back to the authority");
}

#[test]
fn leased_buffer_runs_payment_merge_and_subscription_flows_back_to_back() {
    let mut rig = Rig::new();
    let sub = submitter();
    let owner = Keypair::new();
    rig.fund(&owner, 10_000_000_000);
    let buf = rig.create_pool_buffer(&owner);
    for (i, name) in ["payment", "merge", "envelope_creation", "envelope_draw", "envelope_draw_two", "envelope_take_back"].iter().enumerate() {
        let fl = flow(name);
        let before = rig.balance(&sub.pubkey());
        let (nonce, l) = rig.lease(&sub, &buf);
        assert_eq!(nonce, i as u64 + 1);
        if i == 0 {
            measure(&format!("lease ({NUM_RECEIPTS} receipts created): cu {} size {} B accounts {}", l.cu, l.size, l.accounts));
        }
        let w = rig.write_all(&sub, &buf, true, &fl.payload);
        let rs = leased_receipts(&buf, nonce);
        let frags = rig.verify_all(&buf, &rs, true, &fl);
        let fin = rig
            .try_finalize(0, &buf, &sub.pubkey(), &sub, &rs, Some(&lease_record(&buf)), 8, &fl.limbs)
            .unwrap_or_else(|f| panic!("{name}: {:?} {:#?}", f.err, f.logs));
        if i == 0 {
            measure(&format!("leased write_chunk: cu max {} size max {} B", w.iter().map(|s| s.cu).max().unwrap(), w.iter().map(|s| s.size).max().unwrap()));
            measure(&format!("leased verify_fragment / part: cu max {}", frags.iter().map(|s| s.cu).max().unwrap()));
            measure(&format!("pool tx = mock CPI finalize (phase 2, lease release): cu {} size {} B accounts {}", fin.cu, fin.size, fin.accounts));
        }
        assert_eq!(&fin.ret[2..], &fl.digest);
        assert_eq!(rig.lease_state(&buf), 0, "{name}: lease released");
        assert_eq!(rig.balance(&sub.pubkey()), before, "{name}: bond and receipts' rent back to the lessee");
        for r in &rs {
            assert_eq!(rig.owner(r), None, "{name}: receipt closed");
        }
        assert_eq!(rig.owner(&buf), Some(verifier_id()), "{name}: buffer kept");
        eprintln!("[flow] {name}: accepted on leased buffer, nonce {nonce}");
    }
}

#[test]
fn every_forged_fragment_class_is_refused_and_other_fragments_still_pass() {
    let fl = flow("payment");
    let mut rig = Rig::new();
    let sub = submitter();
    let (buf, rs) = per_flow_written(&mut rig, &fl);
    let proof = &fl.proof;
    let p = ProofView::<S>::new(proof).unwrap();
    let d = fl.digest;
    // Header fields: any fragment.
    for (off, code, what) in [
        (H_MAGIC, code::PROOF_HEADER, "magic"),
        (H_VERSION, code::PROOF_HEADER, "version"),
        (H_SHAPE, code::PROOF_HEADER, "shape"),
        (H_TRACE_CAP, code::TRANSCRIPT, "trace cap"),
        (H_OOD + 3, code::TRANSCRIPT, "OOD value (DEEP input)"),
        (S::H_FRI_CAPS + 1, code::TRANSCRIPT, "FRI layer cap"),
        (S::H_FINAL_POLY + 1, code::TRANSCRIPT, "final polynomial bytes"),
        (S::H_POW_NONCE, code::TRANSCRIPT, "proof-of-work nonce"),
    ] {
        rewrite_byte(&mut rig, &sub, &buf, false, &fl.payload, off, |b, i| b[i] ^= 0x01);
        verify_refused(&mut rig, &buf, &rs[3], false, &d, 3, code, what);
        restore(&mut rig, &sub, &buf, false, &fl.payload, off);
    }
    // Query fields: fragment f refuses, fragment (f + 1) % NUM_FRAGMENTS still accepts.
    for f in 0..NUM_FRAGMENTS {
        let (q0, q1) = fragment_queries::<S>(f);
        let q = q0 + (f % (q1 - q0));
        let qv = p.query(q);
        let mut cases: Vec<(usize, u32, String)> = vec![
            (offset_in(proof, qv.trace_lo_bytes()) + 2, code::MERKLE, "trace row value".into()),
            (offset_in(proof, qv.trace_hi_bytes()) + 9, code::MERKLE, "trace row value (-x)".into()),
            (offset_in(proof, qv.trace_salt()), code::MERKLE, "trace leaf salt".into()),
            (offset_in(proof, qv.trace_path()) + 33, code::MERKLE, "trace Merkle path".into()),
            (offset_in(proof, qv.quot_lo_bytes()) + 1, code::MERKLE, "quotient row value".into()),
            (offset_in(proof, qv.quot_salt()) + 5, code::MERKLE, "quotient leaf salt".into()),
            (offset_in(proof, qv.quot_path()), code::MERKLE, "quotient Merkle path".into()),
        ];
        for i in 1..=4 {
            cases.push((query_offset::<S>(q) + q_fri_sibling::<S>(i) + 1, code::MERKLE, format!("FRI fold layer {i} sibling")));
            cases.push((query_offset::<S>(q) + q_fri_path::<S>(i) + 7, code::MERKLE, format!("FRI layer {i} Merkle path")));
        }
        for (off, code, what) in cases {
            rewrite_byte(&mut rig, &sub, &buf, false, &fl.payload, off, |b, i| b[i] ^= 0x80);
            verify_refused(&mut rig, &buf, &rs[f], false, &d, f as u8, code, &format!("fragment {f} query {q}: {what}"));
            let g = (f + 1) % NUM_FRAGMENTS;
            verify_one(&mut rig, &buf, &rs[g], false, &d, g as u8).unwrap_or_else(|e| panic!("control fragment {g}: {:?}", e.err));
            restore(&mut rig, &sub, &buf, false, &fl.payload, off);
        }
        // A non-canonical felt (a limb of 0xff..ff >= p) as a FRI sibling: the
        // decoder refuses it before the leaf is rebuilt (audit F28).
        let off = query_offset::<S>(q) + q_fri_sibling::<S>(1) + 8;
        rewrite_byte(&mut rig, &sub, &buf, false, &fl.payload, off, |b, i| {
            let end = (i + 8).min(b.len());
            b[i..end].iter_mut().for_each(|x| *x = 0xff)
        });
        if chunk_of(off) == chunk_of(off + 7) {
            verify_refused(&mut rig, &buf, &rs[f], false, &d, f as u8, code::NON_CANONICAL, "non-canonical felt");
        }
        restore(&mut rig, &sub, &buf, false, &fl.payload, off);
    }
    // Fragment index out of range, and a receipt of another fragment.
    verify_refused(&mut rig, &buf, &rs[0], false, &d, NUM_FRAGMENTS as u8, code::FRAGMENT, &format!("fragment {NUM_FRAGMENTS}"));
    verify_refused(&mut rig, &buf, &rs[1], false, &d, 0, code::RECEIPT, "receipt of fragment 1 for fragment 0");
    // A wrong digest (another statement) at a fragment.
    let mut d2 = d;
    d2[0] ^= 1;
    verify_refused(&mut rig, &buf, &rs[0], false, &d2, 0, code::TRANSCRIPT, "another digest");
    // The honest flow still finalizes after all of that.
    rig.verify_all(&buf, &rs, false, &fl);
    rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs, None, 8, &fl.limbs).expect("control finalize");
}

#[test]
fn a_final_polynomial_fault_is_refused_by_every_fragment() {
    let fl = flow("final-poly");
    let mut rig = Rig::new();
    let (buf, rs) = per_flow_written(&mut rig, &fl);
    for f in 0..NUM_FRAGMENTS as u8 {
        verify_refused(&mut rig, &buf, &rs[f as usize], false, &fl.digest, f, code::TERMINAL, "final-polynomial fault");
    }
}

#[test]
fn the_air_identity_at_z_is_checked_in_finalize_only() {
    let fl = flow("phase2-offset");
    let mut rig = Rig::new();
    let sub = submitter();
    let (buf, rs) = per_flow_written(&mut rig, &fl);
    // Phase 1 accepts q + 1 (it is of low degree) ...
    rig.verify_all(&buf, &rs, false, &fl);
    // ... and only the AIR identity at z refuses it.
    rig.refused(
        &[ix_via_pool(0, finalize_accounts(&buf, &sub.pubkey(), &sub.pubkey(), &rs, None), &finalize_data(8, &fl.limbs))],
        &[&sub],
        code::PHASE2,
        "phase-2 forgery",
    );
}

#[test]
fn finalize_binds_public_inputs_circuit_submitter_deployment_and_salt() {
    let fl = flow("payment");
    let mut rig = Rig::new();
    let sub = submitter();
    let (buf, rs) = per_flow_written(&mut rig, &fl);
    rig.verify_all(&buf, &rs, false, &fl);
    let fin = |rig: &mut Rig, limbs: &[u64; 40], circuit: u16, code: u32, what: &str| {
        let sub = submitter();
        rig.refused(
            &[ix_via_pool(0, finalize_accounts(&buf, &sub.pubkey(), &sub.pubkey(), &rs, None), &finalize_data(circuit, limbs))],
            &[&sub],
            code,
            what,
        );
    };
    for k in [0usize, 7, 20, 39] {
        let mut l = fl.limbs;
        l[k] = if l[k] == 0 { 1 } else { l[k] - 1 };
        fin(&mut rig, &l, 8, code::TRANSCRIPT, &format!("public input limb {k}"));
    }
    let mut l = fl.limbs;
    l[3] = u64::MAX;
    fin(&mut rig, &l, 8, code::PUBLIC_INPUTS, "non-canonical public input");
    fin(&mut rig, &fl.limbs, 7, code::CIRCUIT, "circuit 7");
    // The salt is bound by phase 2 only: fragments verified, then the salt changes.
    rewrite_byte(&mut rig, &sub, &buf, false, &fl.payload, H_SALT + 4, |b, i| b[i] ^= 0x10);
    fin(&mut rig, &fl.limbs, 8, code::TRANSCRIPT, "header salt changed after the fragments");
    restore(&mut rig, &sub, &buf, false, &fl.payload, H_SALT + 4);
    // Rent to another key than the authority.
    let other = Keypair::new();
    rig.refused(
        &[ix_via_pool(0, finalize_accounts(&buf, &other.pubkey(), &sub.pubkey(), &rs, None), &finalize_data(8, &fl.limbs))],
        &[&sub],
        code::RENT_TO,
        "rent_to not the authority",
    );
    // The submitter named but not signing (the digest binds the pool tx signer).
    let mut unsigned = finalize_accounts(&buf, &sub.pubkey(), &sub.pubkey(), &rs, None);
    unsigned[2].is_signer = false;
    rig.refused(&[ix_via_pool(0, unsigned, &finalize_data(8, &fl.limbs))], &[], code::ANCHOR_NOT_SIGNER, "submitter not a signer");
    // Control.
    rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs, None, 8, &fl.limbs).expect("control");

    // A proof bound to another submitter: every fragment and part accepts under
    // the prover's own digest; finalize, signed by the real submitter, refuses.
    let f2 = flow("submitter-other");
    let (b2, r2) = per_flow_written(&mut rig, &f2);
    rig.verify_all(&b2, &r2, false, &f2);
    rig.refused(
        &[ix_via_pool(0, finalize_accounts(&b2, &sub.pubkey(), &sub.pubkey(), &r2, None), &finalize_data(8, &f2.limbs))],
        &[&sub],
        code::TRANSCRIPT,
        "submitter-other",
    );
    // A proof bound to another deployment: the fragments accept under the
    // prover's digest, but a part (deployment = zk_shielded) refuses, and so
    // would finalize.
    let f3 = flow("deploy-other");
    let (b3, r3) = per_flow_written(&mut rig, &f3);
    for f in 0..NUM_FRAGMENTS as u8 {
        verify_one(&mut rig, &b3, &r3[f as usize], false, &f3.digest, f).unwrap();
    }
    rig.refused(&[ix_verify_part(&sub.pubkey(), &b3, &r3[NUM_FRAGMENTS], false, &f3.limbs, &f3.submitter, 0)], &[&sub], code::TRANSCRIPT, "deploy-other part");
}

#[test]
fn replays_are_refused() {
    let fl = flow("payment");
    let mut rig = Rig::new();
    let sub = submitter();
    let (a, ra) = per_flow_written(&mut rig, &fl);
    let (b, rb) = per_flow_written(&mut rig, &fl);
    rig.verify_all(&a, &ra, false, &fl);
    rig.verify_all(&b, &rb, false, &fl);
    // Receipts of another buffer, all or one.
    assert_eq!(rig.try_finalize(0, &a, &sub.pubkey(), &sub, &rb, None, 8, &fl.limbs).unwrap_err().code(), Some(code::RECEIPT));
    let mut mixed = ra.clone();
    mixed[5] = rb[5];
    assert_eq!(rig.try_finalize(0, &a, &sub.pubkey(), &sub, &mixed, None, 8, &fl.limbs).unwrap_err().code(), Some(code::RECEIPT));
    // Receipts out of order.
    let mut swapped = ra.clone();
    swapped.swap(0, 1);
    assert_eq!(rig.try_finalize(0, &a, &sub.pubkey(), &sub, &swapped, None, 8, &fl.limbs).unwrap_err().code(), Some(code::RECEIPT));
    // Finalize, then finalize again: the buffer is gone.
    rig.try_finalize(0, &a, &sub.pubkey(), &sub, &ra, None, 8, &fl.limbs).expect("first finalize");
    assert_eq!(rig.try_finalize(0, &a, &sub.pubkey(), &sub, &ra, None, 8, &fl.limbs).unwrap_err().code(), Some(code::BAD_ACCOUNT));
    // A receipt not verified.
    let (c, rc) = per_flow_written(&mut rig, &fl);
    for f in 0..7u8 {
        verify_one(&mut rig, &c, &rc[f as usize], false, &fl.digest, f).unwrap();
    }
    assert_eq!(rig.try_finalize(0, &c, &sub.pubkey(), &sub, &rc, None, 8, &fl.limbs).unwrap_err().code(), Some(code::RECEIPT_STATE));
    // The same with every phase-2 part verified: only fragment 7 is missing.
    for k in 0..NUM_PARTS {
        let ix = ix_verify_part(&sub.pubkey(), &c, &rc[NUM_FRAGMENTS + k], false, &fl.limbs, &fl.submitter, k as u8);
        rig.must(&[ix], &[&sub], "verify part");
    }
    assert_eq!(rig.try_finalize(0, &c, &sub.pubkey(), &sub, &rc, None, 8, &fl.limbs).unwrap_err().code(), Some(code::RECEIPT_STATE));
    // Every fragment verified, phase-2 part 2 not.
    let (e, re) = per_flow_written(&mut rig, &fl);
    for f in 0..NUM_FRAGMENTS as u8 {
        verify_one(&mut rig, &e, &re[f as usize], false, &fl.digest, f).unwrap();
    }
    for k in 0..NUM_PARTS - 1 {
        let ix = ix_verify_part(&sub.pubkey(), &e, &re[NUM_FRAGMENTS + k], false, &fl.limbs, &fl.submitter, k as u8);
        rig.must(&[ix], &[&sub], "verify part");
    }
    assert_eq!(rig.try_finalize(0, &e, &sub.pubkey(), &sub, &re, None, 8, &fl.limbs).unwrap_err().code(), Some(code::RECEIPT_STATE));
    // Receipts of another transcript: fragments verified on one proof, then the
    // authority writes another proof into the same buffer.
    let m = flow("merge");
    let (dbuf, rd) = per_flow_written(&mut rig, &fl);
    rig.verify_all(&dbuf, &rd, false, &fl);
    rig.write_all(&sub, &dbuf, false, &m.payload);
    assert_eq!(rig.try_finalize(0, &dbuf, &sub.pubkey(), &sub, &rd, None, 8, &m.limbs).unwrap_err().code(), Some(code::RECEIPTS));
    // The same with the phase-2 parts run again on the new proof: only the
    // fragment receipts are stale (the new proof's queries were never checked).
    for k in 0..NUM_PARTS {
        let ix = ix_verify_part(&sub.pubkey(), &dbuf, &rd[NUM_FRAGMENTS + k], false, &m.limbs, &m.submitter, k as u8);
        rig.must(&[ix], &[&sub], "part on the new proof");
    }
    assert_eq!(rig.try_finalize(0, &dbuf, &sub.pubkey(), &sub, &rd, None, 8, &m.limbs).unwrap_err().code(), Some(code::RECEIPTS));
    // The honest B still finalizes.
    rig.try_finalize(0, &b, &sub.pubkey(), &sub, &rb, None, 8, &fl.limbs).expect("control");
}

#[test]
fn lease_rules() {
    let fl = flow("payment");
    let mut rig = Rig::new();
    let sub = submitter();
    let owner = Keypair::new();
    rig.fund(&owner, 10_000_000_000);
    let buf = rig.create_pool_buffer(&owner);
    let lr = lease_record(&buf);
    // A lease without its bond, with another bond, of 0 or 151 slots: refused.
    assert_eq!(rig.try_lease(&sub, &buf, 0, 150).unwrap_err().code(), Some(code::BOND));
    assert_eq!(rig.try_lease(&sub, &buf, LEASE_BOND - 1, 150).unwrap_err().code(), Some(code::BOND));
    assert_eq!(rig.try_lease(&sub, &buf, LEASE_BOND + 1, 150).unwrap_err().code(), Some(code::BOND));
    assert_eq!(rig.try_lease(&sub, &buf, LEASE_BOND, 0).unwrap_err().code(), Some(code::DURATION));
    assert_eq!(rig.try_lease(&sub, &buf, LEASE_BOND, 151).unwrap_err().code(), Some(code::DURATION));
    // Someone pre-funds the next lease's receipt address: the lease still creates it.
    let grief = Keypair::new();
    rig.fund(&grief, 1_000_000_000);
    let prefund = rig.svm.minimum_balance_for_rent_exemption(0);
    rig.must(&[ix_transfer(&grief.pubkey(), &leased_receipt(&buf, 1, 2), prefund)], &[&grief], "pre-fund");
    let lessee_before = rig.balance(&sub.pubkey());
    let (n1, _) = rig.lease(&sub, &buf);
    assert_eq!(n1, 1);
    assert_eq!(rig.owner(&leased_receipt(&buf, 1, 2)), Some(verifier_id()), "pre-funded receipt created");
    // A live lease cannot be taken over, by anyone.
    let thief = Keypair::new();
    rig.fund(&thief, 1_000_000_000);
    assert_eq!(rig.try_lease(&thief, &buf, LEASE_BOND, 150).unwrap_err().code(), Some(code::NOT_FREE));
    // Writes by another key than the lessee: refused; by the lessee: accepted.
    let (c0a, c0b) = chunk_range::<S>(0);
    rig.refused(&[ix_write_chunk(&thief.pubkey(), &buf, true, 0, &fl.payload[c0a..c0b])], &[&thief], code::NOT_LESSEE, "write by non-lessee");
    rig.refused(&[ix_write_chunk(&owner.pubkey(), &buf, true, 0, &fl.payload[c0a..c0b])], &[&owner], code::NOT_LESSEE, "write by buffer authority");
    // A leased buffer written without its lease record: refused.
    rig.refused(&[ix_write_chunk(&sub.pubkey(), &buf, false, 0, &fl.payload[c0a..c0b])], &[&sub], code::NOT_LEASED, "write without lease record");
    // Wrong length and index.
    rig.refused(&[ix_write_chunk(&sub.pubkey(), &buf, true, 0, &fl.payload[c0a..c0b - 1])], &[&sub], code::CHUNK_INDEX, "short chunk");
    rig.refused(&[ix_write_chunk(&sub.pubkey(), &buf, true, NUM_CHUNKS as u8, &fl.payload[c0a..c0b])], &[&sub], code::CHUNK_INDEX, &format!("chunk {NUM_CHUNKS}"));
    rig.write_all(&sub, &buf, true, &fl.payload);
    let rs1 = leased_receipts(&buf, 1);
    rig.verify_all(&buf, &rs1, true, &fl);
    // Pool tx: submitter not the lessee; rent not to the lessee; the per-flow
    // receipts of this buffer instead of the leased ones.
    let other = Keypair::new();
    rig.fund(&other, 1_000_000_000);
    assert_eq!(rig.try_finalize(0, &buf, &other.pubkey(), &other, &rs1, Some(&lr), 8, &fl.limbs).unwrap_err().code(), Some(code::NOT_LESSEE));
    assert_eq!(rig.try_finalize(0, &buf, &other.pubkey(), &sub, &rs1, Some(&lr), 8, &fl.limbs).unwrap_err().code(), Some(code::RENT_TO));
    assert_eq!(
        rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &per_flow_receipts(&buf), Some(&lr), 8, &fl.limbs).unwrap_err().code(),
        Some(code::RECEIPT)
    );
    // Without the lease record: refused.
    assert_eq!(rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs1, None, 8, &fl.limbs).unwrap_err().code(), Some(code::NOT_LEASED));
    // After the expiry slot: writes, fragments and the pool tx are refused.
    let exp = rig.slot() + 150;
    rig.warp(exp);
    rig.write_all(&sub, &buf, true, &fl.payload); // at the expiry slot: still live
    rig.warp(exp + 1);
    rig.refused(&[ix_write_chunk(&sub.pubkey(), &buf, true, 0, &fl.payload[c0a..c0b])], &[&sub], code::EXPIRED, "write after expiry");
    verify_refused(&mut rig, &buf, &rs1[0], true, &fl.digest, 0, code::EXPIRED, "fragment after expiry");
    assert_eq!(rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs1, Some(&lr), 8, &fl.limbs).unwrap_err().code(), Some(code::EXPIRED));
    // An expired lease still cannot be taken over until expire_lease frees it.
    assert_eq!(rig.try_lease(&thief, &buf, LEASE_BOND, 150).unwrap_err().code(), Some(code::NOT_FREE));
    // expire_lease: at the expiry slot refused, after it the bond and the
    // receipts' rent go to the fee pot.
    let pot = Keypair::new().pubkey();
    rig.warp(exp);
    rig.refused(&[ix_via_pool(0, expire_accounts(&buf, &pot, &rs1), &disc("expire_lease"))], &[], code::NOT_EXPIRED, "expire at expiry slot");
    rig.warp(exp + 1);
    let rent_r = rig.svm.minimum_balance_for_rent_exemption(80);
    let rents = rig.receipts_rent();
    let e = rig.must(&[ix_via_pool(0, expire_accounts(&buf, &pot, &rs1), &disc("expire_lease"))], &[], "expire_lease");
    let expect = LEASE_BOND + rents;
    assert_eq!(u64::from_le_bytes(e.ret[..8].try_into().unwrap()), expect, "return data = lamports to the pot");
    assert_eq!(rig.balance(&pot), expect, "bond and receipts' rent to the fee pot");
    measure(&format!("expire_lease via pool CPI: cu {} size {} B; to the pot {} lamports", e.cu, e.size, expect));
    assert_eq!(rig.lease_state(&buf), 0);
    for r in &rs1 {
        assert_eq!(rig.owner(r), None, "stale receipt closed");
    }
    // The lessee lost its bond and the receipts' rent (the pre-funded lamports stayed with the receipt).
    assert_eq!(lessee_before - rig.balance(&sub.pubkey()), LEASE_BOND + rents - prefund);
    // Expired twice: refused.
    assert_eq!(rig.send(&[ix_via_pool(0, expire_accounts(&buf, &pot, &rs1), &disc("expire_lease"))], &[]).unwrap_err().code(), Some(code::NOT_LEASED));

    // Lease 2. A receipt left under nonce 1 (planted: verified, honest state)
    // neither satisfies lease 2's pool tx nor blocks lease 2's receipts.
    let (n2, _) = rig.lease(&sub, &buf);
    assert_eq!(n2, 2);
    let rs2 = leased_receipts(&buf, 2);
    // Every chunk must be rewritten in this lease: all but one written -> refused.
    for c in 0..NUM_CHUNKS - 1 {
        let (a, b) = chunk_range::<S>(c);
        rig.must(&[ix_write_chunk(&sub.pubkey(), &buf, true, c as u8, &fl.payload[a..b])], &[&sub], "write");
    }
    // Phase-2 parts of a leased buffer: by the live lessee only.
    rig.refused(&[ix_verify_part(&thief.pubkey(), &buf, &rs2[NUM_FRAGMENTS], true, &fl.limbs, &fl.submitter, 0)], &[&thief], code::NOT_LESSEE, "part by non-lessee");
    rig.refused(&[ix_verify_part(&owner.pubkey(), &buf, &rs2[NUM_FRAGMENTS], true, &fl.limbs, &fl.submitter, 0)], &[&owner], code::NOT_LESSEE, "part by buffer authority");
    rig.verify_all(&buf, &rs2, true, &fl);
    assert_eq!(rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs2, Some(&lr), 8, &fl.limbs).unwrap_err().code(), Some(code::CHUNKS));
    let (a, b) = chunk_range::<S>(NUM_CHUNKS - 1);
    rig.must(&[ix_write_chunk(&sub.pubkey(), &buf, true, (NUM_CHUNKS - 1) as u8, &fl.payload[a..b])], &[&sub], "last chunk");
    let state = rig.data(&rs2[0]).unwrap()[48..80].to_vec();
    let mut stale = rs2.clone();
    for f in [0usize, 4] {
        let addr = leased_receipt(&buf, 1, f as u8);
        let bump = Address::find_program_address(&[b"p01v2-lrcpt", buf.as_ref(), &1u64.to_le_bytes(), &[f as u8]], &verifier_id()).1;
        let mut data = vec![0u8; 80];
        data[..8].copy_from_slice(b"P1V2LRC\0");
        data[8..40].copy_from_slice(buf.as_ref());
        data[40] = f as u8;
        data[41] = 1;
        data[42] = bump;
        data[48..80].copy_from_slice(&state);
        rig.svm
            .set_account(addr, solana_account_like(rent_r, data))
            .expect("plant stale receipt");
        stale[f] = addr;
    }
    assert_eq!(rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &stale, Some(&lr), 8, &fl.limbs).unwrap_err().code(), Some(code::RECEIPT));
    verify_refused(&mut rig, &buf, &stale[0], true, &fl.digest, 0, code::RECEIPT, "fragment into a nonce-1 receipt");
    rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs2, Some(&lr), 8, &fl.limbs).expect("lease 2 finalizes");
    assert_eq!(rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs2, Some(&lr), 8, &fl.limbs).unwrap_err().code(), Some(code::NOT_LEASED), "finalize twice");
}

fn solana_account_like(lamports: u64, data: Vec<u8>) -> litesvm_account::Account {
    litesvm_account::Account { lamports, data, owner: verifier_id(), executable: false, rent_epoch: 0 }
}

mod litesvm_account {
    pub use solana_account::Account;
}

#[test]
fn a_per_flow_buffer_is_accepted_while_every_leased_buffer_is_held() {
    let fl = flow("payment");
    let mut rig = Rig::new();
    let sub = submitter();
    let owner = Keypair::new();
    rig.fund(&owner, 10_000_000_000);
    let holder = Keypair::new();
    rig.fund(&holder, 10_000_000_000);
    for _ in 0..2 {
        let b = rig.create_pool_buffer(&owner);
        rig.lease(&holder, &b);
    }
    let (buf, rs) = per_flow_written(&mut rig, &fl);
    rig.verify_all(&buf, &rs, false, &fl);
    rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs, None, 8, &fl.limbs).expect("per-flow accepted");
}

#[test]
fn finalize_and_expire_lease_need_the_consumer_pda_signature() {
    let fl = flow("payment");
    let mut rig = Rig::new();
    let sub = submitter();
    let (buf, rs) = per_flow_written(&mut rig, &fl);
    rig.verify_all(&buf, &rs, false, &fl);
    // Through the pool but unsigned by its PDA.
    assert_eq!(rig.try_finalize(1, &buf, &sub.pubkey(), &sub, &rs, None, 8, &fl.limbs).unwrap_err().code(), Some(code::CONSUMER));
    // Called directly, not by CPI.
    let direct = solana_instruction::Instruction {
        program_id: verifier_id(),
        accounts: finalize_accounts(&buf, &sub.pubkey(), &sub.pubkey(), &rs, None),
        data: finalize_data(8, &fl.limbs),
    };
    rig.refused(&[direct], &[&sub], code::CONSUMER, "finalize called directly");
    // A forged consumer key that signs.
    let fake = Keypair::new();
    let mut accs = finalize_accounts(&buf, &sub.pubkey(), &sub.pubkey(), &rs, None);
    accs[3] = solana_instruction::AccountMeta::new_readonly(fake.pubkey(), true);
    let ix = solana_instruction::Instruction { program_id: verifier_id(), accounts: accs, data: finalize_data(8, &fl.limbs) };
    rig.refused(&[ix], &[&sub, &fake], code::CONSUMER, "another signer as consumer");
    // expire_lease directly.
    let owner = Keypair::new();
    rig.fund(&owner, 10_000_000_000);
    let pb = rig.create_pool_buffer(&owner);
    let (n, _) = rig.lease(&sub, &pb);
    let s = rig.slot();
    rig.warp(s + 200);
    let pot = Keypair::new().pubkey();
    let direct = solana_instruction::Instruction {
        program_id: verifier_id(),
        accounts: expire_accounts(&pb, &pot, &leased_receipts(&pb, n)),
        data: disc("expire_lease").to_vec(),
    };
    rig.refused(&[direct], &[], code::CONSUMER, "expire_lease called directly");
    rig.refused(&[ix_via_pool(1, expire_accounts(&pb, &pot, &leased_receipts(&pb, n)), &disc("expire_lease"))], &[], code::CONSUMER, "expire unsigned");
    // Control: the pool's signed CPI.
    rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs, None, 8, &fl.limbs).expect("control");
}

#[test]
fn per_flow_rules_init_write_and_close() {
    let fl = flow("payment");
    let mut rig = Rig::new();
    let sub = submitter();
    let (bk, _) = rig.create_per_flow(&sub);
    let buf = bk.pubkey();
    // Init twice: refused (not fresh).
    rig.refused(&[ix_init_buffer(&sub.pubkey(), &buf)], &[&sub, &bk], code::NOT_FRESH, "init twice");
    // Writes by another key than the authority: refused.
    let other = Keypair::new();
    rig.fund(&other, 1_000_000_000);
    let (a, b) = chunk_range::<S>(3);
    rig.refused(&[ix_write_chunk(&other.pubkey(), &buf, false, 3, &fl.payload[a..b])], &[&other], code::NOT_AUTHORITY, "write by non-authority");
    // Leasing a per-flow buffer: refused (it has no lease record).
    assert_eq!(rig.send(&[ix_lease(&other.pubkey(), &buf, 1, LEASE_BOND, 150)], &[&other]).unwrap_err().code(), Some(code::BAD_ACCOUNT));
    // Writes are idempotent and order-free.
    rig.write_all(&sub, &buf, false, &fl.payload);
    rig.write_all(&sub, &buf, false, &fl.payload);
    let bm = u64::from_le_bytes(rig.data(&buf).unwrap()[40..48].try_into().unwrap());
    assert_eq!(bm, S::CHUNKS_FULL);
    assert_eq!(&rig.data(&buf).unwrap()[BUF_PROOF..], &fl.payload[..]);
    // close_per_flow: by another key refused; by the authority all rent back.
    let rs = per_flow_receipts(&buf);
    let mut accs = ix_close_per_flow(&other.pubkey(), &buf);
    accs.accounts[0].is_signer = true;
    rig.refused(&[accs], &[&other], code::NOT_AUTHORITY, "close by non-authority");
    let before = rig.balance(&sub.pubkey());
    let rent = rig.svm.minimum_balance_for_rent_exemption(BUFFER_BYTES) + rig.receipts_rent();
    rig.must(&[ix_close_per_flow(&sub.pubkey(), &buf)], &[&sub], "close");
    assert_eq!(rig.balance(&sub.pubkey()) - before, rent);
    assert_eq!(rig.owner(&buf), None);
    for r in &rs {
        assert_eq!(rig.owner(r), None);
    }
    measure(&format!("per-flow transient rent (buffer {BUFFER_BYTES} B + {NUM_RECEIPTS} receipts): {rent} lamports; leased flow fronts bond {LEASE_BOND} + receipts {}", rig.receipts_rent()));
}

#[test]
fn phase_2_parts_are_bound_to_the_statement_and_all_required() {
    let fl = flow("payment");
    let mut rig = Rig::new();
    let sub = submitter();
    let (buf, rs) = per_flow_written(&mut rig, &fl);
    rig.verify_all(&buf, &rs, false, &fl);
    let p = Keypair::new();
    rig.fund(&p, 1_000_000_000);
    let fin = |rig: &mut Rig, rs: &[Address], code: u32, what: &str| {
        let sub = submitter();
        let r = rig.try_finalize(0, &buf, &sub.pubkey(), &sub, rs, None, 8, &fl.limbs);
        assert_eq!(r.err().and_then(|f| f.code()), Some(code), "{what}");
    };
    // A part signed by a third party (not the buffer authority): refused, so
    // nobody can overwrite an honest part receipt with another statement's
    // value between the parts and the pool transaction.
    rig.refused(&[ix_verify_part(&p.pubkey(), &buf, &rs[NUM_FRAGMENTS], false, &fl.limbs, &fl.submitter, 0)], &[&p], code::NOT_AUTHORITY, "part by a third party");
    // Part 3 does not exist; a part into a fragment receipt; a fragment into a part receipt.
    rig.refused(&[ix_verify_part(&p.pubkey(), &buf, &rs[NUM_FRAGMENTS], false, &fl.limbs, &fl.submitter, NUM_PARTS as u8)], &[&p], code::FRAGMENT, "part 3");
    rig.refused(&[ix_verify_part(&p.pubkey(), &buf, &rs[0], false, &fl.limbs, &fl.submitter, 0)], &[&p], code::RECEIPT, "part into fragment receipt");
    rig.refused(&[ix_verify_fragment(&p.pubkey(), &buf, &rs[NUM_FRAGMENTS], false, &fl.digest, 0)], &[&p], code::RECEIPT, "fragment into part receipt");
    // A part under other public inputs, or another submitter, is refused at
    // the part itself (the replay under that digest fails the proof of work).
    for (k, what) in [(0usize, "other public inputs"), (1, "other submitter"), (2, "other public inputs, part 2")] {
        let (mut limbs, mut subm) = (fl.limbs, fl.submitter);
        if k == 1 {
            subm = [0x0A; 32];
        } else {
            limbs[9] ^= 1;
        }
        rig.refused(&[ix_verify_part(&sub.pubkey(), &buf, &rs[NUM_FRAGMENTS + k], false, &limbs, &subm, k as u8)], &[&sub], code::TRANSCRIPT, what);
    }
    // Parts of another transcript: parts run on the payment proof, then the
    // authority writes the merge proof and runs the fragments only.
    {
        let m = flow("merge");
        let (b3, r3) = per_flow_written(&mut rig, &fl);
        rig.verify_all(&b3, &r3, false, &fl);
        rig.write_all(&sub, &b3, false, &m.payload);
        for f in 0..NUM_FRAGMENTS as u8 {
            verify_one(&mut rig, &b3, &r3[f as usize], false, &m.digest, f).unwrap();
        }
        assert_eq!(rig.try_finalize(0, &b3, &sub.pubkey(), &sub, &r3, None, 8, &m.limbs).unwrap_err().code(), Some(code::RECEIPTS), "parts of another transcript");
        // Control: the parts rerun on the merge proof.
        for k in 0..NUM_PARTS {
            rig.must(&[ix_verify_part(&sub.pubkey(), &b3, &r3[NUM_FRAGMENTS + k], false, &m.limbs, &m.submitter, k as u8)], &[&sub], "part");
        }
        rig.try_finalize(0, &b3, &sub.pubkey(), &sub, &r3, None, 8, &m.limbs).expect("merge control");
    }
    // Parts out of place: part 1's receipt in part 0's place.
    let mut swapped = rs.clone();
    swapped.swap(NUM_FRAGMENTS, NUM_FRAGMENTS + 1);
    fin(&mut rig, &swapped, code::RECEIPT, "parts swapped");
    // Too few receipts.
    fin(&mut rig, &rs[..NUM_FRAGMENTS], code::RECEIPT, "no part receipts");
    // A part never run.
    let (b2, r2) = per_flow_written(&mut rig, &fl);
    for f in 0..NUM_FRAGMENTS as u8 {
        verify_one(&mut rig, &b2, &r2[f as usize], false, &fl.digest, f).unwrap();
    }
    for k in 0..NUM_PARTS - 1 {
        rig.must(&[ix_verify_part(&sub.pubkey(), &b2, &r2[NUM_FRAGMENTS + k], false, &fl.limbs, &fl.submitter, k as u8)], &[&sub], "part");
    }
    assert_eq!(rig.try_finalize(0, &b2, &sub.pubkey(), &sub, &r2, None, 8, &fl.limbs).unwrap_err().code(), Some(code::RECEIPT_STATE));
    // Control.
    rig.try_finalize(0, &buf, &sub.pubkey(), &sub, &rs, None, 8, &fl.limbs).expect("control");
}

/// Lamports and data of every account in `addrs`.
fn snapshot(rig: &Rig, addrs: &[Address]) -> Vec<(u64, Option<Vec<u8>>)> {
    addrs.iter().map(|a| (rig.balance(a), rig.data(a))).collect()
}

/// Victims for the foreign-receipt tests: a live per-flow buffer with its
/// receipts, and a protocol-owned buffer under a live lease with its lease
/// record and receipts. Returns (per-flow buffer, pool buffer, live nonce, all victim accounts).
fn victims(rig: &mut Rig) -> (Address, Address, u64, Vec<Address>) {
    let victim = Keypair::new();
    rig.fund(&victim, 10_000_000_000);
    let (vk, _) = rig.create_per_flow(&victim);
    let vbuf = vk.pubkey();
    let pool = rig.create_pool_buffer(&victim);
    let (n, _) = rig.lease(&victim, &pool);
    let mut all = vec![vbuf, pool, lease_record(&pool)];
    all.extend(per_flow_receipts(&vbuf));
    all.extend(leased_receipts(&pool, n));
    (vbuf, pool, n, all)
}

#[test]
fn expire_lease_refuses_foreign_receipts() {
    let mut rig = Rig::new();
    let owner = Keypair::new();
    rig.fund(&owner, 10_000_000_000);
    let lessee = Keypair::new();
    rig.fund(&lessee, 10_000_000_000);
    let buf = rig.create_pool_buffer(&owner);
    let (n, _) = rig.lease(&lessee, &buf);
    let own = leased_receipts(&buf, n);
    let s = rig.slot();
    rig.warp(s + 151);
    // The victims' lease is taken after `buf`'s expired, so it is live now.
    let (vbuf, pool, vn, all) = victims(&mut rig);
    let pot = Keypair::new().pubkey();
    let before = snapshot(&rig, &all);
    let own_before = snapshot(&rig, &own);
    let mut cases: Vec<(&str, Vec<Address>)> = vec![
        ("another buffer's per-flow receipts", per_flow_receipts(&vbuf)),
        ("another live lease's receipts", leased_receipts(&pool, vn)),
    ];
    for (f, what, acc) in [(5usize, "a per-flow buffer in a receipt slot", vbuf), (2, "a lease record in a receipt slot", lease_record(&pool)), (9, "a pool buffer in a receipt slot", pool)] {
        let mut rs = own.clone();
        rs[f] = acc;
        cases.push((what, rs));
    }
    for (what, rs) in &cases {
        rig.refused(&[ix_via_pool(0, expire_accounts(&buf, &pot, rs), &disc("expire_lease"))], &[], code::RECEIPT, what);
        assert_eq!(snapshot(&rig, &all), before, "{what}: victims unchanged");
        assert_eq!(snapshot(&rig, &own), own_before, "{what}: own receipts unchanged");
        assert_eq!(rig.balance(&pot), 0, "{what}: nothing to the pot");
        assert_eq!(rig.lease_state(&buf), 1, "{what}: lease not freed");
    }
    // Control: the expired lease's own receipts.
    rig.must(&[ix_via_pool(0, expire_accounts(&buf, &pot, &own), &disc("expire_lease"))], &[], "expire own");
    assert_eq!(rig.balance(&pot), LEASE_BOND + rig.receipts_rent());
    assert_eq!(snapshot(&rig, &all), before, "victims unchanged after the honest expire");
}

#[test]
fn close_per_flow_refuses_foreign_receipts() {
    let mut rig = Rig::new();
    let attacker = Keypair::new();
    rig.fund(&attacker, 10_000_000_000);
    let (xk, _) = rig.create_per_flow(&attacker);
    let x = xk.pubkey();
    let (vbuf, pool, vn, all) = victims(&mut rig);
    let before = snapshot(&rig, &all);
    let close_with = |rs: &[Address]| {
        let mut ix = ix_close_per_flow(&attacker.pubkey(), &x);
        for (f, r) in rs.iter().enumerate() {
            ix.accounts[2 + f].pubkey = *r;
        }
        ix
    };
    let own = per_flow_receipts(&x);
    let mut cases: Vec<(&str, Vec<Address>)> = vec![
        ("a second buffer's receipts", per_flow_receipts(&vbuf)),
        ("a live lease's receipts", leased_receipts(&pool, vn)),
    ];
    for (f, what, acc) in [(3usize, "another buffer in a receipt slot", vbuf), (0, "a lease record in a receipt slot", lease_record(&pool)), (10, "a pool buffer in a receipt slot", pool)] {
        let mut rs = own.clone();
        rs[f] = acc;
        cases.push((what, rs));
    }
    for (what, rs) in &cases {
        rig.refused(&[close_with(rs)], &[&attacker], code::RECEIPT, what);
        assert_eq!(snapshot(&rig, &all), before, "{what}: victims unchanged");
        assert_eq!(rig.owner(&x), Some(verifier_id()), "{what}: attacker's buffer still open");
    }
    // Control: its own receipts.
    rig.must(&[close_with(&own)], &[&attacker], "close own");
    assert_eq!(rig.owner(&x), None);
    assert_eq!(snapshot(&rig, &all), before, "victims unchanged after the honest close");
}

fn ix_init_operator_buffer(operator: &Address, buffer: &Address) -> solana_instruction::Instruction {
    let mut ix = ix_init_pool_buffer(operator, buffer);
    ix.data = disc("init_operator_buffer").to_vec();
    ix
}

fn ix_release_lease(operator: &Address, buffer: &Address, receipts: &[Address]) -> solana_instruction::Instruction {
    let mut accounts = vec![
        solana_instruction::AccountMeta::new(*operator, true),
        solana_instruction::AccountMeta::new(*buffer, false),
        solana_instruction::AccountMeta::new(lease_record(buffer), false),
    ];
    accounts.extend(receipts_meta(receipts));
    solana_instruction::Instruction { program_id: verifier_id(), accounts, data: disc("release_lease").to_vec() }
}

/// WP10c repair (verifier mustFix: survivor V02): release_lease checks every receipt slot against the lease's own
/// receipts. Another flow's receipts, a per-flow buffer, a lease record or a pool buffer in a receipt slot is refused,
/// and every such account keeps its lamports and data; the operator's own receipts then release it.
#[test]
fn release_lease_refuses_foreign_receipts() {
    let mut rig = Rig::new();
    let op = Keypair::new();
    rig.fund(&op, 10_000_000_000);
    let bk = Keypair::new();
    let buf = bk.pubkey();
    let rent = rig.svm.minimum_balance_for_rent_exemption(BUFFER_BYTES);
    rig.must(
        &[ix_create_account(&op.pubkey(), &buf, rent, BUFFER_BYTES as u64, &verifier_id()), ix_init_operator_buffer(&op.pubkey(), &buf)],
        &[&op, &bk],
        "create operator buffer",
    );
    let (n, _) = rig.lease(&op, &buf);
    let own = leased_receipts(&buf, n);
    let (vbuf, pool, vn, all) = victims(&mut rig);
    let before = snapshot(&rig, &all);
    let own_before = snapshot(&rig, &own);
    let op_before = rig.balance(&op.pubkey());
    let mut cases: Vec<(&str, Vec<Address>)> = vec![
        ("another buffer's per-flow receipts", per_flow_receipts(&vbuf)),
        ("another live lease's receipts", leased_receipts(&pool, vn)),
    ];
    for (f, what, acc) in [
        (0usize, "another flow's receipt in slot 0", leased_receipts(&pool, vn)[0]),
        (5, "a per-flow buffer in a receipt slot", vbuf),
        (2, "a lease record in a receipt slot", lease_record(&pool)),
        (9, "a pool buffer in a receipt slot", pool),
        (10, "another buffer's per-flow receipt in the last slot", per_flow_receipts(&vbuf)[10]),
    ] {
        let mut rs = own.clone();
        rs[f] = acc;
        cases.push((what, rs));
    }
    for (what, rs) in &cases {
        rig.refused(&[ix_release_lease(&op.pubkey(), &buf, rs)], &[&op], code::RECEIPT, what);
        assert_eq!(snapshot(&rig, &all), before, "{what}: victims unchanged");
        assert_eq!(snapshot(&rig, &own), own_before, "{what}: own receipts unchanged");
        assert_eq!(rig.balance(&op.pubkey()), op_before, "{what}: nothing to the operator");
        assert_eq!(rig.lease_state(&buf), 1, "{what}: lease not freed");
    }
    // control: its own receipts release it, bond and receipts' rent back to the operator
    rig.must(&[ix_release_lease(&op.pubkey(), &buf, &own)], &[&op], "release own");
    assert_eq!(rig.lease_state(&buf), 0);
    assert_eq!(rig.balance(&op.pubkey()), op_before + LEASE_BOND + rig.receipts_rent());
    assert_eq!(snapshot(&rig, &all), before, "victims unchanged after the honest release");
}
