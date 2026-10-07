//! Shared fixtures of the VJS tests: deterministic secrets, a sparse note tree,
//! the scenarios of SPEC-DELTA-V2-VALUE (payment, merge, deposit note, exit,
//! claim, refund, abandon) and SPEC-DELTA-SUBSCRIPTIONS (envelope creation,
//! draw, take-back), and proving helpers on profiles V48 and V36.
#![allow(dead_code)]

use std::collections::HashMap;

use p01_compact_v2::prover::{prove, Csprng, ProverInput, Trace};
use p01_compact_v2::shape::Shape;
use p01_compact_v2::statement::PublicStatement;
use p01_compact_v2::test_air::HashDrbg;
use p01_compact_v2::verify::verify_proof;
use p01_compact_v2::Error;
use p01_ext3::Felt;
use p01_poseidon2::tree::ZEROS_V2;
use p01_transcript_v2::{Sha256, Sha2Backend as H};
use p01_vjs::native::{self, digest_felts, Input, Output, Public, Witness, D4, DEPTH};
use p01_vjs::trace::{build, Built, Hooks};
use p01_vjs::VjsAir;

pub const DEPLOYMENT: [u8; 32] = [0xD5; 32];
pub const SUBMITTER: [u8; 32] = [0x5B; 32];

/// The launch constants of SPEC-DELTA-V2-VALUE 7.6 (nullifier-tree mode).
pub const V_MIN: u64 = 2_250_000;
pub const V_MIN_BUCKETS: u64 = 3_100_000;
pub const FEE: u64 = 650_000;
pub const C_NOTE: u64 = 10_000_000_000;
pub const ASSET: u64 = 1;
pub const T_LO: u64 = 400_000_000;
pub const EPOCH: u64 = 9_000;
pub const T_HI: u64 = T_LO + 2 * EPOCH;

/// A felt stream from a label (SHA-256 in counter mode, rejection sampling).
pub struct Felts {
    tag: Vec<u8>,
    n: u64,
}

impl Felts {
    pub fn new(tag: &str) -> Self {
        Felts { tag: tag.as_bytes().to_vec(), n: 0 }
    }
    pub fn next(&mut self) -> Felt {
        loop {
            let h = H::hashv(&[b"vjs-tests", &self.tag, &self.n.to_le_bytes()]);
            self.n += 1;
            let v = u64::from_le_bytes(h[..8].try_into().unwrap());
            if let Some(x) = Felt::from_canonical(v) {
                return x;
            }
        }
    }
    pub fn arr<const N: usize>(&mut self) -> [Felt; N] {
        core::array::from_fn(|_| self.next())
    }
}

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

/// A sparse depth-22 tree holding `leaves` (position, leaf); every other
/// position is the empty leaf. Returns the root and each leaf's 22 siblings.
pub fn tree(leaves: &[(u32, D4)]) -> (D4, Vec<[D4; DEPTH]>) {
    let zeros: Vec<D4> = ZEROS_V2.iter().map(digest_felts).collect();
    let mut level: HashMap<u32, D4> = leaves.iter().copied().collect();
    let mut sibs = vec![[[Felt::ZERO; 4]; DEPTH]; leaves.len()];
    for l in 0..DEPTH {
        for (k, &(pos, _)) in leaves.iter().enumerate() {
            let me = pos >> l;
            sibs[k][l] = *level.get(&(me ^ 1)).unwrap_or(&zeros[l]);
        }
        let mut up: HashMap<u32, D4> = HashMap::new();
        for &p in level.keys() {
            let parent = p >> 1;
            if up.contains_key(&parent) {
                continue;
            }
            let left = *level.get(&(parent << 1)).unwrap_or(&zeros[l]);
            let right = *level.get(&((parent << 1) | 1)).unwrap_or(&zeros[l]);
            up.insert(parent, native::node(&left, &right));
        }
        level = up;
    }
    let root = *level.get(&0).unwrap();
    (root, sibs)
}

/// The prover's own key: sk and nk.
pub fn key(tag: &str) -> (D4, D4) {
    let sk = Felts::new(&format!("sk-{tag}")).arr::<4>();
    (sk, native::nk(&sk))
}

/// A Styx-key input note of value v owned by nk (okind 0), created by a VJS
/// (kind 0, s = r) or a deposit (kind 1, s = 0).
pub fn styx_input(tag: &str, v: u64, kind: u64, idx: u32) -> Input {
    let mut r = Felts::new(tag);
    let rr: [Felt; 8] = r.arr();
    Input {
        v,
        kind,
        okind: 0,
        rb: 0,
        d: f(3),
        beta: r.arr(),
        pk: [Felt::ZERO; 5],
        o_ref: [Felt::ZERO; 4],
        t_exp: Felt::ZERO,
        rho: r.arr(),
        psi: r.arr(),
        r: rr,
        s: if kind == 1 { [Felt::ZERO; 8] } else { rr },
        idx,
        siblings: [[Felt::ZERO; 4]; DEPTH],
    }
}

/// A dummy input: v = 0, okind 0, idx 0, fresh secrets.
pub fn dummy_input(tag: &str) -> Input {
    let mut d = styx_input(tag, 0, 0, 0);
    d.siblings = [[Felt::ZERO; 4]; DEPTH];
    d
}

pub fn output(tag: &str, v: u64, okind: u64) -> Output {
    let mut r = Felts::new(&format!("out-{tag}"));
    Output { v, okind, o: r.arr(), psi: r.arr(), r: r.arr() }
}

pub fn base_public() -> Public {
    Public {
        root: [Felt::ZERO; 4],
        nf: [[Felt::ZERO; 4]; 2],
        cm: [[Felt::ZERO; 4]; 2],
        a: ASSET,
        v_out: 0,
        fee: FEE,
        c_note: C_NOTE,
        b_dep: 1_000,
        b_exit: 1_000,
        t_lo: T_LO,
        t_hi: T_HI,
        pk: [Felt::ZERO; 5],
        ext: Felts::new("ext").arr(),
        v_min: V_MIN,
        g: 3,
        era: 1,
    }
}

/// A witness and its statement.
#[derive(Clone, Copy, Debug)]
pub struct Scenario {
    pub w: Witness,
    pub p: Public,
}

impl Scenario {
    /// Put the real inputs in one tree (positions as their idx) and fill the
    /// derived public inputs.
    pub fn finish(mut self) -> Self {
        let nk = native::nk(&self.w.sk);
        let real: Vec<usize> = (0..2).filter(|&i| !self.w.inputs[i].is_dummy()).collect();
        let leaves: Vec<(u32, D4)> = real.iter().map(|&i| (self.w.inputs[i].idx, self.w.inputs[i].leaf(&nk, self.p.a))).collect();
        if !leaves.is_empty() {
            let (_, sibs) = tree(&leaves);
            for (k, &i) in real.iter().enumerate() {
                self.w.inputs[i].siblings = sibs[k];
            }
        }
        self.p = native::derive_public(&self.w, &self.p);
        self
    }

    pub fn check(&self) -> Result<(), native::Violation> {
        native::check(&self.w, &self.p)
    }
}

/// A payment: one real note of 1 SOL (slot 1), a dummy (slot 2); the payee's
/// note and the change.
pub fn payment() -> Scenario {
    let (sk, _) = key("alice");
    let v_in = 1_000_000_000;
    let pay = 300_000_000;
    let w = Witness {
        sk,
        inputs: [styx_input("alice-note", v_in, 0, 17), dummy_input("alice-dummy")],
        outputs: [output("bob", pay, 0), output("alice-change", v_in - pay - FEE, 0)],
        delta: 0,
    };
    Scenario { w, p: base_public() }.finish()
}

/// Two real inputs (a merge), one of them a deposit note (kind 1), into one
/// note and a zero-value dummy output.
pub fn merge() -> Scenario {
    let (sk, _) = key("carol");
    let (a, b) = (50_000_000, 5_000_000);
    let w = Witness {
        sk,
        inputs: [styx_input("carol-1", a, 0, 40), styx_input("carol-dep", b, 1, 41)],
        outputs: [output("carol-merged", a + b - FEE, 0), output("carol-zero", 0, 0)],
        delta: 0,
    };
    Scenario { w, p: base_public() }.finish()
}

/// An exit of 0.5 SOL to a public address, change below V_min abandoned.
pub fn exit_with_abandon() -> Scenario {
    let (sk, _) = key("dave");
    let v_in = 700_000_000;
    let v_out = 500_000_000;
    let delta = 1_234_567;
    let change = v_in - v_out - FEE - delta;
    let w = Witness {
        sk,
        inputs: [styx_input("dave-note", v_in, 0, 7), dummy_input("dave-dummy")],
        outputs: [output("dave-change", change, 0), output("dave-zero", 0, 0)],
        delta,
    };
    let mut p = base_public();
    p.v_out = v_out;
    Scenario { w, p }.finish()
}

/// An address-bound claim note (okind 1) spent through the claim branch
/// (rb 0) with pk = PK, before t_exp.
pub fn claim() -> Scenario {
    let (sk, nk) = key("bob");
    let (_, nk_a) = key("alice");
    let mut r = Felts::new("claim");
    let pk: [Felt; 5] = core::array::from_fn(|k| if k < 4 { f(0x00FF_FFFF_FFFF_FFFF & r.next().as_u64()) } else { f(0xABCD) });
    let beta_ref: [Felt; 12] = r.arr();
    let o_ref = native::owner(&nk_a, f(9), &beta_ref);
    let t_exp = f(T_HI + 50_000);
    let mut inp = styx_input("claim-note", 80_000_000, 0, 5);
    inp.okind = 1;
    inp.rb = 0;
    inp.pk = pk;
    inp.o_ref = o_ref;
    inp.t_exp = t_exp;
    // The claimer's own d and beta enter T1 (unused by the claim branch).
    let _ = nk;
    let w = Witness {
        sk,
        inputs: [inp, dummy_input("bob-dummy")],
        outputs: [output("bob-claimed", 80_000_000 - FEE, 0), output("bob-zero", 0, 0)],
        delta: 0,
    };
    let mut p = base_public();
    p.pk = pk;
    Scenario { w, p }.finish()
}

/// The refund branch (rb 1) of an address-bound note: the payer proves
/// o_ref = T1 (its own owner digest with d_ref, beta_ref), after t_exp.
pub fn refund() -> Scenario {
    let (sk, nk) = key("alice");
    let mut r = Felts::new("refund");
    let d_ref = f(9);
    let beta_ref: [Felt; 12] = r.arr();
    let o_ref = native::owner(&nk, d_ref, &beta_ref);
    let mut inp = styx_input("refund-note", 80_000_000, 0, 6);
    inp.okind = 1;
    inp.rb = 1;
    inp.d = d_ref;
    inp.beta = beta_ref;
    inp.pk = r.arr();
    inp.o_ref = o_ref;
    inp.t_exp = f(T_LO - 5);
    let w = Witness {
        sk,
        inputs: [inp, dummy_input("alice-dummy-2")],
        outputs: [output("alice-refunded", 80_000_000 - FEE, 0), output("alice-zero", 0, 0)],
        delta: 0,
    };
    Scenario { w, p: base_public() }.finish()
}

/// A monthly envelope (okind 2) of price P, owner S_265(o_S ‖ 0 ‖ o_M ‖ t_due).
pub struct Envelope {
    pub nk_s: D4,
    pub sk_s: D4,
    pub d_s: Felt,
    pub beta_s: [Felt; 12],
    pub o_s: D4,
    /// The drawer's key (anyone holding the opening, our relayer): its T1 plays no part in a draw (decision 92).
    pub sk_d: D4,
    pub d_m: Felt,
    pub beta_m: [Felt; 12],
    /// The merchant's Ed25519 key, 5 limbs (4 of 56 bits, the top one of 32): the draw's PK, fixed in the envelope.
    pub pk_m: [Felt; 5],
    pub t_due: Felt,
}

pub fn envelope(tag: &str, t_due: u64) -> Envelope {
    let (sk_s, nk_s) = key(&format!("subscriber-{tag}"));
    let (sk_d, _) = key(&format!("service-{tag}"));
    let mut r = Felts::new(&format!("env-{tag}"));
    let (d_s, beta_s) = (f(21), r.arr());
    let (d_m, beta_m) = (f(22), r.arr());
    let o_s = native::owner(&nk_s, d_s, &beta_s);
    let pk_m: [Felt; 5] = core::array::from_fn(|k| if k < 4 { f(0x00FF_FFFF_FFFF_FFFF & r.next().as_u64()) } else { f(0x5EED) });
    Envelope { nk_s, sk_s, d_s, beta_s, o_s, sk_d, d_m, beta_m, pk_m, t_due: f(t_due) }
}

impl Envelope {
    /// The envelope as an input note, spent by the take-back (rb 0 before t_due, rb 2 from t_due + G) or the draw
    /// (rb 1). T2 absorbs (o_S, pk_M4) at positions 0..4 and pk_M0..3 at 5..8 (decision 92).
    pub fn input(&self, tag: &str, price: u64, idx: u32, rb: u64) -> Input {
        let mut inp = styx_input(tag, price, 0, idx);
        inp.okind = 2;
        inp.rb = rb;
        inp.pk = [self.o_s[0], self.o_s[1], self.o_s[2], self.o_s[3], self.pk_m[4]];
        inp.o_ref = [self.pk_m[0], self.pk_m[1], self.pk_m[2], self.pk_m[3]];
        inp.t_exp = self.t_due;
        if rb == 1 {
            inp.d = self.d_m;
            inp.beta = self.beta_m;
        } else {
            inp.d = self.d_s;
            inp.beta = self.beta_s;
        }
        inp
    }
    pub fn owner(&self) -> D4 {
        self.input("owner", 0, 0, 0).t2()
    }
    /// The statement of a draw names the merchant's key as PK.
    pub fn draw_public(&self) -> Public {
        Public { pk: self.pk_m, ..base_public() }
    }
}

/// A creation: the subscriber pays one period into an envelope (output 1,
/// okind' 2) and keeps the change.
pub fn envelope_creation() -> Scenario {
    let env = envelope("create", T_HI + 100_000);
    let price = 50_000_000;
    let v_in = 200_000_000;
    let mut env_out = output("envelope", price, 2);
    env_out.o = env.owner();
    let w = Witness {
        sk: env.sk_s,
        inputs: [styx_input("sub-note", v_in, 0, 9), dummy_input("sub-dummy")],
        outputs: [env_out, output("sub-change", v_in - price - FEE, 0)],
        delta: 0,
    };
    Scenario { w, p: base_public() }.finish()
}

/// A draw: the service spends a begun envelope (t_lo >= t_due, rb 1).
pub fn envelope_draw() -> Scenario {
    let env = envelope("draw", T_LO - 1_000);
    let price = 50_000_000;
    let w = Witness {
        sk: env.sk_d,
        inputs: [env.input("env-in", price, 12, 1), dummy_input("svc-dummy")],
        outputs: [output("svc-note", price - FEE, 0), output("svc-zero", 0, 0)],
        delta: 0,
    };
    Scenario { w, p: env.draw_public() }.finish()
}

/// A take-back: the subscriber spends an envelope before its due slot (rb 0).
pub fn envelope_take_back() -> Scenario {
    let env = envelope("takeback", T_HI + 500_000);
    let price = 50_000_000;
    let w = Witness {
        sk: env.sk_s,
        inputs: [env.input("env-tb", price, 13, 0), dummy_input("sub-dummy-2")],
        outputs: [output("sub-back", price - FEE, 0), output("sub-zero", 0, 0)],
        delta: 0,
    };
    Scenario { w, p: base_public() }.finish()
}

/// Every honest scenario, by name.
pub fn scenarios() -> Vec<(&'static str, Scenario)> {
    vec![
        ("payment", payment()),
        ("merge", merge()),
        ("exit_with_abandon", exit_with_abandon()),
        ("claim", claim()),
        ("refund", refund()),
        ("envelope_creation", envelope_creation()),
        ("envelope_draw", envelope_draw()),
        ("envelope_take_back", envelope_take_back()),
    ]
}

pub fn statement<S: Shape>(p: &Public) -> PublicStatement<S> {
    let limbs = p.to_limbs();
    let mut l = <S::PiLimbs as p01_compact_v2::shape::FixedArray<u64>>::filled(0);
    l.as_mut().copy_from_slice(&limbs);
    PublicStatement::new(p01_compact_v2::params::CIRCUIT_VJS, l)
}

pub fn rng(tag: &str) -> HashDrbg {
    HashDrbg::new(H::hashv(&[b"vjs-proof", tag.as_bytes()]))
}

/// Prove the trace of a built witness (its statement: the built public inputs).
pub fn prove_built<S: Shape>(b: &Built, tag: &str) -> Result<Vec<u8>, Error> {
    prove_trace::<S>(&b.trace, &b.public, &mut rng(tag))
}

pub fn prove_trace<S: Shape>(trace: &Trace, p: &Public, rng: &mut impl Csprng) -> Result<Vec<u8>, Error> {
    let st = statement::<S>(p);
    let input = ProverInput { trace, public_inputs: &st, deployment: &DEPLOYMENT, submitter: &SUBMITTER };
    prove::<VjsAir<S>, H, _>(&input, rng)
}

pub fn verify<S: Shape>(proof: &[u8], p: &Public) -> Result<(u16, [u8; 32]), Error> {
    verify_proof::<VjsAir<S>, H>(proof, &statement::<S>(p), &DEPLOYMENT, &SUBMITTER)
}

/// Build a scenario's trace with hooks.
pub fn built(sc: &Scenario, hooks: &mut Hooks) -> Built {
    build(&sc.w, &sc.p, hooks)
}

pub fn honest(sc: &Scenario) -> Built {
    built(sc, &mut Hooks::default())
}

pub mod faults;

/// Slot of sub-slot k of input i, and of output j.
pub fn sl(i: usize, k: u8) -> usize {
    p01_vjs::layout::input_base(i) + k as usize
}
pub fn so(j: usize, k: u8) -> usize {
    p01_vjs::layout::output_base(j) + k as usize
}

/// A payment from one note of `v_in` (slot 1; slot 2 a dummy) to two outputs
/// (value, okind'), with an abandoned `delta`, an exit `v_out`, fee FEE and
/// the note minimum `v_min`. The balance is the caller's.
pub fn pay(v_in: u64, outs: [(u64, u64); 2], delta: u64, v_out: u64, v_min: u64) -> Scenario {
    let (sk, _) = key("erin");
    let w = Witness {
        sk,
        inputs: [styx_input("erin-note", v_in, 0, 23), dummy_input("erin-dummy")],
        outputs: [output("erin-o1", outs[0].0, outs[0].1), output("erin-o2", outs[1].0, outs[1].1)],
        delta,
    };
    let mut p = base_public();
    p.v_out = v_out;
    p.v_min = v_min;
    Scenario { w, p }.finish()
}

/// Two dummy inputs, two zero outputs, no fee: a VJS with no real input.
pub fn two_dummies() -> Scenario {
    let (sk, _) = key("nobody");
    let w = Witness {
        sk,
        inputs: [dummy_input("nobody-1"), dummy_input("nobody-2")],
        outputs: [output("nobody-o1", 0, 0), output("nobody-o2", 0, 0)],
        delta: 0,
    };
    let mut p = base_public();
    p.fee = 0;
    Scenario { w, p }.finish()
}

/// Two envelopes of one key spent in one VJS, by the take-back (rb 0, the
/// subscriber's key) or the draw (rb 1, the service's key).
pub fn two_envelopes(rb: u64) -> Scenario {
    let price = 50_000_000;
    let (t1, t2) = if rb == 0 { (T_HI + 1_000, T_HI + 2_000) } else { (T_LO - 10, T_LO - 20) };
    let e1 = envelope("two", t1);
    let mut e2 = envelope("two", t2);
    e2.t_due = f(t2);
    let w = Witness {
        sk: if rb == 0 { e1.sk_s } else { e1.sk_d },
        inputs: [e1.input("two-1", price, 30, rb), e2.input("two-2", price, 31, rb)],
        outputs: [output("two-out", 2 * price - FEE, 0), output("two-zero", 0, 0)],
        delta: 0,
    };
    Scenario { w, p: if rb == 1 { e1.draw_public() } else { base_public() } }.finish()
}

/// The honest scenarios and the contrasting witnesses of M8 (SPEC-DELTA-V2-VALUE
/// 12.5, with SPEC-DELTA-SUBSCRIPTIONS 2.13): outputs of V_min, large amounts,
/// an input of 2^40 - 1, delta 0 and V_min - 1, real and dummy inputs and
/// outputs, and the draw and take-back of one and of two envelopes.
pub fn contrasting() -> Vec<(&'static str, Scenario)> {
    let top = (1u64 << 40) - 1;
    let mut v = scenarios();
    v.push(("small amounts", pay(10_000_000, [(V_MIN, 0), (10_000_000 - V_MIN - FEE, 0)], 0, 0, V_MIN)));
    v.push(("large amounts", pay(9_000_000_000, [(8_000_000_000, 0), (1_000_000_000 - FEE, 0)], 0, 0, V_MIN)));
    v.push(("largest abandon", pay(900_000_000, [(300_000_000, 0), (900_000_000 - 300_000_000 - FEE - (V_MIN - 1), 0)], V_MIN - 1, 0, V_MIN)));
    v.push(("input 2^40 - 1", pay(top, [(C_NOTE, 0), (C_NOTE, 0)], 0, top - 2 * C_NOTE - FEE, V_MIN)));
    v.push(("two dummies", two_dummies()));
    v.push(("draw of two", two_envelopes(1)));
    v.push(("take-back of two", two_envelopes(0)));
    v
}
