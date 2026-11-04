//! S_v2 and S_v2^ROM (compact-v2 SPEC 12.4 and 12.5) for the VJS AIR at V61.
//! Input: the public inputs, a CSPRNG and the program of the calling thread
//! (which fixes the challenges). No witness, trace, mask, randomizer or salt
//! of any prover is used.

use std::collections::{BTreeMap, BTreeSet};

use super::*;
use p01_compact_v2::deep::{deep_at, DeepPrecomp, OodFrame};
use p01_compact_v2::domain::{SHIFT, SHIFT_INV};
use p01_compact_v2::fri::fold_pair;
use p01_compact_v2::layout::*;
use p01_compact_v2::merkle::{leaf_hash, salted_leaf_hash, tree_id, CapTree};
use p01_compact_v2::ntt;
use p01_compact_v2::params::{FRI_COMMITTED_LAYERS, FRI_FOLDS, QUOTIENT_SEGMENTS, VERSION};
use p01_compact_v2::test_air::HashDrbg;
use p01_transcript_v2::Sha2Backend as H;

const K: usize = QUOTIENT_SEGMENTS;

fn felts(rng: &mut HashDrbg, n: usize) -> Vec<Felt> {
    let mut v = vec![Felt::ZERO; n];
    rng.fill_felts(&mut v);
    v
}

fn ext(rng: &mut HashDrbg) -> Ext {
    let v = felts(rng, 4);
    Ext::new(v[0], v[1], v[2], v[3])
}

/// A uniform element of F_p(z), the field a base-coefficient polynomial takes
/// its value at z in: F_p^4, or the subfield F_p^2 = F_p[x^2] when z lies in
/// it (c1 = c3 = 0; z is never in F_p). Same draws in both cases.
fn ext_in_field_of(rng: &mut HashDrbg, z: Ext) -> Ext {
    let e = ext(rng);
    let [_, z1, _, z3] = z.to_u64s();
    if z1 == 0 && z3 == 0 {
        let [e0, _, e2, _] = e.to_u64s();
        Ext::new(Felt::from_u64_reduced(e0), Felt::ZERO, Felt::from_u64_reduced(e2), Felt::ZERO)
    } else {
        e
    }
}

fn put(out: &mut [u8], off: usize, b: &[u8]) {
    out[off..off + b.len()].copy_from_slice(b);
}

/// The challenges the program fixes, from a header-only proof string.
pub fn challenges(p: &Public, salt: &[u8; 32]) -> Challenges<S> {
    let mut skel = vec![0u8; <S as Shape>::PROOF_BYTES];
    put(&mut skel, H_MAGIC, &MAGIC);
    put(&mut skel, H_VERSION, &VERSION.to_le_bytes());
    put(&mut skel, H_SHAPE, &<S as Shape>::SHAPE_ID.to_le_bytes());
    put(&mut skel, H_SALT, salt);
    put(&mut skel, <S as Shape>::H_POW_NONCE, &oracle::nu().to_le_bytes());
    challenges_h::<Prog>(&skel, p)
}

/// ĉ_0..ĉ_6 uniform, ĉ_7 solved from sum p^(i·m) ĉ_i = q (step 4).
fn chunks_at(rng: &mut HashDrbg, p: Ext, q: Ext) -> [Ext; K] {
    let pm = p.exp_u64(<S as Shape>::QUOTIENT_STRIDE as u64);
    let mut c = [Ext::ZERO; K];
    let mut acc = Ext::ZERO;
    let mut w = Ext::ONE;
    for ci in c.iter_mut().take(K - 1) {
        *ci = ext(rng);
        acc += w * *ci;
        w *= pm;
    }
    c[K - 1] = (q - acc) * w.inv().unwrap();
    c
}

/// D̂* uniform among the polynomials of degree < n with the given values at
/// the opened points (step 6), on D0 in natural order: a uniform U plus the
/// Lagrange interpolant of (target - U) on the opened points.
fn d_hat_star(rng: &mut HashDrbg, targets: &BTreeMap<usize, Ext>) -> Vec<Ext> {
    let n = <S as Shape>::FRI_DEGREE_BOUND;
    let u: Vec<Ext> = (0..n).map(|_| ext(rng)).collect();
    let mut ev = ntt::coset_evaluate_ext(&u, <S as Shape>::LDE_LOG2, SHIFT);
    let pts: Vec<(usize, Felt, Ext)> = targets.iter().map(|(&i, &t)| (i, x_of(i), t - ev[i])).collect();
    let xs: Vec<Felt> = (0..L).map(x_of_fast()).collect();
    // w_k = 1 / prod_{i != k} (y_k - y_i)
    let w: Vec<Felt> = pts
        .iter()
        .map(|&(k, yk, _)| pts.iter().filter(|p| p.0 != k).fold(Felt::ONE, |a, p| a * (yk - p.1)).inv().unwrap())
        .collect();
    let mut z = vec![Felt::ONE; L];
    for &(_, y, _) in pts.iter() {
        for (zi, &x) in z.iter_mut().zip(xs.iter()) {
            *zi *= x - y;
        }
    }
    let mut corr = vec![Ext::ZERO; L];
    for (k, &(_, y, e)) in pts.iter().enumerate() {
        let d: Vec<Felt> = xs.iter().map(|&x| if x == y { Felt::ONE } else { x - y }).collect();
        let inv = ntt::batch_inverse(&d).unwrap();
        let ew = e.mul_base(w[k]);
        for (i, c) in corr.iter_mut().enumerate() {
            *c += ew.mul_base(z[i] * inv[i]);
        }
    }
    for (i, v) in ev.iter_mut().enumerate() {
        *v += corr[i];
    }
    for (&i, &t) in targets.iter() {
        ev[i] = t;
    }
    ev
}

fn x_of_fast() -> impl FnMut(usize) -> Felt {
    let mut x = SHIFT;
    move |_| {
        let r = x;
        x *= <S as Shape>::OMEGA_LDE;
        r
    }
}

/// S_v2^ROM. `merge` = false is the negative control of V6: T(g·x_i) drawn
/// afresh even when g·x_i is an opened point.
pub fn simulate(p: &Public, rng: &mut HashDrbg, merge: bool) -> Vec<u8> {
    let mut salt = [0u8; 32];
    rng.fill_bytes(&mut salt);
    let ch = challenges(p, &salt);
    let pi = statement::<S>(p).to_felts().unwrap();
    let open = opened(ch.positions.as_ref());

    // Step 2: the constrained columns at X_o, then at X_i (merged), and at z, z·g.
    let mut rows: BTreeMap<usize, Vec<Felt>> = BTreeMap::new();
    for &i in &open {
        rows.insert(i, felts(rng, WC));
    }
    let mut next: BTreeMap<usize, Vec<Felt>> = BTreeMap::new();
    for &i in &open {
        let nx = (i + B) % L;
        let v = match (merge, rows.get(&nx)) {
            (true, Some(r)) => r.clone(),
            _ => felts(rng, WC),
        };
        next.insert(i, v);
    }
    let mut frame = OodFrame::<S>::zero();
    for v in frame.cur.iter_mut().chain(frame.next.iter_mut()) {
        *v = ext_in_field_of(rng, ch.z);
    }
    // Step 3: R at X_o.
    let masks: BTreeMap<usize, Vec<Felt>> = open.iter().map(|&i| (i, felts(rng, 4))).collect();
    // Step 4: q and the chunks at z and at X_o.
    let qz = A::quotient_at_z(ch.z, &frame.cur, &frame.next, &ch.alphas, &pi).unwrap();
    frame.quot = chunks_at(rng, ch.z, qz);
    let mut quot: BTreeMap<usize, [Ext; K]> = BTreeMap::new();
    for &i in &open {
        let x = Ext::from_base(x_of(i));
        let q = A::quotient_at_z(x, &cols(&rows[&i]), &cols(&next[&i]), &ch.alphas, &pi).unwrap();
        quot.insert(i, chunks_at(rng, x, q));
    }
    // Step 5: D̂ at X_o by the verifier's formula.
    let pre = DeepPrecomp::new(ch.z, <S as Shape>::OMEGA_TRACE, &frame, &ch.deep).unwrap();
    let full_row = |i: usize| -> <S as Shape>::Row {
        let mut r = <S as Shape>::Row::filled(Felt::ZERO);
        r.as_mut()[..WC].copy_from_slice(&rows[&i]);
        r.as_mut()[WC..].copy_from_slice(&masks[&i]);
        r
    };
    let targets: BTreeMap<usize, Ext> =
        open.iter().map(|&i| (i, deep_at::<S>(&pre, &ch.deep, x_of(i), &full_row(i), &quot[&i]).unwrap())).collect();
    // Step 6: D̂*, folded with the betas; the FRI trees are honest and unsalted.
    let layer0 = d_hat_star(rng, &targets);
    let xs_inv: Vec<Felt> = (0..P).map(p01_compact_v2::domain::lde_x_inv::<S>).collect();
    let mut cur: Vec<Ext> = (0..P).map(|j| fold_pair(layer0[j], layer0[j + P], xs_inv[j], ch.betas[0])).collect();
    let omega_inv = <S as Shape>::OMEGA_LDE.inv().unwrap();
    let mut layers = Vec::new();
    let mut trees = Vec::new();
    let mut caps = Vec::new();
    for i in 1..=FRI_COMMITTED_LAYERS {
        let half = cur.len() / 2;
        let leaves: Vec<[u8; 32]> =
            (0..half).map(|q| leaf_hash::<H>(tree_id::fri(i), &cur[q].to_bytes(), &cur[q + half].to_bytes())).collect();
        let tree = CapTree::build::<H>(leaves);
        caps.push(tree.cap_bytes());
        let step = omega_inv.exp(1u64 << i);
        let mut y_inv = SHIFT_INV.exp(1u64 << i);
        let mut nxt = Vec::with_capacity(half);
        for q in 0..half {
            nxt.push(fold_pair(cur[q], cur[q + half], y_inv, ch.betas[i]));
            y_inv *= step;
        }
        layers.push(std::mem::replace(&mut cur, nxt));
        trees.push(tree);
    }
    let fin = ntt::coset_interpolate_ext(&cur, SHIFT.exp(1u64 << FRI_FOLDS));
    let flen = <S as Shape>::FINAL_POLY_LEN;
    assert!(fin[flen..].iter().all(|c| c.is_zero()), "D̂* has degree < n");

    // Compiled step 3: salted trace and quotient trees, fresh salts, zeros
    // in the unopened leaves.
    let pairs: BTreeSet<usize> = open.iter().map(|&i| i % P).collect();
    let rb = <S as Shape>::ROW_BYTES;
    let row_bytes = |i: usize| -> Vec<u8> { full_row(i).as_ref().iter().flat_map(|f| f.to_le_bytes()).collect() };
    let quot_bytes = |i: usize| -> Vec<u8> { quot[&i].iter().flat_map(|e| e.to_bytes()).collect() };
    let mut tsalt = BTreeMap::new();
    let mut qsalt = BTreeMap::new();
    let mut tl = Vec::with_capacity(P);
    let mut ql = Vec::with_capacity(P);
    let (zr, zq) = (vec![0u8; rb], vec![0u8; QROW_BYTES]);
    for j in 0..P {
        let mut s1 = [0u8; 32];
        let mut s2 = [0u8; 32];
        rng.fill_bytes(&mut s1);
        rng.fill_bytes(&mut s2);
        if pairs.contains(&j) {
            tl.push(salted_leaf_hash::<H>(tree_id::TRACE, &s1, &row_bytes(j), &row_bytes(j + P)));
            ql.push(salted_leaf_hash::<H>(tree_id::QUOTIENT, &s2, &quot_bytes(j), &quot_bytes(j + P)));
            tsalt.insert(j, s1);
            qsalt.insert(j, s2);
        } else {
            tl.push(salted_leaf_hash::<H>(tree_id::TRACE, &s1, &zr, &zr));
            ql.push(salted_leaf_hash::<H>(tree_id::QUOTIENT, &s2, &zq, &zq));
        }
    }
    let ttree = CapTree::build::<H>(tl);
    let qtree = CapTree::build::<H>(ql);

    // Serialise (compact-v2 prover step 14).
    let mut out = vec![0u8; <S as Shape>::PROOF_BYTES];
    put(&mut out, H_MAGIC, &MAGIC);
    put(&mut out, H_VERSION, &VERSION.to_le_bytes());
    put(&mut out, H_SHAPE, &<S as Shape>::SHAPE_ID.to_le_bytes());
    put(&mut out, H_SALT, &salt);
    put(&mut out, H_TRACE_CAP, &ttree.cap_bytes());
    put(&mut out, H_QUOTIENT_CAP, &qtree.cap_bytes());
    let ood: Vec<u8> = frame.cur.iter().chain(frame.next.iter()).chain(frame.quot.iter()).flat_map(|e| e.to_bytes()).collect();
    put(&mut out, H_OOD, &ood);
    for (i, cap) in caps.iter().enumerate() {
        put(&mut out, h_fri_cap::<S>(i + 1), cap);
    }
    let fb: Vec<u8> = fin[..flen].iter().flat_map(|e| e.to_bytes()).collect();
    put(&mut out, <S as Shape>::H_FINAL_POLY, &fb);
    put(&mut out, <S as Shape>::H_POW_NONCE, &oracle::nu().to_le_bytes());
    for (q, &pos) in ch.positions.as_ref().iter().enumerate() {
        let base = query_offset::<S>(q);
        let j = pos as usize % P;
        put(&mut out, base + Q_TRACE_LO, &row_bytes(j));
        put(&mut out, base + <S as Shape>::Q_TRACE_HI, &row_bytes(j + P));
        put(&mut out, base + <S as Shape>::Q_TRACE_SALT, &tsalt[&j]);
        put(&mut out, base + <S as Shape>::Q_TRACE_PATH, &ttree.path(j));
        put(&mut out, base + <S as Shape>::Q_QUOT_LO, &quot_bytes(j));
        put(&mut out, base + <S as Shape>::Q_QUOT_HI, &quot_bytes(j + P));
        put(&mut out, base + <S as Shape>::Q_QUOT_SALT, &qsalt[&j]);
        put(&mut out, base + <S as Shape>::Q_QUOT_PATH, &qtree.path(j));
        let mut pos = j;
        for (i, (layer, tree)) in layers.iter().zip(trees.iter()).enumerate() {
            let half = layer.len() / 2;
            let (pair, sib) = if pos < half { (pos, layer[pos + half]) } else { (pos - half, layer[pos - half]) };
            put(&mut out, base + q_fri_sibling::<S>(i + 1), &sib.to_bytes());
            put(&mut out, base + q_fri_path::<S>(i + 1), &tree.path(pair));
            pos = pair;
        }
    }
    out
}
