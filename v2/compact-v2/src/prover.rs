//! The prover (feature `prover`): SPEC.md §6.4, steps 1 to 15.
//!
//! Reused from v1 (`stark/src/compact.rs`): the coset NTT LDE of WP0d, pair
//! leaves (Route C), quotient chunks committed in one pair tree (B2), the
//! DEEP function built from the COMMITTED values (B1, with its prover-side
//! degree assert), the boundary fold into Q (C2, in the AIR), grinding after
//! the final polynomial (H9). Changed: every challenge and everything after
//! the trace commitment is F_p^3, no next-row openings, Merkle caps, one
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
//! rows, column by column, rows ascending (31 × 150 felts for an AIR with 874
//! witness rows); R's 3 × 1,024 felts, column by column; the 7 × 73
//! chunk-randomizer coefficients (3 felts each); the leaf-salt seed (32 bytes).

use alloc::vec;
use alloc::vec::Vec;

use crate::air::AirV2;
use crate::deep::{deep_fraction, mask_at, DeepCoeffs, DeepPrecomp, OodFrame};
use crate::domain::{OMEGA_LDE, OMEGA_TRACE, SHIFT, SHIFT_INV};
use crate::fri::fold_pair;
use crate::layout::*;
use crate::merkle::{leaf_hash, leaf_salt, salted_leaf_hash, tree_id, CapTree};
use crate::ntt;
use crate::params::*;
use crate::statement::PublicInputs;
use crate::Error;
use p01_ext3::{Ext3, Felt};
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

/// The witness rows of the CONSTRAINED_COLUMNS columns: rows
/// 0..`AirProver::WITNESS_ROWS` (row i is the point g^i of the trace domain).
/// There is no room for the mask rows (at least `zk::MASK_ROWS_MIN` = 150 per
/// column, never read by a constraint): [`prove`] draws them from its
/// `Csprng`, so no caller can supply them. The three mask columns of R are not
/// part of it either: [`prove`] draws them too.
pub struct Trace {
    pub columns: Vec<Vec<Felt>>,
}

impl Trace {
    /// CONSTRAINED_COLUMNS columns of exactly `witness_rows` rows each.
    pub fn is_well_formed(&self, witness_rows: usize) -> bool {
        self.columns.len() == CONSTRAINED_COLUMNS && self.columns.iter().all(|c| c.len() == witness_rows)
    }
}

/// Read-only view of the constrained columns' low-degree extension on D0, in
/// natural order (position p is the point x_p = 7·omega^p), for the AIR.
pub struct TraceLde<'a> {
    cols: &'a [Vec<Felt>],
    xs: &'a [Felt],
}

impl<'a> TraceLde<'a> {
    /// A view of `cols` (the LDE_SIZE values of each constrained column on
    /// D0, natural order) and of the points `xs` of D0. [`prove`] builds it;
    /// an AIR's tests can build one to check `composition_on_lde` against
    /// `AirV2::quotient_at_z`. `None` unless there are CONSTRAINED_COLUMNS
    /// columns and every slice has LDE_SIZE values.
    pub fn new(cols: &'a [Vec<Felt>], xs: &'a [Felt]) -> Option<Self> {
        let ok = cols.len() == CONSTRAINED_COLUMNS && cols.iter().all(|c| c.len() == LDE_SIZE) && xs.len() == LDE_SIZE;
        ok.then_some(TraceLde { cols, xs })
    }

    /// T_c(x_p).
    #[inline]
    pub fn cur(&self, c: usize, p: usize) -> Felt {
        self.cols[c][p]
    }
    /// T_c(g·x_p): g = omega^BLOWUP, so g·x_p is position p + BLOWUP.
    #[inline]
    pub fn next(&self, c: usize, p: usize) -> Felt {
        self.cols[c][(p + BLOWUP) & (LDE_SIZE - 1)]
    }
    /// x_p.
    #[inline]
    pub fn x(&self, p: usize) -> Felt {
        self.xs[p]
    }
    /// All the points of D0, natural order.
    pub fn points(&self) -> &[Felt] {
        self.xs
    }
}

/// The AIR's prover half (WP5 implements it for C6v2 and C7v2).
pub trait AirProver: AirV2 {
    /// Rows 0..WITNESS_ROWS of every constrained column carry the witness
    /// (gate rows included). Rows WITNESS_ROWS..TRACE_LEN are the column's
    /// mask rows, which no transition or boundary constraint reads (A4b).
    /// [`prove`] draws them from its `Csprng`; a `Trace` has no room for them,
    /// so no caller can supply them. [`prove`] refuses an AIR that leaves
    /// fewer than `zk::MASK_ROWS_MIN` = 150 of them (WITNESS_ROWS > 874).
    const WITNESS_ROWS: usize;

    /// The composition polynomial q = sum_i alpha_i C_i / Z_i + boundary
    /// terms, evaluated on D0 in natural order: LDE_SIZE values in F_p^3. It
    /// must agree with `AirV2::quotient_at_z` as a polynomial. [`prove`]
    /// interpolates it and refuses when its degree reaches
    /// COMPOSITION_DEGREE_BOUND (7,681): with a witness that breaks a
    /// constraint, C_i / Z_i is not a polynomial and the interpolant has full
    /// degree.
    fn composition_on_lde(
        lde: &TraceLde<'_>,
        alphas: &[Ext3; NUM_COMPOSITION_COEFFS],
        pi: &[Felt; PI_FELTS],
    ) -> Vec<Ext3>;
}

/// One chunk randomizer t_i: h_p = 73 coefficients in F_p^3 (HK24 eq. (9)).
pub type ChunkRandomizer = [Ext3; QUOTIENT_RANDOMIZER_LEN];

/// The constrained columns of TRACE_LEN rows: the caller's witness rows
/// 0..`witness_rows`, then the mask rows `witness_rows..TRACE_LEN` from the
/// CSPRNG, column by column. The caller's trace has no mask rows to offer
/// (`Trace::is_well_formed`), so every mask row is a fresh draw (SPEC §6.1,
/// §12.4 A1).
pub fn draw_mask_rows<R: Csprng>(trace: &Trace, witness_rows: usize, rng: &mut R) -> Vec<Vec<Felt>> {
    trace
        .columns
        .iter()
        .map(|w| {
            let mut c = vec![Felt::ZERO; TRACE_LEN];
            c[..witness_rows].copy_from_slice(w);
            rng.fill_felts(&mut c[witness_rows..]);
            c
        })
        .collect()
}

/// The FRI mask R: its MASK_COLUMNS coordinate columns, every one of the
/// TRACE_LEN rows drawn from the CSPRNG. R must be uniform on the whole FRI
/// degree bound (HK24 Lemma 2), so no row may be fixed.
pub fn draw_mask_columns<R: Csprng>(rng: &mut R) -> Vec<Vec<Felt>> {
    (0..MASK_COLUMNS)
        .map(|_| {
            let mut c = vec![Felt::ZERO; TRACE_LEN];
            rng.fill_felts(&mut c);
            c
        })
        .collect()
}

/// The k - 1 chunk randomizers t_1 .. t_(k-1), independent and uniform on
/// F_p^3[X] of degree < h_p.
pub fn draw_chunk_randomizers<R: Csprng>(rng: &mut R) -> [ChunkRandomizer; QUOTIENT_SEGMENTS - 1] {
    let mut out = [[Ext3::ZERO; QUOTIENT_RANDOMIZER_LEN]; QUOTIENT_SEGMENTS - 1];
    let mut buf = [Felt::ZERO; 3];
    for t in out.iter_mut() {
        for c in t.iter_mut() {
            rng.fill_felts(&mut buf);
            *c = Ext3::new(buf[0], buf[1], buf[2]);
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
/// https://eprint.iacr.org/2024/1037, with the stride m = n - h_p = 951 in
/// place of the paper's chunk size).
///
/// `q` holds q's coefficients, ascending, at most COMPOSITION_DEGREE_BOUND of
/// them. Blocks q_0 .. q_(k-2) take m coefficients each, and the top block
/// q_(k-1) takes the rest (fewer than n). With t[i] standing for the paper's
/// t_(i+1), the chunks are
///
///   ĉ_0 = q_0 + X^m·t[0],
///   ĉ_i = q_i - t[i-1] + X^m·t[i]   (1 <= i <= k-2),
///   ĉ_(k-1) = q_(k-1) - t[k-2],
///
/// so sum_i X^(i·m) ĉ_i = q exactly (the t terms telescope), and every chunk
/// has fewer than n coefficients. Each returned chunk has TRACE_LEN
/// coefficients, ascending.
pub fn randomized_split(
    q: &[Ext3],
    t: &[ChunkRandomizer; QUOTIENT_SEGMENTS - 1],
) -> Result<Vec<Vec<Ext3>>, Error> {
    if q.len() > COMPOSITION_DEGREE_BOUND {
        return Err(Error::Air);
    }
    let m = QUOTIENT_STRIDE;
    let k = QUOTIENT_SEGMENTS;
    let mut chunks: Vec<Vec<Ext3>> = (0..k).map(|_| vec![Ext3::ZERO; TRACE_LEN]).collect();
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
pub struct ProverInput<'a> {
    /// The witness rows of the constrained columns (no mask rows: [`prove`]
    /// draws them).
    pub trace: &'a Trace,
    pub public_inputs: &'a PublicInputs,
    /// The consuming program id.
    pub deployment: &'a [u8; 32],
    /// The key that will sign the consuming transaction.
    pub submitter: &'a [u8; 32],
}

/// The points of D0 (natural order) and their inverses for the lower half,
/// without one field inversion per point.
fn lde_points() -> (Vec<Felt>, Vec<Felt>) {
    let mut xs = Vec::with_capacity(LDE_SIZE);
    let mut x = SHIFT;
    for _ in 0..LDE_SIZE {
        xs.push(x);
        x *= OMEGA_LDE;
    }
    let omega_inv = OMEGA_LDE.inv().expect("a root of unity is non-zero");
    let mut xs_inv = Vec::with_capacity(PAIR_LEAVES);
    let mut v = SHIFT_INV;
    for _ in 0..PAIR_LEAVES {
        xs_inv.push(v);
        v *= omega_inv;
    }
    (xs, xs_inv)
}

/// sum_k c_k·w^k for base-field coefficients, from the powers of w.
fn eval_base_at(coeffs: &[Felt], pows: &[Ext3]) -> Ext3 {
    let mut acc = Ext3::ZERO;
    for (c, p) in coeffs.iter().zip(pows.iter()) {
        acc += p.mul_base(*c);
    }
    acc
}

/// sum_k c_k·w^k for extension coefficients, from the powers of w.
fn eval_ext_at(coeffs: &[Ext3], pows: &[Ext3]) -> Ext3 {
    let mut acc = Ext3::ZERO;
    for (c, p) in coeffs.iter().zip(pows.iter()) {
        acc += *c * *p;
    }
    acc
}

fn powers(w: Ext3, n: usize) -> Vec<Ext3> {
    let mut out = Vec::with_capacity(n);
    let mut p = Ext3::ONE;
    for _ in 0..n {
        out.push(p);
        p *= w;
    }
    out
}

fn put(out: &mut [u8], off: usize, bytes: &[u8]) {
    out[off..off + bytes.len()].copy_from_slice(bytes);
}

/// The FRI layer-0 function D̂ = D + R on D0 (SPEC §6.3, option B), with the
/// verifier's own formula (`deep::deep_fraction`) and one batch inversion of
/// the denominators over the domain.
fn deep_layer0(
    pre: &DeepPrecomp,
    co: &DeepCoeffs,
    xs: &[Felt],
    lde: &[Vec<Felt>],
    chunk_lde: &[Vec<Ext3>],
) -> Result<Vec<Ext3>, Error> {
    let mut nums = Vec::with_capacity(LDE_SIZE);
    let mut dens = Vec::with_capacity(LDE_SIZE);
    let mut masks = Vec::with_capacity(LDE_SIZE);
    for (p, &x) in xs.iter().enumerate() {
        let row: [Felt; TRACE_TREE_WIDTH] = core::array::from_fn(|c| lde[c][p]);
        let quot: [Ext3; QUOTIENT_SEGMENTS] = core::array::from_fn(|j| chunk_lde[j][p]);
        let (num, den) = deep_fraction(pre, co, x, &row, &quot);
        nums.push(num);
        dens.push(den);
        masks.push(mask_at(&row));
    }
    let inv = ntt::batch_inverse_ext(&dens).ok_or(Error::DeepDenominatorZero)?;
    Ok(nums.iter().zip(inv.iter()).zip(masks.iter()).map(|((n, i), r)| *n * *i + *r).collect())
}

/// Where a test can make the prover deviate from the protocol (feature
/// `test-air`). [`prove`] passes [`Honest`], whose hooks do nothing.
trait StepHook {
    /// Layer 5 in coefficient form, all FINAL_DOMAIN coefficients, before the
    /// prover's degree check (step 12).
    fn layer5_coeffs(&self, _coeffs: &mut [Ext3]) {}
    /// The final polynomial's FINAL_POLY_LEN coefficients, after the prover's
    /// degree check (step 12) and before the transcript absorbs them.
    fn final_poly(&self, _coeffs: &mut [Ext3]) {}
}

/// The protocol as SPEC.md §6.4 states it.
struct Honest;

impl StepHook for Honest {}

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
    FinalPolyCoeff { index: usize, delta: Ext3 },
    /// Add `delta` to coefficient `index` (FINAL_POLY_LEN <= index <
    /// FINAL_DOMAIN) of layer 5 before the prover's own degree check, as a
    /// wrong fold upstream would. That check (`Error::ProverInvariant`) must
    /// refuse, so nothing is published.
    Layer5AboveBound { index: usize, delta: Ext3 },
}

#[cfg(feature = "test-air")]
impl StepHook for Fault {
    fn layer5_coeffs(&self, coeffs: &mut [Ext3]) {
        if let Fault::Layer5AboveBound { index, delta } = *self {
            assert!((FINAL_POLY_LEN..FINAL_DOMAIN).contains(&index), "a coefficient above the bound");
            coeffs[index] += delta;
        }
    }
    fn final_poly(&self, coeffs: &mut [Ext3]) {
        if let Fault::FinalPolyCoeff { index, delta } = *self {
            coeffs[index] += delta;
        }
    }
}

/// [`prove`] with one deliberate defect (feature `test-air`, tests only).
#[cfg(feature = "test-air")]
pub fn prove_with_fault<A: AirProver, H: Sha256, R: Csprng>(
    input: &ProverInput<'_>,
    rng: &mut R,
    fault: Fault,
) -> Result<Vec<u8>, Error> {
    prove_steps::<A, H, R, Fault>(input, rng, &fault)
}

/// Build a proof of exactly `layout::PROOF_BYTES` bytes (SPEC.md §6.4).
///
/// Refuses (and publishes nothing) when the trace is not the AIR's witness
/// rows (`Trace::is_well_formed`), when the public inputs name another circuit
/// than `A` or carry non-zero padding, and when the composition polynomial
/// reaches COMPOSITION_DEGREE_BOUND, which is what a witness that breaks the
/// AIR produces.
pub fn prove<A: AirProver, H: Sha256, R: Csprng>(input: &ProverInput<'_>, rng: &mut R) -> Result<Vec<u8>, Error> {
    prove_steps::<A, H, R, Honest>(input, rng, &Honest)
}

fn prove_steps<A: AirProver, H: Sha256, R: Csprng, K: StepHook>(
    input: &ProverInput<'_>,
    rng: &mut R,
    hook: &K,
) -> Result<Vec<u8>, Error> {
    // The AIR must leave every constrained column at least MASK_ROWS_MIN = 150
    // mask rows (A4b), and the caller's trace must be its witness rows.
    if A::WITNESS_ROWS > crate::zk::MAX_WITNESS_ROWS || !input.trace.is_well_formed(A::WITNESS_ROWS) {
        return Err(Error::Air);
    }
    // The statement names the circuit; the AIR must be that circuit's.
    if input.public_inputs.circuit_id() != A::CIRCUIT_ID {
        return Err(Error::PublicInputs);
    }
    let pi = input.public_inputs.to_felts()?;
    if pi[A::NUM_PUBLIC_INPUTS..].iter().any(|v| !v.is_zero()) {
        return Err(Error::PublicInputs);
    }

    // 1. The statement salt and the salted digest.
    let mut statement_salt = [0u8; 32];
    rng.fill_bytes(&mut statement_salt);
    let digest = crate::statement::digest::<H>(input.public_inputs, input.deployment, input.submitter, &statement_salt)?;

    // 2. The prover's own randomness, in the documented order: the mask rows
    //    of the constrained columns, R's columns, the chunk randomizers, the
    //    leaf-salt seed.
    let columns = draw_mask_rows(input.trace, A::WITNESS_ROWS, rng);
    let mask_columns = draw_mask_columns(rng);
    let randomizers = draw_chunk_randomizers(rng);
    let seed = draw_salt_seed(rng);

    // 3. The 34 trace-tree columns to coefficients (inverse NTT on H), then
    //    their LDE on D0 = 7·<omega>.
    let mut trace_coeffs: Vec<Vec<Felt>> = Vec::with_capacity(TRACE_TREE_WIDTH);
    for mut c in columns.into_iter().chain(mask_columns) {
        ntt::intt(&mut c, OMEGA_TRACE);
        trace_coeffs.push(c);
    }
    let lde: Vec<Vec<Felt>> = trace_coeffs.iter().map(|c| ntt::coset_evaluate(c, LDE_LOG2, SHIFT)).collect();
    let (xs, xs_inv) = lde_points();

    // 4. The trace tree over salted pair leaves; commit its cap. R is inside.
    let mut lo = [0u8; ROW_BYTES];
    let mut hi = [0u8; ROW_BYTES];
    let trace_leaves: Vec<[u8; 32]> = (0..PAIR_LEAVES)
        .map(|j| {
            for (c, col) in lde.iter().enumerate() {
                lo[c * FELT_BYTES..(c + 1) * FELT_BYTES].copy_from_slice(&col[j].to_le_bytes());
                hi[c * FELT_BYTES..(c + 1) * FELT_BYTES].copy_from_slice(&col[j + PAIR_LEAVES].to_le_bytes());
            }
            let salt = leaf_salt::<H>(&seed, tree_id::TRACE, j as u32);
            salted_leaf_hash::<H>(tree_id::TRACE, &salt, &lo, &hi)
        })
        .collect();
    let trace_tree = CapTree::build::<H>(trace_leaves);
    let trace_cap = trace_tree.cap_bytes();
    let mut ts = StarkTranscript::<H>::new(&digest, transcript_params())?;
    ts.commit_trace(&trace_cap)?;

    // 5. The composition coefficients.
    let mut alphas = [Ext3::ZERO; NUM_COMPOSITION_COEFFS];
    ts.draw_composition_coeffs(&mut alphas)?;

    // 6. q from the AIR, its degree checked, the randomized split, the chunks' LDE.
    let view = TraceLde { cols: &lde[..CONSTRAINED_COLUMNS], xs: &xs };
    let q_evals = A::composition_on_lde(&view, &alphas, &pi);
    if q_evals.len() != LDE_SIZE {
        return Err(Error::Air);
    }
    let mut q = ntt::coset_interpolate_ext(&q_evals, SHIFT);
    if q[COMPOSITION_DEGREE_BOUND..].iter().any(|c| !c.is_zero()) {
        return Err(Error::Air);
    }
    q.truncate(COMPOSITION_DEGREE_BOUND);
    let chunks = randomized_split(&q, &randomizers)?;
    let chunk_lde: Vec<Vec<Ext3>> = chunks.iter().map(|c| ntt::coset_evaluate_ext(c, LDE_LOG2, SHIFT)).collect();

    // 7. The quotient tree over salted pair leaves; commit its cap.
    let mut qlo = [0u8; QROW_BYTES];
    let mut qhi = [0u8; QROW_BYTES];
    let quot_leaves: Vec<[u8; 32]> = (0..PAIR_LEAVES)
        .map(|j| {
            for (k, col) in chunk_lde.iter().enumerate() {
                qlo[k * EXT_BYTES..(k + 1) * EXT_BYTES].copy_from_slice(&col[j].to_bytes());
                qhi[k * EXT_BYTES..(k + 1) * EXT_BYTES].copy_from_slice(&col[j + PAIR_LEAVES].to_bytes());
            }
            let salt = leaf_salt::<H>(&seed, tree_id::QUOTIENT, j as u32);
            salted_leaf_hash::<H>(tree_id::QUOTIENT, &salt, &qlo, &qhi)
        })
        .collect();
    let quot_tree = CapTree::build::<H>(quot_leaves);
    let quot_cap = quot_tree.cap_bytes();
    ts.commit_quotient(&quot_cap)?;

    // 8. z; T_c(z), T_c(z·g) (constrained columns only, not R) and ĉ_j(z),
    //    from the COMMITTED polynomials (v1's B1 rule).
    let z = ts.draw_ood_point()?;
    let z_pows = powers(z, TRACE_LEN);
    let zg_pows = powers(z.mul_base(OMEGA_TRACE), TRACE_LEN);
    let frame = OodFrame {
        cur: core::array::from_fn(|c| eval_base_at(&trace_coeffs[c], &z_pows)),
        next: core::array::from_fn(|c| eval_base_at(&trace_coeffs[c], &zg_pows)),
        quot: core::array::from_fn(|j| eval_ext_at(&chunks[j], &z_pows)),
    };
    let mut ood = vec![0u8; OOD_BYTES];
    for (i, v) in frame.cur.iter().chain(frame.next.iter()).chain(frame.quot.iter()).enumerate() {
        put(&mut ood, i * EXT_BYTES, &v.to_bytes());
    }
    ts.absorb_ood_evals(&ood)?;

    // 9. The DEEP coefficients (40 under option B, beta_0 last).
    let mut d = [Ext3::ZERO; NUM_DEEP_COEFFS];
    ts.draw_deep_coeffs(&mut d)?;
    let co = DeepCoeffs::from_draw(&d);
    let pre = DeepPrecomp::new(z, OMEGA_TRACE, &frame, &co)?;

    // 10. D̂ = D + R on D0.
    let layer0 = deep_layer0(&pre, &co, &xs, &lde, &chunk_lde)?;

    // 11. Fold 0 into layer 1, then commit, draw and fold layers 1..=4.
    let mut cur: Vec<Ext3> = (0..PAIR_LEAVES)
        .map(|j| fold_pair(layer0[j], layer0[j + PAIR_LEAVES], xs_inv[j], co.beta0))
        .collect();
    let omega_inv = OMEGA_LDE.inv().expect("a root of unity is non-zero");
    let mut layers: Vec<Vec<Ext3>> = Vec::with_capacity(FRI_COMMITTED_LAYERS);
    let mut fri_trees: Vec<CapTree> = Vec::with_capacity(FRI_COMMITTED_LAYERS);
    let mut fri_caps: Vec<Vec<u8>> = Vec::with_capacity(FRI_COMMITTED_LAYERS);
    for i in 1..=FRI_COMMITTED_LAYERS {
        let half = cur.len() / 2;
        debug_assert_eq!(cur.len(), fri_layer_size(i));
        let leaves: Vec<[u8; 32]> =
            (0..half).map(|pos| leaf_hash::<H>(tree_id::fri(i), &cur[pos].to_bytes(), &cur[pos + half].to_bytes())).collect();
        let tree = CapTree::build::<H>(leaves);
        let cap = tree.cap_bytes();
        ts.commit_fri_layer(&cap)?;
        let beta = ts.draw_fri_fold()?;
        // The point of position pos in layer i is (7·omega^pos)^(2^i).
        let step = omega_inv.exp(1u64 << i);
        let mut y_inv = SHIFT_INV.exp(1u64 << i);
        let mut next = Vec::with_capacity(half);
        for pos in 0..half {
            next.push(fold_pair(cur[pos], cur[pos + half], y_inv, beta));
            y_inv *= step;
        }
        layers.push(core::mem::replace(&mut cur, next));
        fri_trees.push(tree);
        fri_caps.push(cap);
    }

    // 12. Layer 5 (1,024 points on 7^32·<g>) to coefficients; the prover-side
    //     twin of the degree bound: coefficients 32 and above are zero.
    debug_assert_eq!(cur.len(), FINAL_DOMAIN);
    let mut final_coeffs = ntt::coset_interpolate_ext(&cur, SHIFT.exp(1u64 << FRI_FOLDS));
    hook.layer5_coeffs(&mut final_coeffs);
    if final_coeffs[FINAL_POLY_LEN..].iter().any(|c| !c.is_zero()) {
        return Err(Error::ProverInvariant);
    }
    hook.final_poly(&mut final_coeffs[..FINAL_POLY_LEN]);
    let mut final_bytes = vec![0u8; FINAL_POLY_BYTES];
    for (i, c) in final_coeffs[..FINAL_POLY_LEN].iter().enumerate() {
        put(&mut final_bytes, i * EXT_BYTES, &c.to_bytes());
    }
    ts.absorb_fri_final_poly(&final_bytes)?;

    // 13. Grinding, then the query positions.
    let nonce = ts.grind()?;
    let mut positions = [0u64; NUM_QUERIES];
    ts.draw_query_positions(&mut positions)?;

    // 14. Serialise: the header, then the queries in draw order.
    let mut out = vec![0u8; PROOF_BYTES];
    put(&mut out, H_MAGIC, &MAGIC);
    put(&mut out, H_VERSION, &VERSION.to_le_bytes());
    put(&mut out, H_SHAPE, &SHAPE_R.to_le_bytes());
    put(&mut out, H_SALT, &statement_salt);
    put(&mut out, H_TRACE_CAP, &trace_cap);
    put(&mut out, H_QUOTIENT_CAP, &quot_cap);
    put(&mut out, H_OOD, &ood);
    for (i, cap) in fri_caps.iter().enumerate() {
        put(&mut out, h_fri_cap(i + 1), cap);
    }
    put(&mut out, H_FINAL_POLY, &final_bytes);
    put(&mut out, H_POW_NONCE, &nonce.to_le_bytes());

    for (q, &position) in positions.iter().enumerate() {
        let base = query_offset(q);
        let j = (position as usize) % PAIR_LEAVES;
        for (c, col) in lde.iter().enumerate() {
            put(&mut out, base + Q_TRACE_LO + c * FELT_BYTES, &col[j].to_le_bytes());
            put(&mut out, base + Q_TRACE_HI + c * FELT_BYTES, &col[j + PAIR_LEAVES].to_le_bytes());
        }
        put(&mut out, base + Q_TRACE_SALT, &leaf_salt::<H>(&seed, tree_id::TRACE, j as u32));
        put(&mut out, base + Q_TRACE_PATH, &trace_tree.path(j));
        for (k, col) in chunk_lde.iter().enumerate() {
            put(&mut out, base + Q_QUOT_LO + k * EXT_BYTES, &col[j].to_bytes());
            put(&mut out, base + Q_QUOT_HI + k * EXT_BYTES, &col[j + PAIR_LEAVES].to_bytes());
        }
        put(&mut out, base + Q_QUOT_SALT, &leaf_salt::<H>(&seed, tree_id::QUOTIENT, j as u32));
        put(&mut out, base + Q_QUOT_PATH, &quot_tree.path(j));
        // FRI: fold 0 lands on position j of layer 1; at each committed layer
        // the proof carries the slot the verifier does not compute.
        let mut pos = j;
        for (i, (layer, tree)) in layers.iter().zip(fri_trees.iter()).enumerate() {
            let half = layer.len() / 2;
            let (pair, sibling) = if pos < half { (pos, layer[pos + half]) } else { (pos - half, layer[pos - half]) };
            put(&mut out, base + q_fri_sibling(i + 1), &sibling.to_bytes());
            put(&mut out, base + q_fri_path(i + 1), &tree.path(pair));
            pos = pair;
        }
    }

    // 15. The mask rows, R, the randomizers and the seed are dropped with this
    //     frame; no other proof reuses them.
    Ok(out)
}
