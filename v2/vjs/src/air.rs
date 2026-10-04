//! The VJS AIR on the compact-v2 proof: [`VjsAir`] implements `AirV2`
//! (phase 2: q at z from the out-of-domain frame) and, with feature `prover`,
//! `AirProver` (q on the LDE domain). Both evaluate `constraints::composition`,
//! so they compute one polynomial (`tests/equivalence.rs` holds them equal at
//! points of the LDE domain for random traces).
//!
//! The AIR is laid out for profile V48 and runs unchanged on the V36 fallback
//! (founder decision D-V19): same n, w_c, public inputs and witness rows; V36
//! asks 150 mask rows and leaves 198 here.

use core::marker::PhantomData;

use crate::constraints::{self, Ctx, NUM_CONSTRAINTS};
use crate::fe::Fe;
use crate::layout::*;
use crate::native::pi;
use p01_compact_v2::air::AirV2;
use p01_compact_v2::params::{ProfileV36, ProfileV48, CIRCUIT_VJS};
use p01_compact_v2::shape::Shape;
use p01_compact_v2::Error;
use p01_ext3::{Ext3, Felt};

/// The VJS AIR for shape `S` (profile V48, or its fallback V36).
pub struct VjsAir<S: Shape>(PhantomData<S>);

pub type VjsAirV48 = VjsAir<ProfileV48>;
pub type VjsAirV36 = VjsAir<ProfileV36>;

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
    ProfileV48::OMEGA_TRACE
}

const _: () = assert!(ProfileV48::OMEGA_TRACE.as_u64() == ProfileV36::OMEGA_TRACE.as_u64());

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

/// A field type with an inverse, for the phase-2 context (Ext3 on the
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

impl Invert for Ext3 {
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
pub fn ctx_at_z(z: Ext3, g: Felt) -> Result<Ctx<Ext3>, Error> {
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
#[cfg_attr(target_os = "solana", inline(never))]
pub fn zt_inv_at<F: Invert>(z: F, g: Felt) -> Result<F, Error> {
    let zn1 = z.pow(TRACE_ROWS as u64) - F::one();
    let mut excl = F::one();
    let mut gi = g.exp((WITNESS_ROWS - 1) as u64);
    for _ in WITNESS_ROWS - 1..TRACE_ROWS {
        excl = excl * (z - F::felt(gi));
        gi *= g;
    }
    Ok(excl * zn1.invert().ok_or(Error::Air)?)
}

/// 1 / (z - g^(r_e)) for each event row.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn ev_inv_into<F: Invert>(z: F, g: Felt, out: &mut [F; NUM_EVENT_ROWS]) -> Result<(), Error> {
    let inv1 = |v: F| v.invert();
    for (e, v) in out.iter_mut().enumerate() {
        *v = z - F::felt(g.exp(EVENT_ROWS[e] as u64));
    }
    if !batch_inv_in_place(out, inv1) {
        return Err(Error::Air);
    }
    Ok(())
}

/// The product of (z - g^r) over the reset links of each carry group.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn reset_into<F: Invert>(z: F, g: Felt, out: &mut [F; CARRY_GROUPS.len()]) {
    for (k, r) in out.iter_mut().enumerate() {
        let mut prod = F::one();
        for &s in CARRY_GROUPS[k].resets {
            prod = prod * (z - F::felt(g.exp(link_row(s) as u64)));
        }
        *r = prod;
    }
}

/// Phase 2 split across transactions (the AIR identity at z measured at
/// 1,854,859 CU on SBF for V48, over the 1,399,850 CU a program gets per
/// transaction): the sum of the parts is `VjsAir::quotient_at_z`.
/// Part 0: the transition constraints over Z_T (periodic columns, resets,
/// 1/Z_T); parts 1 and 2: the event rows 0..PHASE2_EVENT_SPLIT and
/// PHASE2_EVENT_SPLIT..48.
pub const PHASE2_PARTS: usize = 3;
pub const PHASE2_EVENT_SPLIT: usize = 24;

/// Part `part` (< PHASE2_PARTS) of q(z) for the frame (cur, nxt) at z.
#[cfg_attr(target_os = "solana", inline(never))]
pub fn quotient_part_at_z(
    part: usize,
    z: Ext3,
    g: Felt,
    cur: &[Ext3; W_C],
    nxt: &[Ext3; W_C],
    alphas: &[Ext3],
    pi: &[Felt],
) -> Result<Ext3, Error> {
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
        1 | 2 => {
            ev_inv_into(z, g, &mut ctx.ev_inv)?;
            let p: [Ext3; pi::COUNT] = core::array::from_fn(|k| Ext3::from_base(pi[k]));
            let (a, b) = if part == 1 { (0, PHASE2_EVENT_SPLIT) } else { (PHASE2_EVENT_SPLIT, NUM_EVENT_ROWS) };
            Ok(constraints::composition_events(&ctx, cur, nxt, &p, alphas, a, b))
        }
        _ => Err(Error::Air),
    }
}

/// The periodic columns at z (the row indicators, then their combination).
#[cfg_attr(target_os = "solana", inline(never))]
pub fn periodic_into<F: Invert>(z: F, g: Felt, out: &mut constraints::Periodic<F>) -> Result<(), Error> {
    let inv1 = |v: F| v.invert();
    let ind = row_indicators(z, g, |d| batch_inv_in_place(d, inv1)).ok_or(Error::Air)?;
    *out = constraints::periodic_from_indicators(&ind);
    Ok(())
}

impl<S: Shape> AirV2 for VjsAir<S> {
    type Shape = S;
    const CIRCUIT_ID: u16 = CIRCUIT_VJS;
    const NUM_PUBLIC_INPUTS: usize = pi::COUNT;
    const NUM_CONSTRAINTS: usize = NUM_CONSTRAINTS;

    fn quotient_at_z(z: Ext3, cur: &S::Cols, next: &S::Cols, alphas: &S::Alphas, pi: &S::PiFelts) -> Result<Ext3, Error> {
        let () = Self::FITS;
        // Borrowed in place (no copy): SBF stack frames are 4 KB.
        let cur = <&[Ext3; W_C]>::try_from(&cur.as_ref()[..W_C]).map_err(|_| Error::Air)?;
        let nxt = <&[Ext3; W_C]>::try_from(&next.as_ref()[..W_C]).map_err(|_| Error::Air)?;
        quotient_at_z_cols(z, S::OMEGA_TRACE, cur, nxt, alphas.as_ref(), pi.as_ref())
    }
}

#[cfg_attr(target_os = "solana", inline(never))]
fn quotient_at_z_cols(z: Ext3, g: Felt, cur: &[Ext3; W_C], nxt: &[Ext3; W_C], alphas: &[Ext3], pi: &[Felt]) -> Result<Ext3, Error> {
    let mut ctx = Ctx::zero();
    ctx_into(z, g, &mut ctx)?;
    let p: [Ext3; pi::COUNT] = core::array::from_fn(|k| Ext3::from_base(pi[k]));
    Ok(constraints::composition(&ctx, cur, nxt, &p, alphas))
}

#[cfg(feature = "prover")]
mod prover_half {
    use super::*;
    use alloc::vec;
    use alloc::vec::Vec;
    use p01_compact_v2::domain::SHIFT;
    use p01_compact_v2::ntt;
    use p01_compact_v2::prover::{AirProver, TraceLde};

    /// Points of the LDE domain processed together (one batch inversion of the
    /// event denominators per block).
    const BLOCK: usize = 2_048;

    impl<S: Shape> AirProver for VjsAir<S> {
        const WITNESS_ROWS: usize = WITNESS_ROWS;

        fn composition_on_lde(lde: &TraceLde<'_, S>, alphas: &S::Alphas, pi: &S::PiFelts) -> Vec<Ext3> {
            let () = Self::FITS;
            let g = S::OMEGA_TRACE;
            let xs = lde.points();
            let n = S::LDE_SIZE;
            let alphas = alphas.as_ref();
            let p: [Felt; pi::COUNT] = core::array::from_fn(|k| pi.as_ref()[k]);
            // The period-32 columns repeat every |D0| / 128 points (x^128 has that order).
            let period = n / 128;
            let per_table: Vec<constraints::Periodic<Felt>> = (0..period)
                .map(|q| {
                    let ind = row_indicators(xs[q], g, |d| batch_inv_in_place(d, |v: Felt| v.inv()))
                        .expect("the coset misses the trace domain");
                    constraints::periodic_from_indicators(&ind)
                })
                .collect();
            // 1/Z_T = P(x)/(x^n - 1), P = prod_{i >= W - 1} (X - g^i), evaluated on D0.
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
            let pex_lde = ntt::coset_evaluate(&pex, S::LDE_LOG2, SHIFT);
            let zn: Vec<Felt> = (0..32).map(|q| xs[q].exp(TRACE_ROWS as u64) - Felt::ONE).collect();
            let zn_inv = ntt::batch_inverse(&zn).expect("x^n != 1 on the coset");
            let ev_pts: [Felt; NUM_EVENT_ROWS] = core::array::from_fn(|e| g.exp(EVENT_ROWS[e] as u64));
            let reset_pts: Vec<Vec<Felt>> =
                CARRY_GROUPS.iter().map(|grp| grp.resets.iter().map(|&s| g.exp(link_row(s) as u64)).collect()).collect();
            let mut out = Vec::with_capacity(n);
            let mut inv_block = vec![Felt::ZERO; NUM_EVENT_ROWS * BLOCK];
            let mut cur = [Felt::ZERO; W_C];
            let mut nxt = [Felt::ZERO; W_C];
            for b0 in (0..n).step_by(BLOCK) {
                let bl = BLOCK.min(n - b0);
                for e in 0..NUM_EVENT_ROWS {
                    for t in 0..bl {
                        inv_block[e * BLOCK + t] = xs[b0 + t] - ev_pts[e];
                    }
                }
                let flat = ntt::batch_inverse(&inv_block[..]).expect("the coset misses every event row");
                for t in 0..bl {
                    let pt = b0 + t;
                    let x = xs[pt];
                    for c in 0..W_C {
                        cur[c] = lde.cur(c, pt);
                        nxt[c] = lde.next(c, pt);
                    }
                    let ev_inv = core::array::from_fn(|e| flat[e * BLOCK + t]);
                    let reset = core::array::from_fn(|k| {
                        let mut prod = Felt::ONE;
                        for &r in &reset_pts[k] {
                            prod *= x - r;
                        }
                        prod
                    });
                    let ctx = Ctx { per: per_table[pt % period], zt_inv: pex_lde[pt] * zn_inv[pt % 32], ev_inv, reset };
                    out.push(constraints::composition(&ctx, &cur, &nxt, &p, alphas));
                }
            }
            out
        }
    }
}
