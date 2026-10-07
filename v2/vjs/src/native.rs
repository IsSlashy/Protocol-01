//! The relation R_VJS computed natively: the hashes of SPEC-DELTA-V2-VALUE
//! 3 and 4 (with domain 265 of SPEC-DELTA-SUBSCRIPTIONS 2.2), the witness and
//! public-input types of 5.1 and 5.2, and a check of C1 to C12 outside any
//! proof. The witness builder (`trace.rs`) and the tests use it; the AIR does
//! not (its constraints are in `constraints.rs`).

use crate::p2::{dom, len};
use p01_ext3::Felt;
use p01_poseidon2::hash::{hash_elements, Digest, Domain};
use p01_poseidon2::tree;

pub type D4 = [Felt; 4];
pub const DEPTH: usize = tree::DEPTH;

fn f(v: u64) -> Felt {
    Felt::from_u64_reduced(v)
}

/// S_domain(m): the padded sponge of p01-poseidon2 over canonical felts.
pub fn sponge(domain: u64, m: &[Felt]) -> D4 {
    let mut buf = [0u64; 32];
    assert!(m.len() <= buf.len());
    for (b, x) in buf.iter_mut().zip(m.iter()) {
        *b = x.as_u64();
    }
    let d = hash_elements(Domain::sponge(domain).expect("an application domain"), &buf[..m.len()])
        .expect("canonical felts");
    digest_felts(&d)
}

pub fn digest_felts(d: &Digest) -> D4 {
    d.limbs().map(|l| Felt::from_canonical(l).expect("a digest limb is canonical"))
}

fn to_digest(x: &D4) -> Digest {
    Digest::from_limbs(x.map(|v| v.as_u64())).expect("canonical")
}

/// A Merkle node: compress(left, right).
pub fn node(left: &D4, right: &D4) -> D4 {
    digest_felts(&tree::compress(&to_digest(left), &to_digest(right)))
}

/// The root from a leaf, its position and its 22 siblings (bit l of `idx` set:
/// the current node is the right child at level l).
pub fn merkle_root(leaf: &D4, idx: u32, siblings: &[D4; DEPTH]) -> D4 {
    let mut cur = *leaf;
    for (l, sib) in siblings.iter().enumerate() {
        cur = if (idx >> l) & 1 == 0 { node(&cur, sib) } else { node(sib, &cur) };
    }
    cur
}

fn cat<const N: usize>(parts: &[&[Felt]]) -> [Felt; N] {
    let mut out = [Felt::ZERO; N];
    let mut n = 0;
    for p in parts {
        out[n..n + p.len()].copy_from_slice(p);
        n += p.len();
    }
    assert!(n == N);
    out
}

/// nk = S_257(sk).
pub fn nk(sk: &D4) -> D4 {
    sponge(dom::NK, sk)
}
/// T1: S_258(nk ‖ d ‖ beta).
pub fn owner(nk: &D4, d: Felt, beta: &[Felt; 12]) -> D4 {
    let m: [Felt; len::OWNER as usize] = cat(&[nk, &[d], beta]);
    sponge(dom::OWNER, &m)
}
/// T2 of an address-bound note: S_260(pk ‖ o_ref ‖ t_exp).
pub fn claim_owner(pk: &[Felt; 5], o_ref: &D4, t_exp: Felt) -> D4 {
    let m: [Felt; len::T2 as usize] = cat(&[pk, o_ref, &[t_exp]]);
    sponge(dom::CLAIMOWNER, &m)
}
/// T2 of a monthly envelope: S_265(o_S ‖ pk_M4 ‖ pk_M0..3 ‖ t_due), pk_M the merchant's Ed25519 key in 5 limbs
/// (decision 92: the draw names it as PK; the envelope's earlier o_M slot holds it).
pub fn env_owner(o_s: &D4, pk_m: &[Felt; 5], t_due: Felt) -> D4 {
    let m: [Felt; len::T2 as usize] = cat(&[o_s, &[pk_m[4]], &pk_m[..4], &[t_due]]);
    sponge(dom::ENVOWNER, &m)
}
/// X = S_261(o ‖ psi ‖ r).
pub fn note_x(o: &D4, psi: &[Felt; 8], r: &[Felt; 8]) -> D4 {
    let m: [Felt; len::NOTEX as usize] = cat(&[o, psi, r]);
    sponge(dom::NOTEX, &m)
}
/// L = S_262(v ‖ a ‖ tag ‖ rho ‖ X ‖ s).
pub fn leaf(v: Felt, a: Felt, tag: Felt, rho: &D4, x: &D4, s: &[Felt; 8]) -> D4 {
    let m: [Felt; len::LEAF as usize] = cat(&[&[v, a, tag], rho, x, s]);
    sponge(dom::LEAF, &m)
}
/// nf of a Styx-key note: S_263(nk ‖ beta ‖ rho ‖ psi ‖ idx ‖ g ‖ era).
pub fn nf_styx(nk: &D4, beta: &[Felt; 12], rho: &D4, psi: &[Felt; 8], idx: Felt, g: Felt, era: Felt) -> D4 {
    let m: [Felt; len::NF as usize] = cat(&[nk, beta, rho, psi, &[idx, g, era]]);
    sponge(dom::NF, &m)
}
/// nf of an address-bound note or a monthly envelope: S_264(L ‖ 0^12 ‖ rho ‖ psi ‖ idx ‖ g ‖ era).
pub fn nf_claim(l: &D4, rho: &D4, psi: &[Felt; 8], idx: Felt, g: Felt, era: Felt) -> D4 {
    let m: [Felt; len::NF as usize] = cat(&[l, &[Felt::ZERO; 12], rho, psi, &[idx, g, era]]);
    sponge(dom::NF_CLAIM, &m)
}

/// One input of a VJS (SPEC-DELTA-V2-VALUE 5.2, SPEC-DELTA-SUBSCRIPTIONS 2.7).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Input {
    /// v_i in lamports (a field element: tests put out-of-range values here).
    pub v: u64,
    /// 0: created by a VJS, 1: created by a deposit.
    pub kind: u64,
    /// 0: Styx key, 1: address-bound claim note, 2: monthly envelope.
    pub okind: u64,
    /// okind 1: 0 claim, 1 refund. okind 2: 0 take-back before t_due, 1 draw (PK = the merchant's key), 2 take-back
    /// from t_due + G (decision 92).
    pub rb: u64,
    /// What T1 absorbs: d_i and beta_i (okind 0), d_ref_i and beta_ref_i
    /// (okind 1), the prover's own d and beta (okind 2).
    pub d: Felt,
    pub beta: [Felt; 12],
    /// What T2 absorbs: (pk, o_ref, t_exp) for okind 1; ((o_S, pk_M4), pk_M0..3, t_due) for okind 2.
    pub pk: [Felt; 5],
    pub o_ref: D4,
    pub t_exp: Felt,
    pub rho: D4,
    pub psi: [Felt; 8],
    pub r: [Felt; 8],
    /// r for a note created by a VJS, 0^8 for a deposit note.
    pub s: [Felt; 8],
    /// The note's position in its tree (0 for a dummy).
    pub idx: u32,
    pub siblings: [D4; DEPTH],
}

/// One output of a VJS.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Output {
    pub v: u64,
    pub okind: u64,
    /// The owner digest (the payee's; the circuit never computes it).
    pub o: D4,
    pub psi: [Felt; 8],
    pub r: [Felt; 8],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Witness {
    pub sk: D4,
    pub inputs: [Input; 2],
    pub outputs: [Output; 2],
    /// The abandoned change, below V_min.
    pub delta: u64,
}

/// The 40 public-input felts of SPEC-DELTA-V2-VALUE 5.1.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Public {
    pub root: D4,
    pub nf: [D4; 2],
    pub cm: [D4; 2],
    pub a: u64,
    pub v_out: u64,
    pub fee: u64,
    pub c_note: u64,
    pub b_dep: u64,
    pub b_exit: u64,
    pub t_lo: u64,
    pub t_hi: u64,
    pub pk: [Felt; 5],
    pub ext: D4,
    pub v_min: u64,
    pub g: u64,
    pub era: u64,
}

/// Public-input indices (SPEC-DELTA-V2-VALUE 5.1).
pub mod pi {
    pub const ROOT: usize = 0;
    pub const NF1: usize = 4;
    pub const NF2: usize = 8;
    pub const CM1: usize = 12;
    pub const CM2: usize = 16;
    pub const A: usize = 20;
    pub const V_OUT: usize = 21;
    pub const FEE: usize = 22;
    pub const C_NOTE: usize = 23;
    pub const B_DEP: usize = 24;
    pub const B_EXIT: usize = 25;
    pub const T_LO: usize = 26;
    pub const T_HI: usize = 27;
    pub const PK: usize = 28;
    pub const EXT: usize = 33;
    pub const V_MIN: usize = 37;
    pub const G: usize = 38;
    pub const ERA: usize = 39;
    pub const COUNT: usize = 40;
    pub const fn nf(i: usize) -> usize {
        NF1 + 4 * i
    }
    pub const fn cm(j: usize) -> usize {
        CM1 + 4 * j
    }
}

impl Public {
    pub fn to_felts(&self) -> [Felt; pi::COUNT] {
        let mut o = [Felt::ZERO; pi::COUNT];
        o[pi::ROOT..pi::ROOT + 4].copy_from_slice(&self.root);
        o[pi::NF1..pi::NF1 + 4].copy_from_slice(&self.nf[0]);
        o[pi::NF2..pi::NF2 + 4].copy_from_slice(&self.nf[1]);
        o[pi::CM1..pi::CM1 + 4].copy_from_slice(&self.cm[0]);
        o[pi::CM2..pi::CM2 + 4].copy_from_slice(&self.cm[1]);
        o[pi::A] = f(self.a);
        o[pi::V_OUT] = f(self.v_out);
        o[pi::FEE] = f(self.fee);
        o[pi::C_NOTE] = f(self.c_note);
        o[pi::B_DEP] = f(self.b_dep);
        o[pi::B_EXIT] = f(self.b_exit);
        o[pi::T_LO] = f(self.t_lo);
        o[pi::T_HI] = f(self.t_hi);
        o[pi::PK..pi::PK + 5].copy_from_slice(&self.pk);
        o[pi::EXT..pi::EXT + 4].copy_from_slice(&self.ext);
        o[pi::V_MIN] = f(self.v_min);
        o[pi::G] = f(self.g);
        o[pi::ERA] = f(self.era);
        o
    }

    /// The statement limbs (canonical felts).
    pub fn to_limbs(&self) -> [u64; pi::COUNT] {
        self.to_felts().map(|x| x.as_u64())
    }
}

impl Input {
    /// T1 = S_258(nk ‖ d ‖ beta).
    pub fn t1(&self, nk: &D4) -> D4 {
        owner(nk, self.d, &self.beta)
    }
    /// T2 under the IV its okind selects (260, or 265 for okind 2).
    pub fn t2(&self) -> D4 {
        let m: [Felt; len::T2 as usize] = cat(&[&self.pk, &self.o_ref, &[self.t_exp]]);
        sponge(if self.okind == 2 { dom::ENVOWNER } else { dom::CLAIMOWNER }, &m)
    }
    /// o = T1 for okind 0, T2 otherwise.
    pub fn owner_digest(&self, nk: &D4) -> D4 {
        if self.okind == 0 {
            self.t1(nk)
        } else {
            self.t2()
        }
    }
    pub fn x(&self, nk: &D4) -> D4 {
        note_x(&self.owner_digest(nk), &self.psi, &self.r)
    }
    pub fn tag(&self) -> Felt {
        f(self.kind) + f(2) * f(self.okind)
    }
    pub fn leaf(&self, nk: &D4, a: u64) -> D4 {
        leaf(f(self.v), f(a), self.tag(), &self.rho, &self.x(nk), &self.s)
    }
    pub fn nf(&self, nk: &D4, a: u64, g: u64, era: u64) -> D4 {
        let idx = f(self.idx as u64);
        if self.okind == 0 {
            nf_styx(nk, &self.beta, &self.rho, &self.psi, idx, f(g), f(era))
        } else {
            nf_claim(&self.leaf(nk, a), &self.rho, &self.psi, idx, f(g), f(era))
        }
    }
    pub fn root(&self, nk: &D4, a: u64) -> D4 {
        merkle_root(&self.leaf(nk, a), self.idx, &self.siblings)
    }
    /// A dummy: v = 0 and okind = 0 (membership skipped, C6).
    pub fn is_dummy(&self) -> bool {
        f(self.v).is_zero() && f(self.okind).is_zero()
    }
}

impl Output {
    pub fn x(&self) -> D4 {
        note_x(&self.o, &self.psi, &self.r)
    }
    /// cm_j = S_262(v' ‖ a ‖ 2 okind' ‖ nf_j ‖ X' ‖ r').
    pub fn cm(&self, a: u64, nf_j: &D4) -> D4 {
        leaf(f(self.v), f(a), f(2) * f(self.okind), nf_j, &self.x(), &self.r)
    }
    /// z'_j: 1 for a zero-value output.
    pub fn zero_flag(&self) -> u64 {
        (self.v == 0) as u64
    }
}

/// Fill the derived public inputs (nf, cm, and the root of the lowest real
/// input, or of input 1) from a witness; the others are the caller's.
pub fn derive_public(w: &Witness, base: &Public) -> Public {
    let nk = nk(&w.sk);
    let mut p = *base;
    for i in 0..2 {
        p.nf[i] = w.inputs[i].nf(&nk, p.a, p.g, p.era);
    }
    for j in 0..2 {
        p.cm[j] = w.outputs[j].cm(p.a, &p.nf[j]);
    }
    let real = (0..2).find(|&i| !w.inputs[i].is_dummy()).unwrap_or(0);
    p.root = w.inputs[real].root(&nk, p.a);
    p
}

/// Why a witness is not in the relation (the earliest failed clause).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Violation {
    Flags(usize),
    Claim(usize),
    Refund(usize),
    TakeBack(usize),
    Draw(usize),
    Time(usize),
    Nullifier(usize),
    Membership(usize),
    DummyIndex(usize),
    Maturity(usize),
    DepositMaturity(usize),
    InputRange(usize),
    OutputFlags(usize),
    OutputRange(usize),
    Cap(usize),
    OutputMinimum(usize),
    Commitment(usize),
    DeltaRange,
    Abandon,
    Balance,
}

fn in_range(q: Felt) -> bool {
    q.as_u64() < (1u64 << 40)
}

/// C1 to C12 on a witness and a statement, outside any proof (the reference
/// the tests hold the AIR to).
pub fn check(w: &Witness, p: &Public) -> Result<(), Violation> {
    let nk = nk(&w.sk);
    let one = Felt::ONE;
    for (i, inp) in w.inputs.iter().enumerate() {
        let (kind, okind, rb) = (f(inp.kind), f(inp.okind), f(inp.rb));
        let flags_ok = inp.kind <= 1 && (inp.rb <= 1 || (inp.rb == 2 && inp.okind == 2)) && inp.okind <= 2 && !(inp.okind == 0 && inp.rb != 0)
            && !(inp.kind == 1 && inp.okind != 0);
        if !flags_ok {
            return Err(Violation::Flags(i));
        }
        let t1 = inp.t1(&nk);
        let _ = (kind, okind, rb);
        match (inp.okind, inp.rb) {
            (1, 0) if inp.pk != p.pk => return Err(Violation::Claim(i)),
            (1, 1) if inp.o_ref != t1 => return Err(Violation::Refund(i)),
            (2, 0) | (2, 2) if inp.pk[..4] != t1[..] => return Err(Violation::TakeBack(i)),
            (2, 1) if inp.o_ref[..] != p.pk[..4] || inp.pk[4] != p.pk[4] => return Err(Violation::Draw(i)),
            _ => {}
        }
        if inp.okind != 0 {
            let q = match inp.rb {
                0 => inp.t_exp - f(p.t_hi) - one,
                1 => f(p.t_lo) - inp.t_exp,
                _ => f(p.t_lo) - inp.t_exp - f(crate::template::GRACE_SLOTS),
            };
            if !in_range(q) {
                return Err(Violation::Time(i));
            }
        }
        if inp.nf(&nk, p.a, p.g, p.era) != p.nf[i] {
            return Err(Violation::Nullifier(i));
        }
        if !inp.is_dummy() && inp.root(&nk, p.a) != p.root {
            return Err(Violation::Membership(i));
        }
        if inp.is_dummy() && inp.idx != 0 {
            return Err(Violation::DummyIndex(i));
        }
        let idx = f(inp.idx as u64);
        if inp.idx >= (1 << DEPTH) || !in_range(f(p.b_exit) - one - idx) {
            return Err(Violation::Maturity(i));
        }
        if inp.kind == 1 && !in_range(f(p.b_dep) - one - idx) {
            return Err(Violation::DepositMaturity(i));
        }
        if !in_range(f(inp.v)) {
            return Err(Violation::InputRange(i));
        }
    }
    for (j, out) in w.outputs.iter().enumerate() {
        if out.okind > 2 {
            return Err(Violation::OutputFlags(j));
        }
        let v = f(out.v);
        if !in_range(v) {
            return Err(Violation::OutputRange(j));
        }
        if !in_range(f(p.c_note) - v) {
            return Err(Violation::Cap(j));
        }
        let z = out.zero_flag();
        if z == 0 && !in_range(v - f(p.v_min)) {
            return Err(Violation::OutputMinimum(j));
        }
        if out.cm(p.a, &p.nf[j]) != p.cm[j] {
            return Err(Violation::Commitment(j));
        }
    }
    let delta = f(w.delta);
    if !in_range(delta) {
        return Err(Violation::DeltaRange);
    }
    if !in_range(f(p.v_min) - one - delta) {
        return Err(Violation::Abandon);
    }
    let lhs = f(w.inputs[0].v) + f(w.inputs[1].v);
    let rhs = f(w.outputs[0].v) + f(w.outputs[1].v) + f(p.v_out) + f(p.fee) + delta;
    if lhs != rhs {
        return Err(Violation::Balance);
    }
    Ok(())
}
