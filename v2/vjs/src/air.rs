//! The VJS AIR on the compact-v2 proof: [`VjsAir`] implements `AirV2`
//! (phase 2: q at z from the out-of-domain frame) and, with feature `prover`,
//! `AirProver` (q on the LDE domain). Both evaluate `constraints::composition`,
//! so they compute one polynomial (`tests/equivalence.rs` holds them equal at
//! points of the LDE domain for random traces).
//!
//! The AIR is laid out for profile V61 (lane ext4, 2026-11-03: the shape of
//! V48 over F_p^4 with q = 61). It uses exactly the witness rows V61 allows,
//! 3,844, and leaves the 252 mask rows V61 asks. Profiles V48 and V36 of
//! F_p^3 were removed; the constraints did not move.

use core::marker::PhantomData;

use crate::constraints::{self, Ctx, NUM_CONSTRAINTS};
use crate::fe::Fe;
use crate::layout::*;
use crate::native::pi;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::params::{ProfileV61, CIRCUIT_VJS};
use p01_compact_v2::shape::Shape;
use p01_compact_v2::Error;
use p01_compact_v2::{Ext, Felt};

/// The VJS AIR for shape `S` (profile V61).
pub struct VjsAir<S: Shape>(PhantomData<S>);

pub type VjsAirV61 = VjsAir<ProfileV61>;

// The witness fills exactly what V61 allows: 4,096 rows minus 4q + 2e = 252.
const _: () = assert!(WITNESS_ROWS == ProfileV61::MAX_WITNESS_ROWS);

impl<S: Shape> VjsAir<S> {
    /// The shape takes this AIR: its columns, public inputs, trace length,
    /// composition coefficients and mask rows (A4b).
    pub const FITS: () = assert!(
        S::CONSTRAINED_COLUMNS == W_C
            && S::PI_FELTS == pi::COUNT
            && S::TRACE_LEN == TRACE_ROWS
            && S::NUM_COMPOSITION_COEFFS >= NUM_CONSTRAINTS
            && WITNESS_ROWS <= S::MAX_WITNESS_ROWS,
        "a shape that cannot hold the VJS AIR"
    );
}

/// g, the generator of the trace domain (order 4,096), as the shapes derive it.
pub fn trace_generator() -> Felt {
    ProfileV61::OMEGA_TRACE
}

/// The 32 row indicators I_r at a point x off the trace domain:
/// I_r(x) = (x^n - 1) / (32 (g^(-128 r) x^128 - 1)).
#[cfg_attr(target_os = "solana", inline(never))]
pub fn row_indicators<F: Fe + PartialEq>(x: F, g: Felt, inv: impl Fn(&mut [F; SLOT_ROWS]) -> bool) -> Option<[F; SLOT_ROWS]> {
    let mut y = x;
    for _ in 0..7 {
        y = y * y; // x^128
    }
    let mut xn = y;
    for _ in 0..5 {
        xn = xn * xn; // x^4096
    }
    let g128_inv = g.exp(128).inv()?;
    let mut w = Felt::ONE;
    let mut den = [F::zero(); SLOT_ROWS];
    for d in den.iter_mut() {
        *d = F::cst(32) * (F::felt(w) * y - F::one());
        w *= g128_inv;
    }
    if !inv(&mut den) {
        return None;
    }
    let num = xn - F::one();
    Some(den.map(|d| num * d))
}

/// Montgomery's batch inversion in place, over any Fe with a scalar inverse.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn batch_inv_in_place<F: Fe + PartialEq, const N: usize>(v: &mut [F; N], inv1: impl Fn(F) -> Option<F>) -> bool {
    let mut prefix = [F::one(); N];
    let mut acc = F::one();
    for i in 0..N {
        if v[i] == F::zero() {
            return false;
        }
        prefix[i] = acc;
        acc = acc * v[i];
    }
    let mut inv = match inv1(acc) {
        Some(i) => i,
        None => return false,
    };
    for i in (0..N).rev() {
        let vi = v[i];
        v[i] = inv * prefix[i];
        inv = inv * vi;
    }
    true
}

/// A field type with an inverse, for the phase-2 context (Ext on the
/// verifier; a counting wrapper in `examples/vjs_timing.rs`).
pub trait Invert: Fe + PartialEq {
    fn invert(self) -> Option<Self>;
    fn pow(self, e: u64) -> Self {
        let (mut acc, mut b, mut e) = (Self::one(), self, e);
        while e > 0 {
            if e & 1 == 1 {
                acc = acc * b;
            }
            b = b * b;
            e >>= 1;
        }
        acc
    }
}

impl Invert for Ext {
    fn invert(self) -> Option<Self> {
        self.inv()
    }
}

impl Invert for Felt {
    fn invert(self) -> Option<Self> {
        self.inv()
    }
}

/// The public context of the composition at the out-of-domain point z.
pub fn ctx_at_z(z: Ext, g: Felt) -> Result<Ctx<Ext>, Error> {
    ctx_at(z, g)
}

/// [`ctx_at_z`] for any [`Invert`] type.
pub fn ctx_at<F: Invert>(z: F, g: Felt) -> Result<Ctx<F>, Error> {
    let mut c = Ctx::zero();
    ctx_into(z, g, &mut c)?;
    Ok(c)
}

/// [`ctx_at`] into an existing context (no copy of the whole context through
/// the stack: SBF frames are 4 KB).
#[cfg_attr(target_os = "solana", inline(never))]
pub fn ctx_into<F: Invert>(z: F, g: Felt, out: &mut Ctx<F>) -> Result<(), Error> {
    periodic_into(z, g, &mut out.per)?;
    out.zt_inv = zt_inv_at(z, g)?;
    ev_inv_into(z, g, &mut out.ev_inv)?;
    reset_into(z, g, &mut out.reset);
    Ok(())
}

/// 1/Z_T at z: prod_{i >= W - 1} (z - g^i) / (z^n - 1).
///
/// The product runs two factors at a time, (z - u)(z - v) = z^2 - (u + v)·z
/// + u·v with u + v and u·v in the base field, so a pair costs one product by
/// a base element and one full product instead of two full products (lane
/// ext4: 253 factors at V61). The value is the factor-by-factor product's
/// (`zt_inv_at_by_factors`, which the tests hold it to).
#[cfg_attr(target_os = "solana", inline(never))]
pub fn zt_inv_at<F: Invert>(z: F, g: Felt) -> Result<F, Error> {
    let zn1 = z.pow(TRACE_ROWS as u64) - F::one();
    let z2 = z * z;
    let mut excl = F::one();
    // Pair k holds rows u = g^(W - 1 + 2k) and v = u·g: s = u + v = u(1 + g)
    // and p = u·v = u^2·g, so s steps by g^2 and p by g^4 from pair to pair.
    let u0 = g.exp((WITNESS_ROWS - 1) as u64);
    let (g2, g4) = (g * g, g * g * g * g);
    let mut s = u0 * (Felt::ONE + g);
    let mut p = u0 * u0 * g;
    for _ in 0..EXCLUDED_ROWS / 2 {
        excl = excl * (z2 - z * F::felt(s) + F::felt(p));
        s *= g2;
        p *= g4;
    }
    if EXCLUDED_ROWS % 2 == 1 {
        // the last row, n - 1: g^(n - 1) = g^-1
        excl = excl * (z - F::felt(g.exp((TRACE_ROWS - 1) as u64)));
    }
    Ok(excl * zn1.invert().ok_or(Error::Air)?)
}

/// The rows Z_T leaves out, W - 1..n (253 at V61).
const EXCLUDED_ROWS: usize = TRACE_ROWS - (WITNESS_ROWS - 1);

/// [`zt_inv_at`] one factor at a time, as written before lane ext4: the
/// reference the tests hold the paired product to.
pub fn zt_inv_at_by_factors<F: Invert>(z: F, g: Felt) -> Result<F, Error> {
    let zn1 = z.pow(TRACE_ROWS as u64) - F::one();
    let mut excl = F::one();
    let mut gi = g.exp((WITNESS_ROWS - 1) as u64);
    for _ in WITNESS_ROWS - 1..TRACE_ROWS {
        excl = excl * (z - F::felt(gi));
        gi *= g;
    }
    Ok(excl * zn1.invert().ok_or(Error::Air)?)
}

/// g^(2^k), k < 12: a power g^r with r < n = 4,096 (every event row and every
/// link row) is one multiply per set bit of r instead of a square-and-multiply
/// (lane ext4: 91 such powers in phase 2).
pub struct GPow([Felt; 12]);

const _: () = assert!(TRACE_ROWS == 1 << 12);

impl GPow {
    pub fn new(g: Felt) -> Self {
        let mut t = [Felt::ONE; 12];
        let mut x = g;
        for v in t.iter_mut() {
            *v = x;
            x = x.square();
        }
        GPow(t)
    }

    /// g^r, r < 4,096.
    pub fn pow(&self, r: usize) -> Felt {
        assert!(r < TRACE_ROWS);
        let mut acc = Felt::ONE;
        for (k, t) in self.0.iter().enumerate() {
            if (r >> k) & 1 == 1 {
                acc = acc.mul(*t);
            }
        }
        acc
    }
}

/// 1 / (z - g^(r_e)) for each event row.
pub fn ev_inv_into<F: Invert>(z: F, g: Felt, out: &mut [F; NUM_EVENT_ROWS]) -> Result<(), Error> {
    ev_inv_range_into(z, g, out, 0, NUM_EVENT_ROWS)
}

/// 1 / (z - g^(r_e)) for the event rows `first..end` only, the entries a
/// phase-2 part reads (the others are left as they are). One batch
/// inversion over the range.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn ev_inv_range_into<F: Invert>(z: F, g: Felt, out: &mut [F; NUM_EVENT_ROWS], first: usize, end: usize) -> Result<(), Error> {
    if first >= end || end > NUM_EVENT_ROWS {
        return Err(Error::Air);
    }
    let gp = GPow::new(g);
    for e in first..end {
        out[e] = z - F::felt(gp.pow(EVENT_ROWS[e]));
    }
    if !batch_inv_slice(&mut out[first..end], |v: F| v.invert()) {
        return Err(Error::Air);
    }
    Ok(())
}

/// [`batch_inv_in_place`] on a slice of at most NUM_EVENT_ROWS values.
fn batch_inv_slice<F: Fe + PartialEq>(v: &mut [F], inv1: impl Fn(F) -> Option<F>) -> bool {
    let mut prefix = [F::one(); NUM_EVENT_ROWS];
    if v.len() > NUM_EVENT_ROWS {
        return false;
    }
    let mut acc = F::one();
    for i in 0..v.len() {
        if v[i] == F::zero() {
            return false;
        }
        prefix[i] = acc;
        acc = acc * v[i];
    }
    let mut inv = match inv1(acc) {
        Some(i) => i,
        None => return false,
    };
    for i in (0..v.len()).rev() {
        let vi = v[i];
        v[i] = inv * prefix[i];
        inv = inv * vi;
    }
    true
}

/// The product of (z - g^r) over the reset links of each carry group.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn reset_into<F: Invert>(z: F, g: Felt, out: &mut [F; CARRY_GROUPS.len()]) {
    let gp = GPow::new(g);
    for (k, r) in out.iter_mut().enumerate() {
        let mut prod = F::one();
        for &s in CARRY_GROUPS[k].resets {
            prod = prod * (z - F::felt(gp.pow(link_row(s))));
        }
        *r = prod;
    }
}

/// Phase 2 split across transactions: the sum of the parts is
/// `VjsAir::quotient_at_z`. Part 0: the transition constraints over Z_T
/// (periodic columns, resets, 1/Z_T); part k >= 1: the event rows
/// `PHASE2_EVENT_BOUNDS[k - 1]..PHASE2_EVENT_BOUNDS[k]`.
/// Bounds set by measured CU (lane ext4, 2026-11-04, the verifier's cu_v2
/// suite, log 26-measure-cu_v2.txt of the frontier run): the worst flow's
/// part transactions take 942,137 / 735,860 / 767,384 / 618,607 CU against
/// the margin cap 1,399,850 / 1.46 = 958,801. Part 0 alone is near the cap.
/// Two event parts would carry the three's 2,121,851 CU less one part's fixed
/// work (digest, replay and OOD: 140,647 CU measured), so one of them would
/// take at least 990,602: 4 parts is the least count at this cost.
pub const PHASE2_EVENT_BOUNDS: [usize; PHASE2_PARTS] = [0, 16, 32, 48];
pub const PHASE2_PARTS: usize = 4;
const _: () = {
    assert!(PHASE2_EVENT_BOUNDS[0] == 0 && PHASE2_EVENT_BOUNDS[PHASE2_PARTS - 1] == NUM_EVENT_ROWS);
    let mut k = 1;
    while k < PHASE2_PARTS {
        assert!(PHASE2_EVENT_BOUNDS[k - 1] < PHASE2_EVENT_BOUNDS[k]);
        k += 1;
    }
};

/// Part `part` (< PHASE2_PARTS) of q(z) for the frame (cur, nxt) at z.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn quotient_part_at_z(
    part: usize,
    z: Ext,
    g: Felt,
    cur: &[Ext; W_C],
    nxt: &[Ext; W_C],
    alphas: &[Ext],
    pi: &[Felt],
) -> Result<Ext, Error> {
    if pi.len() < pi::COUNT {
        return Err(Error::PublicInputs);
    }
    let mut ctx = Ctx::zero();
    match part {
        0 => {
            periodic_into(z, g, &mut ctx.per)?;
            reset_into(z, g, &mut ctx.reset);
            ctx.zt_inv = zt_inv_at(z, g)?;
            Ok(constraints::composition_transitions(&ctx, cur, nxt, alphas))
        }
        k if k < PHASE2_PARTS => {
            let (a, b) = (PHASE2_EVENT_BOUNDS[k - 1], PHASE2_EVENT_BOUNDS[k]);
            ev_inv_range_into(z, g, &mut ctx.ev_inv, a, b)?;
            Ok(events_at_z(&ctx, cur, nxt, alphas, pi, a, b))
        }
        _ => Err(Error::Air),
    }
}

/// The periodic columns at z (the row indicators, then their combination).
#[cfg_attr(target_os = "solana", inline(never))]
pub fn periodic_into<F: Invert>(z: F, g: Felt, out: &mut constraints::Periodic<F>) -> Result<(), Error> {
    let ind = row_indicators_at(z, g).ok_or(Error::Air)?;
    *out = constraints::periodic_from_indicators(&ind);
    Ok(())
}

/// [`row_indicators`] at the out-of-domain point, the same 32 values with
/// fewer products (lane ext4; the tests hold it to [`row_indicators`]):
/// g^-128 as g^(n - 128), with no inversion; each denominator 32·(w·y - 1)
/// as (32w)·y - 32, one product by a base element; and the numerator x^n - 1
/// folded into the batch's one inversion, so every I_r comes out of the
/// batch with no product after it.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn row_indicators_at<F: Invert>(x: F, g: Felt) -> Option<[F; SLOT_ROWS]> {
    let mut y = x;
    for _ in 0..7 {
        y = y * y; // x^128
    }
    let mut xn = y;
    for _ in 0..5 {
        xn = xn * xn; // x^4096
    }
    let step = g.exp((TRACE_ROWS - 128) as u64); // g^-128
    let mut c = Felt::from_u64_reduced(32);
    let mut den = [F::zero(); SLOT_ROWS];
    for d in den.iter_mut() {
        *d = F::felt(c) * y - F::cst(32);
        c *= step;
    }
    let num = xn - F::one();
    if !batch_inv_scaled(&mut den, num, |v: F| v.invert()) {
        return None;
    }
    Some(den)
}

/// scale / v_i for every i, from one inversion (Montgomery's trick with the
/// scale applied to the inverse of the product). False if a v_i is zero.
fn batch_inv_scaled<F: Fe + PartialEq, const N: usize>(v: &mut [F; N], scale: F, inv1: impl Fn(F) -> Option<F>) -> bool {
    let mut prefix = [F::one(); N];
    let mut acc = F::one();
    for i in 0..N {
        if v[i] == F::zero() {
            return false;
        }
        prefix[i] = acc;
        acc = acc * v[i];
    }
    let mut inv = match inv1(acc) {
        Some(i) => i * scale,
        None => return false,
    };
    for i in (0..N).rev() {
        let vi = v[i];
        v[i] = inv * prefix[i];
        inv = inv * vi;
    }
    true
}

impl<S: Shape> AirV2 for VjsAir<S> {
    type Shape = S;
    const CIRCUIT_ID: u16 = CIRCUIT_VJS;
    const NUM_PUBLIC_INPUTS: usize = pi::COUNT;
    const NUM_CONSTRAINTS: usize = NUM_CONSTRAINTS;

    fn quotient_at_z(z: Ext, cur: &S::Cols, next: &S::Cols, alphas: &S::Alphas, pi: &S::PiFelts) -> Result<Ext, Error> {
        let () = Self::FITS;
        // Borrowed in place (no copy): SBF stack frames are 4 KB.
        let cur = <&[Ext; W_C]>::try_from(&cur.as_ref()[..W_C]).map_err(|_| Error::Air)?;
        let nxt = <&[Ext; W_C]>::try_from(&next.as_ref()[..W_C]).map_err(|_| Error::Air)?;
        quotient_at_z_cols(z, S::OMEGA_TRACE, cur, nxt, alphas.as_ref(), pi.as_ref())
    }
}

/// `constraints::composition` at z, written as its own two terms
/// (`composition` is `composition_transitions` plus `composition_events` over
/// every event row): the public inputs lifted to F_p^4 (1,280 bytes) live in
/// the frame of [`events_at_z`], not next to the context (2,528 bytes), so no
/// SBF frame passes 4 KB (lane ext4).
#[cfg_attr(target_os = "solana", inline(never))]
fn quotient_at_z_cols(z: Ext, g: Felt, cur: &[Ext; W_C], nxt: &[Ext; W_C], alphas: &[Ext], pi: &[Felt]) -> Result<Ext, Error> {
    let mut ctx = Ctx::zero();
    ctx_into(z, g, &mut ctx)?;
    Ok(constraints::composition_transitions(&ctx, cur, nxt, alphas) + events_at_z(&ctx, cur, nxt, alphas, pi, 0, NUM_EVENT_ROWS))
}

/// `constraints::composition_events` over the event rows `first..end` at z,
/// with the public inputs lifted to F_p^4 in this frame.
#[cfg_attr(target_os = "solana", inline(never))]
fn events_at_z(ctx: &Ctx<Ext>, cur: &[Ext; W_C], nxt: &[Ext; W_C], alphas: &[Ext], pi: &[Felt], first: usize, end: usize) -> Ext {
    let p: [Ext; pi::COUNT] = core::array::from_fn(|k| Ext::from_base(pi[k]));
    constraints::composition_events(ctx, cur, nxt, &p, alphas, first, end)
}

#[cfg(feature = "prover")]
mod prover_half {
    use super::*;
    use alloc::vec;
    use alloc::vec::Vec;
    use constraints::{eval_form, events, transition_values, Form, CHANNELS, C_EVENT, NUM_TRANSITION};
    use p01_compact_v2::domain::SHIFT;
    use p01_compact_v2::ntt::{self, WideSum as Wide};
    use p01_compact_v2::params::EXT_DEGREE;
    use p01_compact_v2::prover::{AirProver, Trace, TraceLde};

    /// The events of every event row, flattened once per proof in
    /// `constraints::events` order: (event row, channel, form).
    fn event_table() -> Vec<(usize, usize, Form)> {
        let mut t = Vec::new();
        for e in 0..NUM_EVENT_ROWS {
            events(e, |ch, form| t.push((e, ch, form)));
        }
        t
    }

    /// The event terms grouped by (channel, form), in order of first
    /// appearance: for each pair, its channel, its form and the range of its
    /// event rows in the second vector (a row appears as often as the pair
    /// appears at it). On V61 the 959 terms are 227 pairs [M, lane prover log
    /// 25-form-count].
    fn event_groups() -> (Vec<(usize, Form, usize, usize)>, Vec<usize>) {
        let mut keys: Vec<(usize, Form)> = Vec::new();
        let mut members: Vec<Vec<usize>> = Vec::new();
        for (e, ch, form) in event_table() {
            match keys.iter().position(|&(c, f)| c == ch && f == form) {
                Some(i) => members[i].push(e),
                None => {
                    keys.push((ch, form));
                    members.push(vec![e]);
                }
            }
        }
        let mut groups = Vec::with_capacity(keys.len());
        let mut rows = Vec::new();
        for ((ch, form), m) in keys.into_iter().zip(members) {
            groups.push((ch, form, rows.len(), m.len()));
            rows.extend(m);
        }
        (groups, rows)
    }

    impl<S: Shape> AirProver for VjsAir<S> {
        const WITNESS_ROWS: usize = WITNESS_ROWS;

        /// The row check (founder decision D21): `trace::check_rows`, every
        /// transition on rows 0..W - 1 and every event of each event row,
        /// with the statement's public inputs, stopping at the first
        /// constraint that fails.
        fn rows_hold(trace: &Trace, pi: &S::PiFelts) -> bool {
            let () = Self::FITS;
            let p: [Felt; pi::COUNT] = core::array::from_fn(|k| pi.as_ref()[k]);
            crate::trace::check_rows(&trace.columns, &p, |_| false)
        }

        /// `constraints::composition` at every point of the view (D_q in
        /// `prove`, founder decision D21; all of D0 in some tests), computed
        /// as the same field sum in another order (lane prover, decision D13;
        /// the proof bytes are held to those of 516b914e by `tests/prover_bytes.rs`):
        ///
        ///   q(x) = zt_inv·sum_t alpha_t C_t + sum_e ev_inv_e·sum_ch alpha_ch F_(e,ch)
        ///        = zt_inv·sum_t alpha_t C_t + sum_ch alpha_ch·(sum_e ev_inv_e F_(e,ch)),
        ///
        /// so every event term is one base-field product (the inner sum per
        /// channel) instead of an extension-by-base product, and each of the 4
        /// coordinates of the alpha sums is reduced once (`ntt::WideSum`). One
        /// form F serves a channel at several event rows, so the inner sum is
        /// taken per (channel, form) pair as F·(sum of ev_inv_e over its rows):
        /// one evaluation of F per pair instead of one per row. The event
        /// denominators come from one table: the view's N points are x_p =
        /// 7·w^p with w of order N, g = w^B (B = N / n), and
        ///
        ///   1 / (x_p - g^r) = g^(-r) / (x_((p - B r) mod N) - 1),
        ///
        /// so one batch inversion of the N values x_j - 1 serves the 48
        /// event rows (one product per row and point). Field arithmetic is
        /// exact, so every value equals the one `constraints::composition`
        /// gives (`tests/equivalence.rs` holds the two at points of D0, and
        /// `tests/composition_domain.rs` the view on D_q to the one on D0).
        fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &S::Alphas, pi: &S::PiFelts) -> Vec<Ext> {
            let () = Self::FITS;
            let g = S::OMEGA_TRACE;
            let xs = lde.points();
            // N, a power of two from n to |D0| (`TraceLde::new`).
            let n = xs.len();
            let alphas = alphas.as_ref();
            let p: [Felt; pi::COUNT] = core::array::from_fn(|k| pi.as_ref()[k]);
            // The period-32 columns repeat every N / 128 points (x^128 has that order).
            let period = n / 128;
            let per_table: Vec<constraints::Periodic<Felt>> = (0..period)
                .map(|q| {
                    let ind = row_indicators(xs[q], g, |d| batch_inv_in_place(d, |v: Felt| v.inv()))
                        .expect("the coset misses the trace domain");
                    constraints::periodic_from_indicators(&ind)
                })
                .collect();
            // 1/Z_T = P(x)/(x^n - 1), P = prod_{i >= W - 1} (X - g^i), evaluated at the view's points.
            let mut pex = vec![Felt::ONE];
            let mut gi = g.exp((WITNESS_ROWS - 1) as u64);
            for _ in WITNESS_ROWS - 1..TRACE_ROWS {
                let mut nx = vec![Felt::ZERO; pex.len() + 1];
                for (k, &c) in pex.iter().enumerate() {
                    nx[k + 1] += c;
                    nx[k] -= c * gi;
                }
                pex = nx;
                gi *= g;
            }
            let pex_lde = ntt::coset_evaluate(&pex, n.trailing_zeros(), SHIFT);
            // x^n repeats every B = N / n points (32 on D0, 8 on D_q).
            let blowup = n / TRACE_ROWS;
            let zn: Vec<Felt> = (0..blowup).map(|q| xs[q].exp(TRACE_ROWS as u64) - Felt::ONE).collect();
            let zn_inv = ntt::batch_inverse(&zn).expect("x^n != 1 on the coset");
            // The event denominators: u_j = 1 / (x_j - 1), and per event row
            // the scale g^(-r_e) and the index shift B·r_e.
            let xm1: Vec<Felt> = xs.iter().map(|&x| x - Felt::ONE).collect();
            let u = ntt::batch_inverse(&xm1).expect("1 is not on the coset 7·<omega>");
            drop(xm1);
            let ev_scale: [Felt; NUM_EVENT_ROWS] =
                core::array::from_fn(|e| g.exp(EVENT_ROWS[e] as u64).inv().expect("a root of unity is non-zero"));
            let ev_shift: [usize; NUM_EVENT_ROWS] = core::array::from_fn(|e| (blowup * EVENT_ROWS[e]) % n);
            let reset_pts: Vec<Vec<Felt>> =
                CARRY_GROUPS.iter().map(|grp| grp.resets.iter().map(|&s| g.exp(link_row(s) as u64)).collect()).collect();
            let (groups, group_rows) = event_groups();
            // The base-field coordinates of the alphas, transitions then channels.
            let alpha_t: [[Felt; NUM_TRANSITION]; EXT_DEGREE] =
                core::array::from_fn(|k| core::array::from_fn(|id| alphas[id].coeffs()[k]));
            let alpha_e: [[Felt; CHANNELS]; EXT_DEGREE] =
                core::array::from_fn(|k| core::array::from_fn(|ch| alphas[C_EVENT + ch].coeffs()[k]));
            let mut out = Vec::with_capacity(n);
            let mut cur = [Felt::ZERO; W_C];
            let mut nxt = [Felt::ZERO; W_C];
            p01_compact_v2::par_for!(grain 64; [cur, nxt] out; for pt in 0..n {
                let x = xs[pt];
                for c in 0..W_C {
                    cur[c] = lde.cur(c, pt);
                    nxt[c] = lde.next(c, pt);
                }
                let ev_inv: [Felt; NUM_EVENT_ROWS] =
                    core::array::from_fn(|e| ntt::mul(ev_scale[e], u[(pt + n - ev_shift[e]) & (n - 1)]));
                let reset = core::array::from_fn(|k| {
                    let mut prod = Felt::ONE;
                    for &r in &reset_pts[k] {
                        prod = ntt::mul(prod, x - r);
                    }
                    prod
                });
                let zt_inv = ntt::mul(pex_lde[pt], zn_inv[pt & (blowup - 1)]);
                let tv = transition_values(&per_table[pt & (period - 1)], &reset, &cur, &nxt);
                let mut ev = [Wide::ZERO; CHANNELS];
                for &(ch, form, start, len) in groups.iter() {
                    let rows = &group_rows[start..start + len];
                    let s = if let [e] = rows {
                        ev_inv[*e]
                    } else {
                        // At most 48 canonical felts: the u128 sum cannot overflow.
                        Felt::from_u128_reduced(rows.iter().map(|&e| ev_inv[e].as_u64() as u128).sum())
                    };
                    ev[ch].add_prod(s, eval_form(form, &cur, &nxt, &p));
                }
                let ev: [Felt; CHANNELS] = ev.map(Wide::reduce);
                let q: [Felt; EXT_DEGREE] = core::array::from_fn(|k| {
                    let mut t = Wide::ZERO;
                    for (a, c) in alpha_t[k].iter().zip(tv.iter()) {
                        t.add_prod(*a, *c);
                    }
                    let mut acc = Wide::ZERO;
                    acc.add_prod(t.reduce(), zt_inv);
                    for (a, f) in alpha_e[k].iter().zip(ev.iter()) {
                        acc.add_prod(*a, *f);
                    }
                    acc.reduce()
                });
                out.push(Ext::new(q[0], q[1], q[2], q[3]));
            });
            out
        }
    }
}
