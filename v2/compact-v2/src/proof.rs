//! Zero-copy view of a proof (SPEC.md §7). The constructor checks the length,
//! the magic, the version and the shape; every field element is checked for
//! canonicity when it is read (audit F28: refuse, never reduce).

use crate::deep::OodFrame;
use crate::layout::*;
use crate::params::*;
use crate::Error;
use p01_ext3::{Ext3, Felt};

#[derive(Clone, Copy)]
pub struct ProofView<'a> {
    b: &'a [u8],
}

fn felt_at(b: &[u8], off: usize) -> Result<Felt, Error> {
    let mut a = [0u8; FELT_BYTES];
    a.copy_from_slice(&b[off..off + FELT_BYTES]);
    Felt::from_le_bytes(&a).map_err(|_| Error::NonCanonical { offset: off })
}

fn ext_at(b: &[u8], off: usize) -> Result<Ext3, Error> {
    Ext3::from_slice(&b[off..off + EXT_BYTES]).map_err(|_| Error::NonCanonical { offset: off })
}

impl<'a> ProofView<'a> {
    pub fn new(b: &'a [u8]) -> Result<Self, Error> {
        if b.len() != PROOF_BYTES {
            return Err(Error::WrongLength { expected: PROOF_BYTES, got: b.len() });
        }
        if b[H_MAGIC..H_VERSION] != MAGIC {
            return Err(Error::BadMagic);
        }
        let version = u16::from_le_bytes([b[H_VERSION], b[H_VERSION + 1]]);
        if version != VERSION {
            return Err(Error::BadVersion { got: version });
        }
        let shape = u16::from_le_bytes([b[H_SHAPE], b[H_SHAPE + 1]]);
        if shape != SHAPE_R {
            return Err(Error::BadShape { got: shape });
        }
        Ok(ProofView { b })
    }

    pub fn bytes(&self) -> &'a [u8] {
        self.b
    }

    pub fn salt(&self) -> &'a [u8; 32] {
        let b: &'a [u8] = self.b;
        <&'a [u8; 32]>::try_from(&b[H_SALT..H_SALT + 32]).expect("32-byte slice")
    }
    pub fn trace_cap(&self) -> &'a [u8] {
        &self.b[H_TRACE_CAP..H_TRACE_CAP + COMMITMENT_BYTES]
    }
    pub fn quotient_cap(&self) -> &'a [u8] {
        &self.b[H_QUOTIENT_CAP..H_QUOTIENT_CAP + COMMITMENT_BYTES]
    }
    pub fn ood_bytes(&self) -> &'a [u8] {
        &self.b[H_OOD..H_OOD + OOD_BYTES]
    }
    /// Cap of committed FRI layer `i` (1..=4).
    pub fn fri_cap(&self, i: usize) -> &'a [u8] {
        &self.b[h_fri_cap(i)..h_fri_cap(i) + COMMITMENT_BYTES]
    }
    pub fn final_poly_bytes(&self) -> &'a [u8] {
        &self.b[H_FINAL_POLY..H_FINAL_POLY + FINAL_POLY_BYTES]
    }
    pub fn pow_nonce(&self) -> u64 {
        let mut a = [0u8; 8];
        a.copy_from_slice(&self.b[H_POW_NONCE..H_POW_NONCE + 8]);
        u64::from_le_bytes(a)
    }

    /// OOD frame: T_c(z) for the constrained columns c = 0..31, T_c(z·g) for
    /// the same, then the chunks q̂_j(z), j = 0..8. The mask columns have none.
    pub fn ood_frame(&self) -> Result<OodFrame, Error> {
        let mut f = OodFrame {
            cur: [Ext3::ZERO; CONSTRAINED_COLUMNS],
            next: [Ext3::ZERO; CONSTRAINED_COLUMNS],
            quot: [Ext3::ZERO; QUOTIENT_SEGMENTS],
        };
        for (c, v) in f.cur.iter_mut().enumerate() {
            *v = ext_at(self.b, H_OOD + c * EXT_BYTES)?;
        }
        for (c, v) in f.next.iter_mut().enumerate() {
            *v = ext_at(self.b, H_OOD + (CONSTRAINED_COLUMNS + c) * EXT_BYTES)?;
        }
        for (j, v) in f.quot.iter_mut().enumerate() {
            *v = ext_at(self.b, H_OOD + (2 * CONSTRAINED_COLUMNS + j) * EXT_BYTES)?;
        }
        Ok(f)
    }

    pub fn final_poly(&self) -> Result<[Ext3; FINAL_POLY_LEN], Error> {
        let mut out = [Ext3::ZERO; FINAL_POLY_LEN];
        for (i, o) in out.iter_mut().enumerate() {
            *o = ext_at(self.b, H_FINAL_POLY + i * EXT_BYTES)?;
        }
        Ok(out)
    }

    pub fn query(&self, q: usize) -> QueryView<'a> {
        let off = query_offset(q);
        QueryView { b: self.b, off }
    }
}

/// One query's openings. `off` is the query's offset in the whole proof, so
/// error offsets point into the proof.
#[derive(Clone, Copy)]
pub struct QueryView<'a> {
    b: &'a [u8],
    off: usize,
}

impl<'a> QueryView<'a> {
    fn slice(&self, rel: usize, len: usize) -> &'a [u8] {
        &self.b[self.off + rel..self.off + rel + len]
    }
    /// One trace-tree row: 31 constrained felts, then the 3 mask felts.
    fn row(&self, rel: usize) -> Result<[Felt; TRACE_TREE_WIDTH], Error> {
        let mut r = [Felt::ZERO; TRACE_TREE_WIDTH];
        for (c, v) in r.iter_mut().enumerate() {
            *v = felt_at(self.b, self.off + rel + c * FELT_BYTES)?;
        }
        Ok(r)
    }
    fn qrow(&self, rel: usize) -> Result<[Ext3; QUOTIENT_SEGMENTS], Error> {
        let mut r = [Ext3::ZERO; QUOTIENT_SEGMENTS];
        for (j, v) in r.iter_mut().enumerate() {
            *v = ext_at(self.b, self.off + rel + j * EXT_BYTES)?;
        }
        Ok(r)
    }

    pub fn trace_lo_bytes(&self) -> &'a [u8] {
        self.slice(Q_TRACE_LO, ROW_BYTES)
    }
    pub fn trace_hi_bytes(&self) -> &'a [u8] {
        self.slice(Q_TRACE_HI, ROW_BYTES)
    }
    pub fn trace_lo(&self) -> Result<[Felt; TRACE_TREE_WIDTH], Error> {
        self.row(Q_TRACE_LO)
    }
    pub fn trace_hi(&self) -> Result<[Felt; TRACE_TREE_WIDTH], Error> {
        self.row(Q_TRACE_HI)
    }
    /// The trace leaf's 32-byte salt.
    pub fn trace_salt(&self) -> &'a [u8] {
        self.slice(Q_TRACE_SALT, SALT_BYTES)
    }
    pub fn trace_path(&self) -> &'a [u8] {
        self.slice(Q_TRACE_PATH, PATH0_BYTES)
    }

    pub fn quot_lo_bytes(&self) -> &'a [u8] {
        self.slice(Q_QUOT_LO, QROW_BYTES)
    }
    pub fn quot_hi_bytes(&self) -> &'a [u8] {
        self.slice(Q_QUOT_HI, QROW_BYTES)
    }
    pub fn quot_lo(&self) -> Result<[Ext3; QUOTIENT_SEGMENTS], Error> {
        self.qrow(Q_QUOT_LO)
    }
    pub fn quot_hi(&self) -> Result<[Ext3; QUOTIENT_SEGMENTS], Error> {
        self.qrow(Q_QUOT_HI)
    }
    /// The quotient leaf's 32-byte salt.
    pub fn quot_salt(&self) -> &'a [u8] {
        self.slice(Q_QUOT_SALT, SALT_BYTES)
    }
    pub fn quot_path(&self) -> &'a [u8] {
        self.slice(Q_QUOT_PATH, PATH0_BYTES)
    }

    /// Sibling of committed layer `i` (1..=4): the pair slot the verifier does
    /// not compute itself.
    pub fn fri_sibling(&self, i: usize) -> Result<Ext3, Error> {
        ext_at(self.b, self.off + q_fri_sibling(i))
    }
    pub fn fri_path(&self, i: usize) -> &'a [u8] {
        self.slice(q_fri_path(i), fri_path_len(i) * NODE_BYTES)
    }
}
