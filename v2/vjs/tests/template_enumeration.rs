//! SPEC-DELTA-V2-VALUE 11 item 2 (a), with SPEC-DELTA-SUBSCRIPTIONS 2.13: the
//! value template at range width W = 4 (path depth 3, slots below 2^6),
//! enumerated with every constraint evaluated in F_p by the production
//! generator (`instance::instance_into`, the functions the AIR calls).
//!
//! Soundness: every satisfying assignment of the value, flag and bit columns
//! meets the properties: integer balance; every output 0 or in
//! [V_min, C_note]; 0 <= delta < V_min; idx < B_exit, and idx < B_dep for a
//! deposit note; the time of the three branches (rb 0: t_exp > t_hi; rb 1:
//! t_lo >= t_exp; rb 2, an envelope only: t_lo >= t_exp + G, decision 92, with
//! G = 2 slots at this width); the authority of the claim, take-back, refund
//! and draw branches (the draw: o_ref and pk_4 equal PK). The bits of a range check are boolean, so a check holds exactly
//! when its quantity is below 2^W, and its bits are then that quantity's
//! digits: enumerating the quantity over [0, 2^W) is enumerating every
//! boolean assignment of its bits. Each property is checked over every
//! assignment of the columns its constraints read (the other constraints only
//! remove assignments).
//!
//! Flips: each constraint removed in turn (a booleanity: its leaf then ranges
//! over the field, searched over a wider set that includes wrapping values).
//! Every one admits a counterexample to a property except the 22 listed in
//! `EXPECTED_WITHOUT_COUNTEREXAMPLE`, which the other constraints imply (the
//! output value checks, implied by the cap and the minimum) or which no
//! property reads (flag hygiene); the SMT variants at W = 4 give the same list.
#![cfg(feature = "std")]
use std::collections::BTreeSet;

use p01_ext3::{Felt, MODULUS};
use p01_vjs::instance::{instance_into, Check, Tag, Vars, CHECKS};
use p01_vjs::template as tpl;

const W: usize = 4;
const DIG: usize = W / 2;
const DEPTH: usize = 3;
const T_BITS: u32 = 6;
/// G at this width (`instance::grace_for`).
const G: u64 = 2;

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

fn zero_vars() -> Vars<Felt> {
    let z = Felt::ZERO;
    Vars {
        v: [z; 2],
        w: [z; 2],
        delta: z,
        z: [z; 2],
        okout: [z; 2],
        kind: [z; 2],
        okind: [z; 2],
        rb: [z; 2],
        t_exp: [z; 2],
        idx: [vec![z; DEPTH + 1], vec![z; DEPTH + 1]],
        t1: [[z; 4]; 2],
        pk: [[z; 5]; 2],
        o_ref: [[z; 4]; 2],
        bal: [z; 6],
        acc: vec![vec![z; DIG]; CHECKS.len()],
        bits: vec![vec![z; W]; CHECKS.len()],
        v_out: z,
        fee: z,
        c_note: z,
        v_min: z,
        b_exit: z,
        b_dep: z,
        t_lo: z,
        t_hi: z,
        pk_pub: [z; 5],
        grace: f(G),
    }
}

/// The weight of bit b in the accumulator (digit b / 2, the most significant at digit 0).
fn weight(b: usize) -> Felt {
    f((1u64 << (b % 2)) * 4u64.pow((DIG - 1 - b / 2) as u32))
}

fn tag_check(t: Tag) -> Option<Check> {
    match t {
        Tag::AccStart(c) | Tag::AccStep(c, _) | Tag::Bit(c, _) | Tag::Range(c) => Some(c),
        _ => None,
    }
}

/// Fill check c's accumulator and bits so its constraints hold for its
/// quantity, `removed` aside. False when no assignment exists.
fn set_check(x: &mut Vars<Felt>, c: Check, removed: Option<Tag>) -> bool {
    let q = tpl::quantity(c.quantity(), &x.q_inputs(c));
    let ci = c.index();
    let here = removed.filter(|t| tag_check(*t) == Some(c));
    let bits = &mut x.bits[ci];
    bits.fill(Felt::ZERO);
    match here {
        None => {
            let qv = q.as_u64();
            if qv >= 1 << W {
                return false;
            }
            for j in 0..DIG {
                let d = (qv >> (2 * (DIG - 1 - j))) & 3;
                bits[2 * j] = f(d & 1);
                bits[2 * j + 1] = f(d >> 1);
            }
        }
        Some(Tag::Bit(_, b)) => bits[b as usize] = q * weight(b as usize).inv().unwrap(),
        Some(Tag::Range(_)) => {}
        Some(Tag::AccStart(_)) | Some(Tag::AccStep(..)) => {}
        _ => unreachable!(),
    }
    let bits = x.bits[ci].clone();
    let acc = &mut x.acc[ci];
    let free_at = match here {
        Some(Tag::AccStart(_)) => Some(0usize),
        Some(Tag::AccStep(_, j)) => Some(j as usize),
        _ => None,
    };
    for j in 0..DIG {
        let prev = if j == 0 { Felt::ZERO } else { acc[j - 1] };
        acc[j] = if free_at == Some(j) {
            q * f(4u64.pow((DIG - 1 - j) as u32)).inv().unwrap()
        } else {
            tpl::accumulate(prev, bits[2 * j], bits[2 * j + 1])
        };
    }
    true
}

/// The balance chain, the removed step (if any) chosen so the final holds.
fn set_bal(x: &mut Vars<Felt>, removed: Option<Tag>) {
    let adds = [x.v[0], x.v[1]];
    let subs = [x.w[0], x.w[1], x.delta];
    let step = |k: usize, prev: Felt| if k <= 2 { tpl::balance_add(prev, adds[k - 1]) } else { tpl::balance_sub(prev, subs[k - 3]) };
    let free = match removed {
        Some(Tag::Bal(k)) if k <= 5 => Some(k as usize),
        _ => None,
    };
    // Backward from bal5 = v_out + fee, for the free step.
    let mut back = [Felt::ZERO; 6];
    back[5] = x.v_out + x.fee;
    for k in (1..=5).rev() {
        back[k - 1] = if k <= 2 { back[k] - adds[k - 1] } else { back[k] + subs[k - 3] };
    }
    for (k, &bk) in back.iter().enumerate() {
        x.bal[k] = if free == Some(k) {
            bk
        } else if k == 0 {
            Felt::ZERO
        } else {
            step(k, x.bal[k - 1])
        };
    }
}

/// The halving chain of input i from idx0; false if none exists.
fn set_idx(x: &mut Vars<Felt>, i: usize, idx0: Felt, removed: Option<Tag>) -> bool {
    let c = &mut x.idx[i];
    c[0] = idx0;
    let v = idx0.as_u64();
    match removed {
        Some(Tag::Dir(ii, l)) if ii as usize == i => {
            let l = l as usize;
            for m in 0..l {
                c[m + 1] = f(v >> (m + 1));
            }
            c[l + 1..=DEPTH].fill(Felt::ZERO);
            true
        }
        Some(Tag::IdxEnd(ii)) if ii as usize == i => {
            for m in 0..DEPTH {
                c[m + 1] = f(v >> (m + 1));
            }
            true
        }
        _ => {
            if v >= 1 << DEPTH {
                return false;
            }
            for m in 0..DEPTH {
                c[m + 1] = f(v >> (m + 1));
            }
            true
        }
    }
}

/// Every constraint of `tags` holds (the removed one aside).
fn holds(x: &Vars<Felt>, buf: &mut Vec<(Tag, Felt)>, tags: &BTreeSet<Tag>, removed: Option<Tag>) -> bool {
    instance_into(x, W, DEPTH, buf);
    buf.iter().all(|(t, v)| !tags.contains(t) || Some(*t) == removed || v.is_zero())
}

fn all_tags() -> Vec<Tag> {
    let mut buf = Vec::new();
    instance_into(&zero_vars(), W, DEPTH, &mut buf);
    buf.into_iter().map(|(t, _)| t).collect()
}

fn tags_of(pred: impl Fn(Tag) -> bool) -> BTreeSet<Tag> {
    all_tags().into_iter().filter(|t| pred(*t)).collect()
}

fn check_tags(cs: &[Check]) -> impl Fn(Tag) -> bool + '_ {
    move |t| tag_check(t).is_some_and(|c| cs.contains(&c))
}

/// Values a column takes when the constraint that bounds it is removed.
fn wide_values() -> Vec<Felt> {
    let mut v: Vec<Felt> = (0..(2u64 << W)).map(f).collect();
    v.extend((1..=(2u64 << W)).map(|k| f(MODULUS - k)));
    v.push(f(MODULUS.div_ceil(2)));
    v
}
fn wide_flag() -> Vec<Felt> {
    p01_vjs::smt::WIDE_FLAG.iter().map(|&c| f(c)).collect()
}
fn range(n: u64) -> Vec<Felt> {
    (0..n).map(f).collect()
}

/// Result of one search: assignments satisfying the sub-template, and
/// whether one violated the property.
#[derive(Default, Debug)]
struct Search {
    satisfying: u64,
    violation: bool,
}

// ---- P1: integer balance ----------------------------------------------------------------------
fn p1(removed: Option<Tag>, stop_on_violation: bool) -> Search {
    let checks = [Check::In(0), Check::In(1), Check::Out(0), Check::Out(1), Check::Delta];
    let tags: BTreeSet<Tag> = tags_of(|t| check_tags(&checks)(t) || matches!(t, Tag::Bal(_)));
    let dom = |c: Check| if removed.and_then(tag_check) == Some(c) { wide_values() } else { range(1 << W) };
    let bal_removed = matches!(removed, Some(Tag::Bal(_)));
    let delta_dom = if bal_removed { dom(Check::Delta) } else { vec![Felt::ZERO] };
    let mut x = zero_vars();
    let mut buf = Vec::new();
    let mut s = Search::default();
    let pub_dom = range(1 << W);
    for &v1 in &dom(Check::In(0)) {
        for &v2 in &dom(Check::In(1)) {
            for &w1 in &dom(Check::Out(0)) {
                for &w2 in &dom(Check::Out(1)) {
                    for &vo in &pub_dom {
                        for &fe in &pub_dom {
                            for &dd in &delta_dom {
                                x.v = [v1, v2];
                                x.w = [w1, w2];
                                x.v_out = vo;
                                x.fee = fe;
                                x.delta = if bal_removed { dd } else { tpl::balance(v1, v2, w1, w2, vo, fe, Felt::ZERO) };
                                if !checks.iter().all(|c| set_check(&mut x, *c, removed)) {
                                    continue;
                                }
                                set_bal(&mut x, removed);
                                if !holds(&x, &mut buf, &tags, removed) {
                                    continue;
                                }
                                s.satisfying += 1;
                                let lhs = v1.as_u64() as u128 + v2.as_u64() as u128;
                                let rhs = [w1, w2, vo, fe, x.delta].iter().map(|a| a.as_u64() as u128).sum::<u128>();
                                if lhs != rhs {
                                    s.violation = true;
                                    if stop_on_violation {
                                        return s;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    s
}

// ---- P2: every output 0 or in [V_min, C_note] --------------------------------------------------
fn p2(j: usize, removed: Option<Tag>) -> Search {
    let ju = j as u8;
    let checks = [Check::Out(ju), Check::Cap(ju), Check::Min(ju)];
    let tags = tags_of(|t| check_tags(&checks)(t) || matches!(t, Tag::Zero(k) | Tag::ZeroOnZero(k) if k == ju));
    let w_dom = if removed.and_then(tag_check).is_some_and(|c| checks.contains(&c)) { wide_values() } else { range(1 << W) };
    let z_dom = if removed == Some(Tag::Zero(ju)) { wide_flag() } else { range(2) };
    let mut x = zero_vars();
    let mut buf = Vec::new();
    let mut s = Search::default();
    for &w in &w_dom {
        for &z in &z_dom {
            for c_note in 0..(1u64 << W) {
                for v_min in 0..(1u64 << W) {
                    x.w[j] = w;
                    x.z[j] = z;
                    x.c_note = f(c_note);
                    x.v_min = f(v_min);
                    if !checks.iter().all(|c| set_check(&mut x, *c, removed)) || !holds(&x, &mut buf, &tags, removed) {
                        continue;
                    }
                    s.satisfying += 1;
                    let wv = w.as_u64();
                    if !(wv == 0 || (v_min <= wv && wv <= c_note)) {
                        s.violation = true;
                        return s;
                    }
                }
            }
        }
    }
    s
}

// ---- P3: 0 <= delta < V_min ----------------------------------------------------------------------
fn p3(removed: Option<Tag>) -> Search {
    let checks = [Check::Delta, Check::Abandon];
    let tags = tags_of(check_tags(&checks));
    let d_dom = if removed.and_then(tag_check).is_some_and(|c| checks.contains(&c)) { wide_values() } else { range(1 << W) };
    let mut x = zero_vars();
    let mut buf = Vec::new();
    let mut s = Search::default();
    for &d in &d_dom {
        for v_min in 0..(1u64 << W) {
            x.delta = d;
            x.v_min = f(v_min);
            if !checks.iter().all(|c| set_check(&mut x, *c, removed)) || !holds(&x, &mut buf, &tags, removed) {
                continue;
            }
            s.satisfying += 1;
            if d.as_u64() >= v_min {
                s.violation = true;
                return s;
            }
        }
    }
    s
}

// ---- P4: idx < B_exit, and idx < B_dep for a deposit note ----------------------------------------
fn p4(i: usize, removed: Option<Tag>) -> Search {
    let iu = i as u8;
    let checks = [Check::Maturity(iu), Check::Deposit(iu)];
    let tags = tags_of(|t| check_tags(&checks)(t) || matches!(t, Tag::Kind(k) | Tag::Dir(k, _) | Tag::IdxEnd(k) if k == iu));
    let idx_wide = matches!(removed, Some(Tag::Dir(k, _)) | Some(Tag::IdxEnd(k)) if k == iu)
        || removed.and_then(tag_check).is_some_and(|c| checks.contains(&c));
    let idx_dom = if idx_wide { wide_values() } else { range(1 << DEPTH) };
    let kind_dom = if removed == Some(Tag::Kind(iu)) { wide_flag() } else { range(2) };
    let mut x = zero_vars();
    let mut buf = Vec::new();
    let mut s = Search::default();
    for &idx0 in &idx_dom {
        for &kind in &kind_dom {
            for b_exit in 0..(1u64 << W) {
                for b_dep in 0..(1u64 << W) {
                    x.kind[i] = kind;
                    x.b_exit = f(b_exit);
                    x.b_dep = f(b_dep);
                    if !set_idx(&mut x, i, idx0, removed) {
                        continue;
                    }
                    if !checks.iter().all(|c| set_check(&mut x, *c, removed)) || !holds(&x, &mut buf, &tags, removed) {
                        continue;
                    }
                    s.satisfying += 1;
                    let iv = idx0.as_u64();
                    if !(iv < b_exit && (kind.is_zero() || iv < b_dep)) {
                        s.violation = true;
                        return s;
                    }
                }
            }
        }
    }
    s
}

// ---- P5: the time of both branches ----------------------------------------------------------------
fn p5(i: usize, removed: Option<Tag>) -> Search {
    let iu = i as u8;
    let checks = [Check::Time(iu)];
    let tags = tags_of(|t| check_tags(&checks)(t) || matches!(t, Tag::Okind(k) | Tag::Rb(k) if k == iu));
    let ok_dom = if removed == Some(Tag::Okind(iu)) { wide_flag() } else { range(3) };
    let rb_dom = if removed == Some(Tag::Rb(iu)) { wide_flag() } else { range(3) };
    let t_dom = if removed.and_then(tag_check).is_some_and(|c| checks.contains(&c)) {
        let mut v = range(1 << T_BITS);
        v.extend((1..=8).map(|k| f(MODULUS - k)));
        v
    } else {
        range(1 << T_BITS)
    };
    let mut x = zero_vars();
    let mut buf = Vec::new();
    let mut s = Search::default();
    for &ok in &ok_dom {
        for &rb in &rb_dom {
            for &t in &t_dom {
                for t_lo in 0..(1u64 << T_BITS) {
                    for t_hi in 0..(1u64 << T_BITS) {
                        x.okind[i] = ok;
                        x.rb[i] = rb;
                        x.t_exp[i] = t;
                        x.t_lo = f(t_lo);
                        x.t_hi = f(t_hi);
                        if !set_check(&mut x, Check::Time(iu), removed) || !holds(&x, &mut buf, &tags, removed) {
                            continue;
                        }
                        s.satisfying += 1;
                        let tv = t.as_u64();
                        let active = !ok.is_zero();
                        let r = rb.as_u64();
                        if (active && r == 0 && tv <= t_hi) || (active && r == 1 && t_lo < tv) || (active && r == 2 && t_lo < tv + G) || (r == 2 && ok.as_u64() != 2) {
                            s.violation = true;
                            return s;
                        }
                    }
                }
            }
        }
    }
    s
}

// ---- P6: the authority of the four branches --------------------------------------------------------
fn p6(i: usize, removed: Option<Tag>) -> Search {
    let iu = i as u8;
    let tags = tags_of(|t| {
        matches!(t, Tag::ClaimOrTakeBack(k, 0) | Tag::Claim4(k) | Tag::RefundOrDraw(k, 0) | Tag::Okind(k) | Tag::Rb(k) if k == iu)
    });
    let ok_dom = if removed == Some(Tag::Okind(iu)) { wide_flag() } else { range(3) };
    let rb_dom = if removed == Some(Tag::Rb(iu)) { wide_flag() } else { range(3) };
    let fd = range(3);
    let mut x = zero_vars();
    let mut buf = Vec::new();
    let mut s = Search::default();
    for &ok in &ok_dom {
        for &rb in &rb_dom {
            for &pk in &fd {
                for &t1 in &fd {
                    for &pkp in &fd {
                        for &oref in &fd {
                            for &pk4 in &fd {
                                for &pkp4 in &fd {
                                    x.okind[i] = ok;
                                    x.rb[i] = rb;
                                    x.pk[i][0] = pk;
                                    x.t1[i][0] = t1;
                                    x.pk_pub[0] = pkp;
                                    x.o_ref[i][0] = oref;
                                    x.pk[i][4] = pk4;
                                    x.pk_pub[4] = pkp4;
                                    if !holds(&x, &mut buf, &tags, removed) {
                                        continue;
                                    }
                                    s.satisfying += 1;
                                    let (o, r) = (ok.as_u64(), rb.as_u64());
                                    let bad = (o == 2 && r != 1 && pk != t1)
                                        || (o == 1 && r == 1 && oref != t1)
                                        || (o == 2 && r == 1 && (oref != pkp || pk4 != pkp4))
                                        || (o == 1 && r == 0 && (pk != pkp || pk4 != pkp4))
                                        || (r == 2 && o != 2);
                                    if bad {
                                        s.violation = true;
                                        return s;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    s
}

/// The constraints the other constraints imply, or that no property reads:
/// 22 (24 before decision 92: rb's own constraint now bounds rb to the branch
/// pairs the selectors are exact on, so removing it admits a counterexample).
const EXPECTED_WITHOUT_COUNTEREXAMPLE: usize = 22;

fn expected_without_counterexample(t: Tag) -> bool {
    matches!(t, Tag::RbWithOkind(_) | Tag::KindWithOkind(_) | Tag::Zero(_) | Tag::OkindOut(_))
        || tag_check(t).is_some_and(|c| matches!(c, Check::Out(_)))
}

/// Every product of the domains, until `f` returns true (then true).
fn each(domains: &[Vec<Felt>], mut f: impl FnMut(&[Felt]) -> bool) -> bool {
    let mut idx = vec![0usize; domains.len()];
    let mut cur: Vec<Felt> = domains.iter().map(|d| d[0]).collect();
    loop {
        if f(&cur) {
            return true;
        }
        let mut n = 0;
        loop {
            if n == domains.len() {
                return false;
            }
            idx[n] += 1;
            if idx[n] < domains[n].len() {
                cur[n] = domains[n][idx[n]];
                break;
            }
            idx[n] = 0;
            cur[n] = domains[n][0];
            n += 1;
        }
    }
}

fn fs(v: &[u64]) -> Vec<Felt> {
    v.iter().map(|&c| f(c)).collect()
}
fn wraps() -> Vec<Felt> {
    fs(&[MODULUS - 1, MODULUS - 2, 16, 17, 31, MODULUS.div_ceil(2)])
}
fn with(mut base: Vec<Felt>, extra: bool, more: Vec<Felt>) -> Vec<Felt> {
    if extra {
        base.extend(more);
    }
    base
}

/// A full assignment where every constraint of the template holds.
fn valid_base() -> Vars<Felt> {
    let mut x = zero_vars();
    x.b_exit = f(1);
    x.b_dep = f(1);
    x.v_min = f(1);
    x.z = [Felt::ONE; 2];
    for i in 0..2 {
        assert!(set_idx(&mut x, i, Felt::ZERO, None));
    }
    for c in CHECKS {
        assert!(set_check(&mut x, c, None), "{c:?}");
    }
    set_bal(&mut x, None);
    let all: BTreeSet<Tag> = all_tags().into_iter().collect();
    assert!(holds(&x, &mut Vec::new(), &all, None), "the base assignment");
    x
}

fn concerns_output(t: Tag, j: u8) -> bool {
    matches!(tag_check(t), Some(Check::Out(k)) | Some(Check::Cap(k)) | Some(Check::Min(k)) if k == j)
        || matches!(t, Tag::Zero(k) | Tag::ZeroOnZero(k) | Tag::OkindOut(k) if k == j)
}

/// Group AB (P1, P2, P3): values, delta, zero flags, V_min, C_note, v_out, fee.
fn flip_values(removed: Tag) -> bool {
    let all: BTreeSet<Tag> = all_tags().into_iter().collect();
    let rc = tag_check(removed);
    let bal_free = matches!(removed, Tag::Bal(_));
    let doms = vec![
        with(fs(&[0, 1, 5, 15]), rc == Some(Check::In(0)), wraps()),
        with(fs(&[0, 1, 5, 15]), rc == Some(Check::In(1)), wraps()),
        with(fs(&[0, 1, 2, 5, 14, 15]), concerns_output(removed, 0), wraps()),
        with(fs(&[0, 1, 2, 5, 14, 15]), concerns_output(removed, 1), wraps()),
        fs(&[0, 1, 15]),
        fs(&[0, 1, 15]),
        if removed == Tag::Zero(0) { wide_flag() } else { range(2) },
        if removed == Tag::Zero(1) { wide_flag() } else { range(2) },
        fs(&[0, 5, 14, 15]),
        fs(&[0, 1, 2, 5, 15]),
        if bal_free { fs(&[0, 1, 5, 15]) } else { vec![Felt::ZERO] },
    ];
    let mut x = valid_base();
    let mut buf = Vec::new();
    let ab = [
        Check::In(0),
        Check::In(1),
        Check::Out(0),
        Check::Out(1),
        Check::Cap(0),
        Check::Cap(1),
        Check::Min(0),
        Check::Min(1),
        Check::Delta,
        Check::Abandon,
    ];
    each(&doms, |a| {
        x.v = [a[0], a[1]];
        x.w = [a[2], a[3]];
        x.v_out = a[4];
        x.fee = a[5];
        x.z = [a[6], a[7]];
        x.c_note = a[8];
        x.v_min = a[9];
        x.delta = if bal_free { a[10] } else { tpl::balance(a[0], a[1], a[2], a[3], a[4], a[5], Felt::ZERO) };
        if !ab.iter().all(|c| set_check(&mut x, *c, Some(removed))) {
            return false;
        }
        set_bal(&mut x, Some(removed));
        if !holds(&x, &mut buf, &all, Some(removed)) {
            return false;
        }
        let u = |v: Felt| v.as_u64() as u128;
        let p1 = u(a[0]) + u(a[1]) == u(a[2]) + u(a[3]) + u(a[4]) + u(a[5]) + u(x.delta);
        let p2 = (0..2).all(|j| {
            let w = x.w[j].as_u64();
            w == 0 || (x.v_min.as_u64() <= w && w <= x.c_note.as_u64())
        });
        let p3 = x.delta.as_u64() < x.v_min.as_u64();
        !(p1 && p2 && p3)
    })
}

/// Group C, maturity (P4) of input i: kind, idx, B_exit, B_dep, with okind.
fn flip_maturity(i: usize, removed: Tag) -> bool {
    let iu = i as u8;
    let all: BTreeSet<Tag> = all_tags().into_iter().collect();
    let idx_wide = matches!(removed, Tag::Dir(k, _) | Tag::IdxEnd(k) if k == iu)
        || matches!(tag_check(removed), Some(Check::Maturity(k)) | Some(Check::Deposit(k)) if k == iu);
    let doms = vec![
        if removed == Tag::Kind(iu) { wide_flag() } else { range(2) },
        with(fs(&[0, 1, 5, 7]), idx_wide, fs(&[8, 9, 15, 16, MODULUS - 1, MODULUS - 2])),
        fs(&[0, 1, 2, 6, 8, 15]),
        fs(&[0, 1, 2, 6, 8, 15]),
        if removed == Tag::Okind(iu) { wide_flag() } else { range(3) },
    ];
    let mut x = valid_base();
    let mut buf = Vec::new();
    each(&doms, |a| {
        x.kind[i] = a[0];
        x.b_exit = a[2];
        x.b_dep = a[3];
        x.okind[i] = a[4];
        // The time check of an address-bound or envelope input, made to hold (rb 0: t_exp = t_hi + 1).
        x.t_hi = f(5);
        x.t_exp[i] = f(6);
        if !set_idx(&mut x, i, a[1], Some(removed)) {
            return false;
        }
        let checks = [Check::Maturity(0), Check::Maturity(1), Check::Deposit(0), Check::Deposit(1), Check::Time(iu)];
        if !checks.iter().all(|c| set_check(&mut x, *c, Some(removed))) || !holds(&x, &mut buf, &all, Some(removed)) {
            return false;
        }
        let iv = a[1].as_u64();
        !(iv < a[2].as_u64() && (a[0].is_zero() || iv < a[3].as_u64()))
    })
}

/// Group C, time and authority (P5, P6) of input i: okind, rb, the slots, one felt of each digest.
fn flip_branches(i: usize, removed: Tag) -> bool {
    let iu = i as u8;
    let all: BTreeSet<Tag> = all_tags().into_iter().collect();
    let t_wide = matches!(tag_check(removed), Some(Check::Time(k)) if k == iu);
    let doms = vec![
        if removed == Tag::Okind(iu) { wide_flag() } else { range(3) },
        if removed == Tag::Rb(iu) { wide_flag() } else { range(3) },
        with(fs(&[0, 1, 5, 6, 7, 63]), t_wide, fs(&[MODULUS - 1])),
        fs(&[0, 5, 6, 7, 63]),
        fs(&[0, 5, 6, 7, 63]),
        range(2),
        range(2),
        range(2),
        range(2),
        range(2),
        range(2),
        if removed == Tag::Kind(iu) || removed == Tag::KindWithOkind(iu) { wide_flag() } else { vec![Felt::ZERO] },
    ];
    // The felt of the digests the removed constraint compares (felt 0 otherwise).
    let k = match removed {
        Tag::ClaimOrTakeBack(_, k) | Tag::RefundOrDraw(_, k) => k as usize,
        _ => 0,
    };
    let mut x = valid_base();
    let mut buf = Vec::new();
    each(&doms, |a| {
        x.okind[i] = a[0];
        x.rb[i] = a[1];
        x.t_exp[i] = a[2];
        x.t_lo = a[3];
        x.t_hi = a[4];
        x.pk[i][k] = a[5];
        x.t1[i][k] = a[6];
        x.pk_pub[k] = a[7];
        x.o_ref[i][k] = a[8];
        x.pk[i][4] = a[9];
        x.pk_pub[4] = a[10];
        x.kind[i] = a[11];
        let checks = [Check::Time(0), Check::Time(1), Check::Deposit(iu)];
        if !checks.iter().all(|c| set_check(&mut x, *c, Some(removed))) || !holds(&x, &mut buf, &all, Some(removed)) {
            return false;
        }
        let (o, r, t, tl, th) = (a[0].as_u64(), a[1].as_u64(), a[2].as_u64(), a[3].as_u64(), a[4].as_u64());
        let p5 = !(o != 0 && r == 0 && t <= th) && !(o != 0 && r == 1 && tl < t) && !(o != 0 && r == 2 && tl < t + G) && !(r == 2 && o != 2);
        let p6 = !(o == 2 && r != 1 && a[5] != a[6])
            && !(o == 1 && r == 1 && a[8] != a[6])
            && !(o == 2 && r == 1 && (a[8] != a[7] || a[9] != a[10]))
            && !(o == 1 && r == 0 && (a[5] != a[7] || a[9] != a[10]));
        !(p5 && p6)
    })
}

/// Whether removing `t` admits a counterexample, over the groups it touches.
fn admits(t: Tag) -> bool {
    flip_values(t) || (0..2).any(|i| flip_maturity(i, t) || flip_branches(i, t))
}

#[test]
fn every_satisfying_assignment_meets_the_properties() {
    let s = p1(None, false);
    assert!(!s.violation && s.satisfying > 0, "P1 {s:?}");
    println!("P1 integer balance: {} satisfying assignments, none violates it", s.satisfying);
    for j in 0..2 {
        let s = p2(j, None);
        assert!(!s.violation && s.satisfying > 0, "P2 output {j} {s:?}");
        println!("P2 output {}: {} satisfying assignments", j + 1, s.satisfying);
    }
    let s = p3(None);
    assert!(!s.violation && s.satisfying > 0, "P3 {s:?}");
    println!("P3 delta: {} satisfying assignments", s.satisfying);
    for i in 0..2 {
        for (name, s) in [("P4 maturity", p4(i, None)), ("P5 time", p5(i, None)), ("P6 authority", p6(i, None))] {
            assert!(!s.violation && s.satisfying > 0, "{name} input {i} {s:?}");
            println!("{name} input {}: {} satisfying assignments", i + 1, s.satisfying);
        }
    }
}

#[test]
fn every_constraint_removed_admits_a_counterexample_except_the_implied_and_the_hygiene_ones() {
    let tags = all_tags();
    let mut without = Vec::new();
    for t in &tags {
        let found = admits(*t);
        if !found {
            without.push(*t);
        }
        assert_eq!(!found, expected_without_counterexample(*t), "{t:?}: counterexample found = {found}");
    }
    println!(
        "{} constraints; {} admit a counterexample when removed; {} do not: {:?}",
        tags.len(),
        tags.len() - without.len(),
        without.len(),
        without
    );
    assert_eq!(without.len(), EXPECTED_WITHOUT_COUNTEREXAMPLE);
}

#[test]
fn the_base_assignment_satisfies_every_constraint_and_the_generator_sees_a_broken_one() {
    let x = valid_base();
    let all: BTreeSet<Tag> = all_tags().into_iter().collect();
    let mut buf = Vec::new();
    assert!(holds(&x, &mut buf, &all, None));
    let mut y = x.clone();
    y.w[0] = f(3); // z1 = 1 with a non-zero output
    assert!(!holds(&y, &mut buf, &all, None));
}
