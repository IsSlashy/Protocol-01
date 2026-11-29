//! Byte encodings of the VJS witness and statement for the client (u64
//! little-endian limbs). Decoders refuse a non-canonical felt, never reduce it.
//!
//! Witness (`WITNESS_LIMBS` limbs, `WITNESS_BYTES` bytes), in order:
//!   sk (4);
//!   per input i in {1, 2} (`INPUT_LIMBS` = 144): v, kind, okind, rb, d,
//!     beta (12), pk (5), o_ref (4), t_exp, rho (4), psi (8), r (8), s (8),
//!     idx, siblings (22 x 4);
//!   per output j in {1, 2} (`OUTPUT_LIMBS` = 22): v, okind, o (4), psi (8), r (8);
//!   delta.
//! v, kind, okind, rb, idx and delta are integers (any u64; the relation
//! check refuses what C1 to C12 refuse); every other limb is a canonical felt.
//!
//! Statement: the 40 felts of SPEC-DELTA-V2-VALUE 5.1 in index order (320 bytes).

use p01_compact_v2::Felt;
use p01_vjs::native::{pi, Input, Output, Public, Witness, D4, DEPTH};

pub const INPUT_LIMBS: usize = 5 + 12 + 5 + 4 + 1 + 4 + 8 + 8 + 8 + 1 + DEPTH * 4;
pub const OUTPUT_LIMBS: usize = 2 + 4 + 8 + 8;
pub const WITNESS_LIMBS: usize = 4 + 2 * INPUT_LIMBS + 2 * OUTPUT_LIMBS + 1;
pub const WITNESS_BYTES: usize = 8 * WITNESS_LIMBS;
pub const PUBLIC_BYTES: usize = 8 * pi::COUNT;

const _: () = assert!(INPUT_LIMBS == 144 && OUTPUT_LIMBS == 22 && WITNESS_LIMBS == 337);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CodecError {
    Length { what: &'static str, expected: usize, got: usize },
    NonCanonical { offset: usize },
}

struct Reader<'a> {
    b: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn int(&mut self) -> u64 {
        let v = u64::from_le_bytes(self.b[self.pos..self.pos + 8].try_into().unwrap());
        self.pos += 8;
        v
    }
    fn felt(&mut self) -> Result<Felt, CodecError> {
        let at = self.pos;
        Felt::from_canonical(self.int()).ok_or(CodecError::NonCanonical { offset: at })
    }
    fn arr<const N: usize>(&mut self) -> Result<[Felt; N], CodecError> {
        let mut o = [Felt::ZERO; N];
        for x in o.iter_mut() {
            *x = self.felt()?;
        }
        Ok(o)
    }
}

/// Canonical felts from bytes (a multiple of 8).
pub fn felts_from(b: &[u8]) -> Result<Vec<Felt>, CodecError> {
    if b.len() % 8 != 0 {
        return Err(CodecError::Length { what: "felts", expected: b.len().div_ceil(8) * 8, got: b.len() });
    }
    let mut r = Reader { b, pos: 0 };
    (0..b.len() / 8).map(|_| r.felt()).collect()
}

fn read_input(r: &mut Reader<'_>) -> Result<Input, CodecError> {
    let v = r.int();
    let kind = r.int();
    let okind = r.int();
    let rb = r.int();
    let d = r.felt()?;
    let beta = r.arr::<12>()?;
    let pk = r.arr::<5>()?;
    let o_ref = r.arr::<4>()?;
    let t_exp = r.felt()?;
    let rho = r.arr::<4>()?;
    let psi = r.arr::<8>()?;
    let rr = r.arr::<8>()?;
    let s = r.arr::<8>()?;
    let idx_raw = r.int();
    let idx = u32::try_from(idx_raw).unwrap_or(u32::MAX);
    let mut siblings = [[Felt::ZERO; 4]; DEPTH];
    for sib in siblings.iter_mut() {
        *sib = r.arr::<4>()?;
    }
    Ok(Input { v, kind, okind, rb, d, beta, pk, o_ref, t_exp, rho, psi, r: rr, s, idx, siblings })
}

fn read_output(r: &mut Reader<'_>) -> Result<Output, CodecError> {
    let v = r.int();
    let okind = r.int();
    let o = r.arr::<4>()?;
    let psi = r.arr::<8>()?;
    let rr = r.arr::<8>()?;
    Ok(Output { v, okind, o, psi, r: rr })
}

pub fn decode_witness(b: &[u8]) -> Result<Witness, CodecError> {
    if b.len() != WITNESS_BYTES {
        return Err(CodecError::Length { what: "witness", expected: WITNESS_BYTES, got: b.len() });
    }
    let mut r = Reader { b, pos: 0 };
    let sk: D4 = r.arr::<4>()?;
    let i1 = read_input(&mut r)?;
    let i2 = read_input(&mut r)?;
    let o1 = read_output(&mut r)?;
    let o2 = read_output(&mut r)?;
    let delta = r.int();
    debug_assert_eq!(r.pos, WITNESS_BYTES);
    Ok(Witness { sk, inputs: [i1, i2], outputs: [o1, o2], delta })
}

fn put(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn put_felts(out: &mut Vec<u8>, f: &[Felt]) {
    for x in f {
        put(out, x.as_u64());
    }
}

pub fn encode_witness(w: &Witness) -> Vec<u8> {
    let mut o = Vec::with_capacity(WITNESS_BYTES);
    put_felts(&mut o, &w.sk);
    for i in &w.inputs {
        for v in [i.v, i.kind, i.okind, i.rb] {
            put(&mut o, v);
        }
        put_felts(&mut o, &[i.d]);
        put_felts(&mut o, &i.beta);
        put_felts(&mut o, &i.pk);
        put_felts(&mut o, &i.o_ref);
        put_felts(&mut o, &[i.t_exp]);
        put_felts(&mut o, &i.rho);
        put_felts(&mut o, &i.psi);
        put_felts(&mut o, &i.r);
        put_felts(&mut o, &i.s);
        put(&mut o, i.idx as u64);
        for s in &i.siblings {
            put_felts(&mut o, s);
        }
    }
    for j in &w.outputs {
        put(&mut o, j.v);
        put(&mut o, j.okind);
        put_felts(&mut o, &j.o);
        put_felts(&mut o, &j.psi);
        put_felts(&mut o, &j.r);
    }
    put(&mut o, w.delta);
    debug_assert_eq!(o.len(), WITNESS_BYTES);
    o
}

pub fn decode_public(b: &[u8]) -> Result<Public, CodecError> {
    if b.len() != PUBLIC_BYTES {
        return Err(CodecError::Length { what: "statement", expected: PUBLIC_BYTES, got: b.len() });
    }
    let f = felts_from(b)?;
    let d = |i: usize| -> D4 { [f[i], f[i + 1], f[i + 2], f[i + 3]] };
    let n = |i: usize| f[i].as_u64();
    Ok(Public {
        root: d(pi::ROOT),
        nf: [d(pi::NF1), d(pi::NF2)],
        cm: [d(pi::CM1), d(pi::CM2)],
        a: n(pi::A),
        v_out: n(pi::V_OUT),
        fee: n(pi::FEE),
        c_note: n(pi::C_NOTE),
        b_dep: n(pi::B_DEP),
        b_exit: n(pi::B_EXIT),
        t_lo: n(pi::T_LO),
        t_hi: n(pi::T_HI),
        pk: [f[pi::PK], f[pi::PK + 1], f[pi::PK + 2], f[pi::PK + 3], f[pi::PK + 4]],
        ext: d(pi::EXT),
        v_min: n(pi::V_MIN),
        g: n(pi::G),
        era: n(pi::ERA),
    })
}

pub fn encode_public(p: &Public) -> Vec<u8> {
    p.to_limbs().iter().flat_map(|l| l.to_le_bytes()).collect()
}
