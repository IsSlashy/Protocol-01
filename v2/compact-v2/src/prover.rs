//! The prover (feature `prover`): SPEC.md §6.4, steps 1 to 15, for either
//! shape (`shape::Shape`).
//!
//! Reused from v1 (`stark/src/compact.rs`): the coset NTT LDE of WP0d, pair
//! leaves (Route C), quotient chunks committed in one pair tree (B2), the
//! DEEP function built from the COMMITTED values (B1, with its prover-side
//! degree assert), the boundary fold into Q (C2, in the AIR), grinding after
//! the final polynomial (H9). Changed: every challenge and everything after
//! the trace commitment is F_p^4, no next-row openings, Merkle caps, one
//! sibling per FRI layer, a fixed length, and the hiding construction of SPEC
//! §12 (row masks, randomized split, FRI mask R, salted leaves) in place of
//! v1's lift and randomizer columns.
//!
//! The randomness rule of v1 (`BlindingMask`, audit A8) carries over: [`prove`]
//! takes no mask value, randomizer, salt or seed from its caller. It draws all
//! of them from the [`Csprng`] handed to it, the constrained columns' mask
//! rows included: the AIR declares where they are
//! ([`AirProver::WITNESS_ROWS`]) and a [`Trace`] has no room for them.
//! ([`randomized_split`] is the pure map `prove` applies to its own draws; it
//! is public for its tests.) Draw order inside [`prove`], for tests that
//! replay a deterministic source: the statement salt (32 bytes); the mask
//! rows, column by column, rows ascending (w_c × (n - WITNESS_ROWS) felts);
//! R's 3 × n felts, column by column; the (k - 1) × h_p chunk-randomizer
//! coefficients (3 felts each); the leaf-salt seed (32 bytes).

use alloc::vec;
use alloc::vec::Vec;
use core::marker::PhantomData;

use crate::air::AirV2;
use crate::deep::{DeepCoeffs, DeepPrecomp, OodFrame};
use crate::domain::{SHIFT, SHIFT_INV};
use crate::fri::fold_pair;
use crate::layout::*;
use crate::merkle::{leaf_hash, leaf_salt, salted_leaf_hash, tree_id, CapTree};
use crate::ntt;
use crate::params::*;
use crate::shape::{FixedArray, Shape};
use crate::statement::PublicStatement;
use crate::Error;
use crate::{Ext, Felt};
use p01_transcript_v2::{Sha256, StarkTranscript};

/// The prover's randomness: the platform CSPRNG (WP9: `getrandom`, or
/// `crypto.getRandomValues` in the browser). Carries v1's rule
/// (`BlindingMask`, audit A8): outside tests, no API takes mask values,
/// randomizers or salts from a caller.
pub trait Csprng {
    /// Independent, uniform elements of F_p, by rejection sampling (never
    /// `u64 % p`).
    fn fill_felts(&mut self, out: &mut [Felt]);
    /// Independent, uniform bytes.
    fn fill_bytes(&mut self, out: &mut [u8]);
}

/// The witness rows of the constrained columns: rows 0..`AirProver::WITNESS_ROWS`
/// (row i is the point g^i of the trace domain). There is no room for the
/// mask rows (at least `S::MASK_ROWS_MIN` per column, never read by a
/// constraint): [`prove`] draws them from its `Csprng`, so no caller can
/// supply them. The four mask columns of R are not part of it either:
/// [`prove`] draws them too.
pub struct Trace {
    pub columns: Vec<Vec<Felt>>,
}

impl Trace {
    /// `S::CONSTRAINED_COLUMNS` columns of exactly `witness_rows` rows each.
    pub fn is_well_formed<S: Shape>(&self, witness_rows: usize) -> bool {
        self.columns.len() == S::CONSTRAINED_COLUMNS && self.columns.iter().all(|c| c.len() == witness_rows)
    }
}

/// log2 |D_q|, the composition domain (founder decision D21): the smallest
/// power of two at or above `S::COMPOSITION_DEGREE_BOUND`. D_q is the coset
/// 7·<omega^s> of |D_q| points, s = |D0| / |D_q|, so its point p is position
/// p·s of D0: every s-th point of D0. Profile V61: 2^15 = 32,768 points,
/// every fourth point of D0 (bound 31,907, |D0| = 131,072).
pub const fn composition_domain_log2<S: Shape>() -> u32 {
    let log2 = S::COMPOSITION_DEGREE_BOUND.next_power_of_two().trailing_zeros();
    // D_q determines a polynomial of degree < the bound, lies inside D0, and
    // its group holds g = omega^BLOWUP (|D_q| >= n).
    assert!(log2 >= S::TRACE_LEN_LOG2 && log2 <= S::LDE_LOG2, "D_q must hold n to |D0| points");
    log2
}

/// |D_q| (founder decision D21; V61: 32,768).
pub const fn composition_domain_size<S: Shape>() -> usize {
    1 << composition_domain_log2::<S>()
}

/// s = |D0| / |D_q|: positions of D0 per point of D_q (V61: 4).
pub const fn composition_domain_stride<S: Shape>() -> usize {
    S::LDE_SIZE >> composition_domain_log2::<S>()
}

const _: () = assert!(composition_domain_size::<ProfileV61>() == 32_768 && composition_domain_stride::<ProfileV61>() == 4);

/// Read-only view of the constrained columns' low-degree extension for the
/// AIR, at the points of a coset 7·<omega^s> of D0's group: the columns hold
/// their |D0| values on D0 (natural order, position j is 7·omega^j), and
/// point p of the view (x_p = 7·omega^(p·s)) reads position p·s. [`prove`]
/// builds the view on D_q ([`composition_domain_size`] points, founder
/// decision D21); an AIR's tests can build one on all of D0 (s = 1).
pub struct TraceLde<'a, S: Shape> {
    cols: &'a [Vec<Felt>],
    xs: &'a [Felt],
    stride_log2: u32,
    _shape: PhantomData<S>,
}

impl<'a, S: Shape> TraceLde<'a, S> {
    /// A view of `cols` (the |D0| values of each constrained column on D0,
    /// natural order) at the points `xs`, the coset 7·<omega^s> in natural
    /// order with s = |D0| / xs.len() (the points themselves are not checked).
    /// [`prove`] builds it on D_q; an AIR's tests can build one on D0 or on D_q
    /// to check `composition_on_lde` against `AirV2::quotient_at_z`. `None`
    /// unless there are `S::CONSTRAINED_COLUMNS` columns of `S::LDE_SIZE`
    /// values each and xs.len() is a power of two from n to |D0|.
    pub fn new(cols: &'a [Vec<Felt>], xs: &'a [Felt]) -> Option<Self> {
        let m = xs.len();
        let ok = cols.len() == S::CONSTRAINED_COLUMNS
            && cols.iter().all(|c| c.len() == S::LDE_SIZE)
            && m.is_power_of_two()
            && (S::TRACE_LEN..=S::LDE_SIZE).contains(&m);
        ok.then(|| TraceLde { cols, xs, stride_log2: S::LDE_LOG2 - m.trailing_zeros(), _shape: PhantomData })
    }

    /// T_c(x_p).
    #[inline]
    pub fn cur(&self, c: usize, p: usize) -> Felt {
        self.cols[c][p << self.stride_log2]
    }
    /// T_c(g·x_p): g = omega^BLOWUP, so g·x_p is position p·s + BLOWUP of D0.
    #[inline]
    pub fn next(&self, c: usize, p: usize) -> Felt {
        self.cols[c][((p << self.stride_log2) + BLOWUP) & (S::LDE_SIZE - 1)]
    }
    /// x_p.
    #[inline]
    pub fn x(&self, p: usize) -> Felt {
        self.xs[p]
    }
    /// All the points of the view, natural order.
    pub fn points(&self) -> &[Felt] {
        self.xs
    }
}

/// The AIR's prover half (WP5 implements it for the VJS).
pub trait AirProver: AirV2 {
    /// Rows 0..WITNESS_ROWS of every constrained column carry the witness
    /// (gate rows included). Rows WITNESS_ROWS..n are the column's mask rows,
    /// which no transition or boundary constraint reads (A4b). [`prove`]
    /// draws them from its `Csprng`; a `Trace` has no room for them, so no
    /// caller can supply them. [`prove`] refuses an AIR that leaves fewer than
    /// `S::MASK_ROWS_MIN` of them (WITNESS_ROWS > `S::MAX_WITNESS_ROWS`).
    const WITNESS_ROWS: usize;

    /// The row check (founder decision D21): every transition and boundary
    /// constraint of the AIR evaluated on the witness rows of `trace`, row by
    /// row, with the statement's public inputs `pi` and no randomness.
    /// [`prove`] calls it on a well-formed trace before it draws anything and
    /// refuses with `Error::Air`, having drawn, committed and returned
    /// nothing, when it returns false.
    ///
    /// Contract: true only if every constraint numerator vanishes at every
    /// root of its zerofier on this trace, so that, whatever the mask rows,
    /// the composition polynomial is a polynomial; the AIR's degree analysis
    /// must then keep it below `S::COMPOSITION_DEGREE_BOUND`. [`prove`]
    /// evaluates q on D_q alone, which sees q modulo X^|D_q| - 7^|D_q|: its
    /// tail check refuses a q with a coefficient at an index from the bound
    /// to |D_q| - 1, but a q that is not a polynomial can alias on D_q to one
    /// below the bound. That is why this check, not the tail check, is what
    /// refuses a broken witness.
    fn rows_hold(trace: &Trace, pi: &<Self::Shape as Shape>::PiFelts) -> bool;

    /// The composition polynomial q = sum_i alpha_i C_i / Z_i + boundary
    /// terms, evaluated at the points of the view in natural order: one value
    /// in F_p^4 per point (`lde.points().len()` of them). It must agree with
    /// `AirV2::quotient_at_z` as a rational function. [`prove`] hands it the
    /// view on D_q, interpolates the values and refuses when the interpolant
    /// has a coefficient at `S::COMPOSITION_DEGREE_BOUND` or above.
    fn composition_on_lde(
        lde: &TraceLde<'_, Self::Shape>,
        alphas: &<Self::Shape as Shape>::Alphas,
        pi: &<Self::Shape as Shape>::PiFelts,
    ) -> Vec<Ext>;
}

/// The constrained columns of n rows: the caller's witness rows
/// 0..`witness_rows`, then the mask rows `witness_rows..n` from the CSPRNG,
/// column by column. The caller's trace has no mask rows to offer
/// (`Trace::is_well_formed`), so every mask row is a fresh draw (SPEC §6.1,
/// §12.4 A1).
pub fn draw_mask_rows<S: Shape, R: Csprng>(trace: &Trace, witness_rows: usize, rng: &mut R) -> Vec<Vec<Felt>> {
    trace
        .columns
        .iter()
        .map(|w| {
            let mut c = vec![Felt::ZERO; S::TRACE_LEN];
            c[..witness_rows].copy_from_slice(w);
            rng.fill_felts(&mut c[witness_rows..]);
            c
        })
        .collect()
}

/// The FRI mask R: its MASK_COLUMNS coordinate columns, every one of the n
/// rows drawn from the CSPRNG. R must be uniform on the whole FRI degree
/// bound (HK24 Lemma 2), so no row may be fixed.
pub fn draw_mask_columns<S: Shape, R: Csprng>(rng: &mut R) -> Vec<Vec<Felt>> {
    (0..MASK_COLUMNS)
        .map(|_| {
            let mut c = vec![Felt::ZERO; S::TRACE_LEN];
            rng.fill_felts(&mut c);
            c
        })
        .collect()
}

/// The k - 1 chunk randomizers t_1 .. t_(k-1), independent and uniform on
/// F_p^4[X] of degree < h_p: `S::QUOTIENT_RANDOMIZER_LEN` coefficients each.
pub fn draw_chunk_randomizers<S: Shape, R: Csprng>(rng: &mut R) -> Vec<Vec<Ext>> {
    let mut out = vec![vec![Ext::ZERO; S::QUOTIENT_RANDOMIZER_LEN]; QUOTIENT_SEGMENTS - 1];
    let mut buf = [Felt::ZERO; EXT_DEGREE];
    for t in out.iter_mut() {
        for c in t.iter_mut() {
            rng.fill_felts(&mut buf);
            *c = Ext::new(buf[0], buf[1], buf[2], buf[3]);
        }
    }
    out
}

/// The per-proof seed of the leaf salts (`merkle::leaf_salt`). Never
/// published, never reused.
pub fn draw_salt_seed<R: Csprng>(rng: &mut R) -> [u8; 32] {
    let mut seed = [0u8; 32];
    rng.fill_bytes(&mut seed);
    seed
}

/// The randomized split of the composition polynomial (HK24 §4.1, eq. (8),
/// https://eprint.iacr.org/2024/1037, with the stride m = n - h_p in place of
/// the paper's chunk size).
///
/// `q` holds q's coefficients, ascending, at most `S::COMPOSITION_DEGREE_BOUND`
/// of them. Blocks q_0 .. q_(k-2) take m coefficients each, and the top block
/// q_(k-1) takes the rest (fewer than n). `t` holds the k - 1 randomizers of
/// h_p coefficients each; with t[i] standing for the paper's t_(i+1), the
/// chunks are
///
///   ĉ_0 = q_0 + X^m·t[0],
///   ĉ_i = q_i - t[i-1] + X^m·t[i]   (1 <= i <= k-2),
///   ĉ_(k-1) = q_(k-1) - t[k-2],
///
/// so sum_i X^(i·m) ĉ_i = q exactly (the t terms telescope), and every chunk
/// has fewer than n coefficients. Each returned chunk has n coefficients,
/// ascending. Refuses `q` past the bound (`Error::Air`) and randomizers of the
/// wrong count or length (`Error::ProverInvariant`).
pub fn randomized_split<S: Shape>(q: &[Ext], t: &[Vec<Ext>]) -> Result<Vec<Vec<Ext>>, Error> {
    if q.len() > S::COMPOSITION_DEGREE_BOUND {
        return Err(Error::Air);
    }
    if t.len() != QUOTIENT_SEGMENTS - 1 || t.iter().any(|ti| ti.len() != S::QUOTIENT_RANDOMIZER_LEN) {
        return Err(Error::ProverInvariant);
    }
    let m = S::QUOTIENT_STRIDE;
    let k = QUOTIENT_SEGMENTS;
    let mut chunks: Vec<Vec<Ext>> = (0..k).map(|_| vec![Ext::ZERO; S::TRACE_LEN]).collect();
    for (e, c) in q.iter().enumerate() {
        let i = (e / m).min(k - 1);
        chunks[i][e - i * m] += *c;
    }
    for (i, ti) in t.iter().enumerate() {
        for (e, c) in ti.iter().enumerate() {
            chunks[i][m + e] += *c;
            chunks[i + 1][e] -= *c;
        }
    }
    Ok(chunks)
}

/// What the prover needs besides its randomness.
pub struct ProverInput<'a, S: Shape> {
    /// The witness rows of the constrained columns (no mask rows: [`prove`]
    /// draws them).
    pub trace: &'a Trace,
    pub public_inputs: &'a PublicStatement<S>,
    /// The consuming program id.
    pub deployment: &'a [u8; 32],
    /// The key that will sign the consuming transaction.
    pub submitter: &'a [u8; 32],
}

/// The points of D0 (natural order) and their inverses for the lower half,
/// without one field inversion per point.
fn lde_points<S: Shape>() -> (Vec<Felt>, Vec<Felt>) {
    let mut xs = Vec::with_capacity(S::LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..S::LDE_SIZE {
        xs.push(x);
        x *= S::OMEGA_LDE;
    }
    let omega_inv = S::OMEGA_LDE.inv().expect("a root of unity is non-zero");
    let mut xs_inv = Vec::with_capacity(S::PAIR_LEAVES);
    let mut v = SHIFT_INV;
    for _ in 0..S::PAIR_LEAVES {
        xs_inv.push(v);
        v *= omega_inv;
    }
    (xs, xs_inv)
}

/// sum_k c_k·w^k for base-field coefficients, from the powers of w.
fn eval_base_at(coeffs: &[Felt], pows: &[Ext]) -> Ext {
    let mut acc = Ext::ZERO;
    for (c, p) in coeffs.iter().zip(pows.iter()) {
        acc += p.mul_base(*c);
    }
    acc
}

/// sum_k c_k·w^k for extension coefficients, from the powers of w.
fn eval_ext_at(coeffs: &[Ext], pows: &[Ext]) -> Ext {
    let mut acc = Ext::ZERO;
    for (c, p) in coeffs.iter().zip(pows.iter()) {
        acc += *c * *p;
    }
    acc
}

fn powers(w: Ext, n: usize) -> Vec<Ext> {
    let mut out = Vec::with_capacity(n);
    let mut p = Ext::ONE;
    for _ in 0..n {
        out.push(p);
        p *= w;
    }
    out
}

fn put(out: &mut [u8], off: usize, bytes: &[u8]) {
    out[off..off + bytes.len()].copy_from_slice(bytes);
}

/// The FRI layer-0 function D̂ = D + R on D0 (SPEC §6.3, option B): at every
/// x of D0 the value `deep::deep_at` gives from the opened row and chunk
/// values, computed another way (lane prover, decision D13). The numerator of
/// `deep::deep_fraction`,
///
///   num(x) = A(x) - a_z - (x - z)·slope + (C(x) - c_z)·(x - z·g),
///
/// with A = sum_c gamma_c T_c and C = sum_j delta_j ĉ_j (degree < n each), is
/// a polynomial of degree at most n. Its coefficients come from the trace
/// columns' and the chunks' coefficients, and its values on D0 from one LDE of
/// its n low coefficients (`plan`) plus the top one times x^n, which takes
/// |D0| / n values on D0. The denominator (x - z)(x - z·g) =
/// x^2 - (z + z·g)·x + z·z·g, inverted in one batch; R(x) is the row's four
/// mask felts (`deep::mask_at`). Field arithmetic is exact, so every value is
/// `deep_at`'s; the proof bytes are held to those of 516b914e
/// (`v2/vjs/tests/prover_bytes.rs`), and `tests/prover_internals.rs` holds
/// this function to `deep_at` point by point.
#[allow(clippy::too_many_arguments)]
pub fn deep_layer0<S: Shape>(
    pre: &DeepPrecomp,
    co: &DeepCoeffs<S>,
    plan: &ntt::LdePlan,
    xs: &[Felt],
    trace_coeffs: &[Vec<Felt>],
    chunks: &[Vec<Ext>],
    lde: &[Vec<Felt>],
) -> Result<Vec<Ext>, Error> {
    let n = S::TRACE_LEN;
    let wc = S::CONSTRAINED_COLUMNS;
    if trace_coeffs.len() < wc
        || trace_coeffs[..wc].iter().any(|c| c.len() != n)
        || chunks.len() != QUOTIENT_SEGMENTS
        || chunks.iter().any(|c| c.len() != n)
        || lde.len() != S::TRACE_TREE_WIDTH
        || lde.iter().any(|c| c.len() != S::LDE_SIZE)
        || xs.len() != S::LDE_SIZE
    {
        return Err(Error::ProverInvariant);
    }
    // C_k = sum_j delta_j ĉ_j,k, k < n.
    let mut c = vec![Ext::ZERO; n];
    for (dj, chunk) in co.delta.iter().zip(chunks.iter()) {
        for (ck, v) in c.iter_mut().zip(chunk.iter()) {
            *ck += *dj * *v;
        }
    }
    // P(X) = A(X) + (C(X) - c_z)(X - z·g) - (X - z)·slope - a_z: P_k = A_k +
    // C_(k-1) - z·g·C_k for k < n, plus c_z·z·g + z·slope - a_z at k = 0 and
    // -c_z - slope at k = 1; P_n = C_(n-1). A_k = sum_c gamma_c T_c,k, one
    // exact sum per coordinate.
    let gamma: Vec<[Felt; EXT_DEGREE]> = co.gamma.as_ref().iter().map(|g| g.coeffs()).collect();
    let mut p_lo = vec![Ext::ZERO; n];
    for (k, pk) in p_lo.iter_mut().enumerate() {
        let mut acc = [ntt::WideSum::ZERO; EXT_DEGREE];
        for (g, col) in gamma.iter().zip(trace_coeffs.iter()) {
            let t = col[k];
            for (a, gd) in acc.iter_mut().zip(g.iter()) {
                a.add_prod(*gd, t);
            }
        }
        let a_k = Ext::new(acc[0].reduce(), acc[1].reduce(), acc[2].reduce(), acc[3].reduce());
        let prev = if k > 0 { c[k - 1] } else { Ext::ZERO };
        *pk = a_k + prev - pre.zg * c[k];
    }
    p_lo[0] += pre.c_z * pre.zg + pre.z * pre.slope - pre.a_z;
    p_lo[1] -= pre.c_z + pre.slope;
    let p_n = c[n - 1];
    drop(c);
    let num_lo = crate::par_or!(plan.evaluate_ext(&p_lo), crate::par::evaluate_ext(plan, &p_lo));
    drop(p_lo);
    // x^n on D0 repeats with period |D0| / n.
    let period = S::LDE_SIZE / n;
    let xn: Vec<Felt> = xs[..period].iter().map(|x| x.exp(n as u64)).collect();
    let s = pre.z + pre.zg;
    let zzg = pre.z * pre.zg;
    let dens: Vec<Ext> = crate::par_map_slice!(grain 256; [] xs => |&x| Ext::from_base(x * x) - s.mul_base(x) + zzg);
    let inv = crate::par_or!(ntt::batch_inverse_ext(&dens), crate::par::batch_inverse_ext(&dens)).ok_or(Error::DeepDenominatorZero)?;
    drop(dens);
    Ok(crate::par_map!(grain 256; [] 0..S::LDE_SIZE =>
        |p| {
            let num = num_lo[p] + p_n.mul_base(xn[p % period]);
            let r = Ext::new(lde[wc][p], lde[wc + 1][p], lde[wc + 2][p], lde[wc + 3][p]);
            num * inv[p] + r
        }
    ))
}

/// The prover's stages, in order, for a profiling clock
/// ([`prove_with_stage_clock`], feature `test-air`): the clock is read when a
/// stage ends. The numbers are SPEC.md §6.4's steps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stage {
    /// The input checks with the AIR's row check (founder decision D21), then
    /// steps 1 and 2: the statement salt and digest, the prover's randomness.
    Setup,
    /// Step 3: the trace-tree columns to coefficients, their LDE on D0.
    TraceLde,
    /// Step 4: the trace tree (leaf salts, leaves, nodes).
    TraceTree,
    /// Step 6: q on D_q (every s-th point of D0) from the AIR.
    Composition,
    /// Step 6: q to coefficients, its degree check, the randomized split.
    CompositionSplit,
    /// Step 6: the chunks' LDE on D0.
    ChunkLde,
    /// Step 7: the quotient tree.
    QuotientTree,
    /// Steps 8 and 9: the out-of-domain values, the DEEP coefficients.
    Ood,
    /// Step 10: D̂ = D + R on D0.
    DeepLayer0,
    /// Step 11: the FRI folds and the trees of layers 1 to 4.
    Fri,
    /// Step 12: layer 5 to coefficients, the final polynomial.
    FinalPoly,
    /// Step 13: grinding and the query positions.
    Grinding,
    /// Step 14: serialisation.
    Serialise,
}

/// Where a test can make the prover deviate from the protocol, or read a
/// clock (feature `test-air`). [`prove`] passes [`Honest`], whose hooks do
/// nothing.
trait StepHook<S: Shape> {
    /// Layer 5 in coefficient form, all FINAL_DOMAIN coefficients, before the
    /// prover's degree check (step 12).
    fn layer5_coeffs(&self, _coeffs: &mut [Ext]) {}
    /// The final polynomial's FINAL_POLY_LEN coefficients, after the prover's
    /// degree check (step 12) and before the transcript absorbs them.
    fn final_poly(&self, _coeffs: &mut [Ext]) {}
    /// `stage` has just ended. Never sees a value of the proof.
    #[inline(always)]
    fn stage_done(&self, _stage: Stage) {}
}

/// A profiling clock (feature `test-air`, tests and timing tools only): the
/// prover follows the protocol and calls the closure at the end of every
/// [`Stage`].
#[cfg(feature = "test-air")]
pub struct StageClock<F: Fn(Stage)>(pub F);

#[cfg(feature = "test-air")]
impl<S: Shape, F: Fn(Stage)> StepHook<S> for StageClock<F> {
    fn stage_done(&self, stage: Stage) {
        (self.0)(stage)
    }
}

/// [`prove`] with a clock read at the end of every [`Stage`] (feature
/// `test-air`, tests and timing tools only). The proof is [`prove`]'s.
#[cfg(feature = "test-air")]
pub fn prove_with_stage_clock<A: AirProver, H: Sha256, R: Csprng, F: Fn(Stage)>(
    input: &ProverInput<'_, A::Shape>,
    rng: &mut R,
    clock: F,
) -> Result<Vec<u8>, Error> {
    prove_steps::<A::Shape, A, H, R, StageClock<F>>(input, rng, &StageClock(clock))
}

/// The protocol as SPEC.md §6.4 states it.
struct Honest;

impl<S: Shape> StepHook<S> for Honest {}

/// A deliberate defect, for the verifier's negative tests (feature
/// `test-air` only; never in a verifier or client build). The prover applies
/// it at one step and follows the protocol everywhere else: the transcript
/// absorbs the faulty message, the prover grinds and draws the positions from
/// it, and it opens every commitment consistently. So the proof passes every
/// check that comes before the one that owns the defect, and only that check
/// can refuse it (`tests/verifier_checks.rs`).
#[cfg(feature = "test-air")]
#[derive(Clone, Copy, Debug)]
pub enum Fault {
    /// Add `delta` to coefficient `index` (< FINAL_POLY_LEN) of the final
    /// polynomial. Layers 1 to 4 and their openings stay honest, so at every
    /// query the last fold differs from the final polynomial by delta·y^index
    /// (y != 0): the verifier's terminal check (`Error::Terminal`) is the one
    /// check that can refuse.
    FinalPolyCoeff { index: usize, delta: Ext },
    /// Add `delta` to coefficient `index` (FINAL_POLY_LEN <= index <
    /// FINAL_DOMAIN) of layer 5 before the prover's own degree check, as a
    /// wrong fold upstream would. That check (`Error::ProverInvariant`) must
    /// refuse, so nothing is published.
    Layer5AboveBound { index: usize, delta: Ext },
}

#[cfg(feature = "test-air")]
impl<S: Shape> StepHook<S> for Fault {
    fn layer5_coeffs(&self, coeffs: &mut [Ext]) {
        if let Fault::Layer5AboveBound { index, delta } = *self {
            assert!((S::FINAL_POLY_LEN..S::FINAL_DOMAIN).contains(&index), "a coefficient above the bound");
            coeffs[index] += delta;
        }
    }
    fn final_poly(&self, coeffs: &mut [Ext]) {
        if let Fault::FinalPolyCoeff { index, delta } = *self {
            coeffs[index] += delta;
        }
    }
}

/// [`prove`] with one deliberate defect (feature `test-air`, tests only).
#[cfg(feature = "test-air")]
pub fn prove_with_fault<A: AirProver, H: Sha256, R: Csprng>(
    input: &ProverInput<'_, A::Shape>,
    rng: &mut R,
    fault: Fault,
) -> Result<Vec<u8>, Error> {
    prove_steps::<A::Shape, A, H, R, Fault>(input, rng, &fault)
}

/// Build a proof of exactly `S::PROOF_BYTES` bytes (SPEC.md §6.4), S the AIR's shape.
///
/// Refuses (and publishes nothing) when the trace is not the AIR's witness
/// rows (`Trace::is_well_formed`), when the statement names another circuit
/// than `A` or carries non-zero padding, when the AIR's row check
/// ([`AirProver::rows_hold`]) finds a constraint that fails on the witness
/// rows (before anything is drawn), and when the interpolant of q on D_q has
/// a coefficient at `S::COMPOSITION_DEGREE_BOUND` or above. The refusals are
/// `Error::Air` or `Error::PublicInputs`, which carry no witness value.
pub fn prove<A: AirProver, H: Sha256, R: Csprng>(input: &ProverInput<'_, A::Shape>, rng: &mut R) -> Result<Vec<u8>, Error> {
    prove_steps::<A::Shape, A, H, R, Honest>(input, rng, &Honest)
}

fn prove_steps<S: Shape, A: AirProver<Shape = S>, H: Sha256, R: Csprng, K: StepHook<S>>(
    input: &ProverInput<'_, S>,
    rng: &mut R,
    hook: &K,
) -> Result<Vec<u8>, Error> {
    let () = S::CHECK;
    // The AIR must leave every constrained column at least S::MASK_ROWS_MIN
    // mask rows (A4b), and the caller's trace must be its witness rows.
    if A::WITNESS_ROWS > S::MAX_WITNESS_ROWS || !input.trace.is_well_formed::<S>(A::WITNESS_ROWS) {
        return Err(Error::Air);
    }
    // The statement names the circuit; the AIR must be that circuit's.
    if input.public_inputs.circuit_id != A::CIRCUIT_ID {
        return Err(Error::PublicInputs);
    }
    let pi = input.public_inputs.to_felts()?;
    if pi.as_ref()[A::NUM_PUBLIC_INPUTS..].iter().any(|v| !v.is_zero()) {
        return Err(Error::PublicInputs);
    }
    // The AIR's row check (founder decision D21), before any draw: step 6
    // evaluates q on D_q alone, whose tail check cannot see every witness
    // that breaks a constraint (q is then not a polynomial, and it can alias
    // on D_q to one below the bound). This check refuses every such witness,
    // with nothing drawn, committed or returned.
    if !A::rows_hold(input.trace, &pi) {
        return Err(Error::Air);
    }

    // 1. The statement salt and the salted digest.
    let mut statement_salt = [0u8; 32];
    rng.fill_bytes(&mut statement_salt);
    let digest =
        crate::statement::digest::<S, H>(input.public_inputs, input.deployment, input.submitter, &statement_salt)?;

    // 2. The prover's own randomness, in the documented order: the mask rows
    //    of the constrained columns, R's columns, the chunk randomizers, the
    //    leaf-salt seed.
    let columns = draw_mask_rows::<S, R>(input.trace, A::WITNESS_ROWS, rng);
    let mask_columns = draw_mask_columns::<S, R>(rng);
    let randomizers = draw_chunk_randomizers::<S, R>(rng);
    let seed = draw_salt_seed(rng);
    hook.stage_done(Stage::Setup);

    // 3. The trace-tree columns to coefficients (inverse NTT on H), then
    //    their LDE on D0 = 7·<omega>.
    let mut trace_coeffs: Vec<Vec<Felt>> = Vec::with_capacity(S::TRACE_TREE_WIDTH);
    for mut c in columns.into_iter().chain(mask_columns) {
        ntt::intt(&mut c, S::OMEGA_TRACE);
        trace_coeffs.push(c);
    }
    // One plan for every LDE of n coefficients onto D0 (the trace-tree
    // columns here, the quotient chunks in step 6).
    let plan = ntt::LdePlan::new(S::TRACE_LEN_LOG2, S::LDE_LOG2, SHIFT);
    let lde: Vec<Vec<Felt>> = crate::par_map_slice!(grain 1; [] trace_coeffs => |c| plan.evaluate(c));
    let (xs, xs_inv) = lde_points::<S>();
    hook.stage_done(Stage::TraceLde);

    // 4. The trace tree over salted pair leaves; commit its cap. R is inside.
    let mut lo = vec![0u8; S::ROW_BYTES];
    let mut hi = vec![0u8; S::ROW_BYTES];
    let trace_leaves: Vec<[u8; 32]> = crate::par_map!(grain 64; [lo, hi] 0..S::PAIR_LEAVES =>
        |j| {
            for (c, col) in lde.iter().enumerate() {
                lo[c * FELT_BYTES..(c + 1) * FELT_BYTES].copy_from_slice(&col[j].to_le_bytes());
                hi[c * FELT_BYTES..(c + 1) * FELT_BYTES].copy_from_slice(&col[j + S::PAIR_LEAVES].to_le_bytes());
            }
            let salt = leaf_salt::<H>(&seed, tree_id::TRACE, j as u32);
            salted_leaf_hash::<H>(tree_id::TRACE, &salt, &lo, &hi)
        }
    );
    let trace_tree = CapTree::build::<H>(trace_leaves);
    let trace_cap = trace_tree.cap_bytes();
    hook.stage_done(Stage::TraceTree);
    let mut ts = StarkTranscript::<H>::new(&digest, transcript_params::<S>())?;
    ts.commit_trace(&trace_cap)?;

    // 5. The composition coefficients.
    let mut alphas = S::Alphas::filled(Ext::ZERO);
    ts.draw_composition_coeffs(alphas.as_mut())?;

    // 6. q from the AIR on D_q, its degree checked, the randomized split, the
    //    chunks' LDE. D_q is every s-th point of D0 (founder decision D21).
    //    The row check passed, so q is a polynomial of degree < the bound <=
    //    |D_q|: its values on D_q determine it, and the coefficients are the
    //    ones its values on all of D0 would give.
    let stride = composition_domain_stride::<S>();
    let xq: Vec<Felt> = xs.iter().step_by(stride).copied().collect();
    let view = TraceLde::<S> {
        cols: &lde[..S::CONSTRAINED_COLUMNS],
        xs: &xq,
        stride_log2: stride.trailing_zeros(),
        _shape: PhantomData,
    };
    let q_evals = A::composition_on_lde(&view, &alphas, &pi);
    if q_evals.len() != composition_domain_size::<S>() {
        return Err(Error::Air);
    }
    hook.stage_done(Stage::Composition);
    let mut q = crate::par_or!(ntt::coset_interpolate_ext(&q_evals, SHIFT), crate::par::coset_interpolate_ext(&q_evals, SHIFT));
    if q[S::COMPOSITION_DEGREE_BOUND..].iter().any(|c| !c.is_zero()) {
        return Err(Error::Air);
    }
    q.truncate(S::COMPOSITION_DEGREE_BOUND);
    let chunks = randomized_split::<S>(&q, &randomizers)?;
    hook.stage_done(Stage::CompositionSplit);
    let chunk_lde: Vec<Vec<Ext>> = crate::par_map_slice!(grain 1; [] chunks => |c| plan.evaluate_ext(c));
    hook.stage_done(Stage::ChunkLde);

    // 7. The quotient tree over salted pair leaves; commit its cap.
    let mut qlo = [0u8; QROW_BYTES];
    let mut qhi = [0u8; QROW_BYTES];
    let quot_leaves: Vec<[u8; 32]> = crate::par_map!(grain 64; [qlo, qhi] 0..S::PAIR_LEAVES =>
        |j| {
            for (k, col) in chunk_lde.iter().enumerate() {
                qlo[k * EXT_BYTES..(k + 1) * EXT_BYTES].copy_from_slice(&col[j].to_bytes());
                qhi[k * EXT_BYTES..(k + 1) * EXT_BYTES].copy_from_slice(&col[j + S::PAIR_LEAVES].to_bytes());
            }
            let salt = leaf_salt::<H>(&seed, tree_id::QUOTIENT, j as u32);
            salted_leaf_hash::<H>(tree_id::QUOTIENT, &salt, &qlo, &qhi)
        }
    );
    let quot_tree = CapTree::build::<H>(quot_leaves);
    let quot_cap = quot_tree.cap_bytes();
    hook.stage_done(Stage::QuotientTree);
    ts.commit_quotient(&quot_cap)?;

    // 8. z; T_c(z), T_c(z·g) (constrained columns only, not R) and ĉ_j(z),
    //    from the COMMITTED polynomials (v1's B1 rule).
    let z = ts.draw_ood_point()?;
    let z_pows = powers(z, S::TRACE_LEN);
    let zg_pows = powers(z.mul_base(S::OMEGA_TRACE), S::TRACE_LEN);
    let mut frame = OodFrame::<S>::zero();
    for (c, v) in frame.cur.as_mut().iter_mut().enumerate() {
        *v = eval_base_at(&trace_coeffs[c], &z_pows);
    }
    for (c, v) in frame.next.as_mut().iter_mut().enumerate() {
        *v = eval_base_at(&trace_coeffs[c], &zg_pows);
    }
    for (j, v) in frame.quot.iter_mut().enumerate() {
        *v = eval_ext_at(&chunks[j], &z_pows);
    }
    let mut ood = vec![0u8; S::OOD_BYTES];
    for (i, v) in frame.cur.as_ref().iter().chain(frame.next.as_ref().iter()).chain(frame.quot.iter()).enumerate() {
        put(&mut ood, i * EXT_BYTES, &v.to_bytes());
    }
    ts.absorb_ood_evals(&ood)?;

    // 9. The DEEP coefficients (option B, beta_0 last).
    let mut d = S::DeepDraw::filled(Ext::ZERO);
    ts.draw_deep_coeffs(d.as_mut())?;
    let co = DeepCoeffs::<S>::from_draw(&d);
    let pre = DeepPrecomp::new(z, S::OMEGA_TRACE, &frame, &co)?;
    hook.stage_done(Stage::Ood);

    // 10. D̂ = D + R on D0.
    let layer0 = deep_layer0::<S>(&pre, &co, &plan, &xs, &trace_coeffs, &chunks, &lde)?;
    hook.stage_done(Stage::DeepLayer0);

    // 11. Fold 0 into layer 1, then commit, draw and fold layers 1..=4.
    let mut cur: Vec<Ext> = crate::par_map!(grain 256; [] 0..S::PAIR_LEAVES =>
             |j| fold_pair(layer0[j], layer0[j + S::PAIR_LEAVES], xs_inv[j], co.beta0)
    );
    let omega_inv = S::OMEGA_LDE.inv().expect("a root of unity is non-zero");
    let mut layers: Vec<Vec<Ext>> = Vec::with_capacity(FRI_COMMITTED_LAYERS);
    let mut fri_trees: Vec<CapTree> = Vec::with_capacity(FRI_COMMITTED_LAYERS);
    let mut fri_caps: Vec<Vec<u8>> = Vec::with_capacity(FRI_COMMITTED_LAYERS);
    for i in 1..=FRI_COMMITTED_LAYERS {
        let half = cur.len() / 2;
        debug_assert_eq!(cur.len(), fri_layer_size::<S>(i));
        let leaves: Vec<[u8; 32]> = crate::par_map!(grain 256; [] 0..half =>
                          |pos| leaf_hash::<H>(tree_id::fri(i), &cur[pos].to_bytes(), &cur[pos + half].to_bytes()));
        let tree = CapTree::build::<H>(leaves);
        let cap = tree.cap_bytes();
        ts.commit_fri_layer(&cap)?;
        let beta = ts.draw_fri_fold()?;
        // The point of position pos in layer i is (7·omega^pos)^(2^i).
        let step = omega_inv.exp(1u64 << i);
        let mut y_inv = SHIFT_INV.exp(1u64 << i);
        let mut next = Vec::with_capacity(half);
        crate::par_for!(grain 256; [y_inv = |start: usize| y_inv * step.exp(start as u64)] next; for pos in 0..half {
            next.push(fold_pair(cur[pos], cur[pos + half], y_inv, beta));
            y_inv *= step;
        });
        layers.push(core::mem::replace(&mut cur, next));
        fri_trees.push(tree);
        fri_caps.push(cap);
    }
    hook.stage_done(Stage::Fri);

    // 12. Layer 5 (FINAL_DOMAIN points on 7^32·<g>) to coefficients; the
    //     prover-side twin of the degree bound: coefficients FINAL_POLY_LEN
    //     and above are zero.
    debug_assert_eq!(cur.len(), S::FINAL_DOMAIN);
    let mut final_coeffs = ntt::coset_interpolate_ext(&cur, SHIFT.exp(1u64 << FRI_FOLDS));
    <K as StepHook<S>>::layer5_coeffs(hook, &mut final_coeffs);
    if final_coeffs[S::FINAL_POLY_LEN..].iter().any(|c| !c.is_zero()) {
        return Err(Error::ProverInvariant);
    }
    <K as StepHook<S>>::final_poly(hook, &mut final_coeffs[..S::FINAL_POLY_LEN]);
    let mut final_bytes = vec![0u8; S::FINAL_POLY_BYTES];
    for (i, c) in final_coeffs[..S::FINAL_POLY_LEN].iter().enumerate() {
        put(&mut final_bytes, i * EXT_BYTES, &c.to_bytes());
    }
    ts.absorb_fri_final_poly(&final_bytes)?;
    hook.stage_done(Stage::FinalPoly);

    // 13. Grinding, then the query positions.
    let nonce = crate::par_or!(ts.grind(), crate::par::grind(&mut ts))?;
    let mut positions = S::Positions::filled(0);
    ts.draw_query_positions(positions.as_mut())?;
    hook.stage_done(Stage::Grinding);

    // 14. Serialise: the header, then the queries in draw order.
    let mut out = vec![0u8; S::PROOF_BYTES];
    put(&mut out, H_MAGIC, &MAGIC);
    put(&mut out, H_VERSION, &VERSION.to_le_bytes());
    put(&mut out, H_SHAPE, &S::SHAPE_ID.to_le_bytes());
    put(&mut out, H_SALT, &statement_salt);
    put(&mut out, H_TRACE_CAP, &trace_cap);
    put(&mut out, H_QUOTIENT_CAP, &quot_cap);
    put(&mut out, H_OOD, &ood);
    for (i, cap) in fri_caps.iter().enumerate() {
        put(&mut out, h_fri_cap::<S>(i + 1), cap);
    }
    put(&mut out, S::H_FINAL_POLY, &final_bytes);
    put(&mut out, S::H_POW_NONCE, &nonce.to_le_bytes());

    for (q, &position) in positions.as_ref().iter().enumerate() {
        let base = query_offset::<S>(q);
        let j = (position as usize) % S::PAIR_LEAVES;
        for (c, col) in lde.iter().enumerate() {
            put(&mut out, base + Q_TRACE_LO + c * FELT_BYTES, &col[j].to_le_bytes());
            put(&mut out, base + S::Q_TRACE_HI + c * FELT_BYTES, &col[j + S::PAIR_LEAVES].to_le_bytes());
        }
        put(&mut out, base + S::Q_TRACE_SALT, &leaf_salt::<H>(&seed, tree_id::TRACE, j as u32));
        put(&mut out, base + S::Q_TRACE_PATH, &trace_tree.path(j));
        for (k, col) in chunk_lde.iter().enumerate() {
            put(&mut out, base + S::Q_QUOT_LO + k * EXT_BYTES, &col[j].to_bytes());
            put(&mut out, base + S::Q_QUOT_HI + k * EXT_BYTES, &col[j + S::PAIR_LEAVES].to_bytes());
        }
        put(&mut out, base + S::Q_QUOT_SALT, &leaf_salt::<H>(&seed, tree_id::QUOTIENT, j as u32));
        put(&mut out, base + S::Q_QUOT_PATH, &quot_tree.path(j));
        // FRI: fold 0 lands on position j of layer 1; at each committed layer
        // the proof carries the slot the verifier does not compute.
        let mut pos = j;
        for (i, (layer, tree)) in layers.iter().zip(fri_trees.iter()).enumerate() {
            let half = layer.len() / 2;
            let (pair, sibling) = if pos < half { (pos, layer[pos + half]) } else { (pos - half, layer[pos - half]) };
            put(&mut out, base + q_fri_sibling::<S>(i + 1), &sibling.to_bytes());
            put(&mut out, base + q_fri_path::<S>(i + 1), &tree.path(pair));
            pos = pair;
        }
    }

    hook.stage_done(Stage::Serialise);

    // 15. The mask rows, R, the randomizers and the seed are dropped with this
    //     frame; no other proof reuses them.
    Ok(out)
}
