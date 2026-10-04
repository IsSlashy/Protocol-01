//! Zero-copy view of a proof of shape `S` (SPEC.md §7). The constructor
//! checks the length, the magic, the version and the shape; every field
//! element is checked for canonicity when it is read (audit F28: refuse,
//! never reduce).

use core::marker::PhantomData;

use crate::deep::OodFrame;
use crate::layout::*;
use crate::params::*;
use crate::shape::{FixedArray, Shape};
use crate::Error;
use p01_ext3::{Ext3, Felt};

pub struct ProofView<'a, S: Shape> {
    b: &'a [u8],
    _shape: PhantomData<S>,
}

impl<S: Shape> Clone for ProofView<'_, S> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<S: Shape> Copy for ProofView<'_, S> {}

fn felt_at(b: &[u8], off: usize) -> Result<Felt, Error> {
    let mut a = [0u8; FELT_BYTES];
    a.copy_from_slice(&b[off..off + FELT_BYTES]);
    Felt::from_le_bytes(&a).map_err(|_| Error::NonCanonical { offset: off })
}

fn ext_at(b: &[u8], off: usize) -> Result<Ext3, Error> {
    Ext3::from_slice(&b[off..off + EXT_BYTES]).map_err(|_| Error::NonCanonical { offset: off })
}

impl<'a, S: Shape> ProofView<'a, S> {
    pub fn new(b: &'a [u8]) -> Result<Self, Error> {
        let () = S::CHECK;
        if b.len() != S::PROOF_BYTES {
            return Err(Error::WrongLength { expected: S::PROOF_BYTES, got: b.len() });
        }
        if b[H_MAGIC..H_VERSION] != MAGIC {
            return Err(Error::BadMagic);
        }
        let version = u16::from_le_bytes([b[H_VERSION], b[H_VERSION + 1]]);
        if version != VERSION {
            return Err(Error::BadVersion { got: version });
        }
        let shape = u16::from_le_bytes([b[H_SHAPE], b[H_SHAPE + 1]]);
        if shape != S::SHAPE_ID {
            return Err(Error::BadShape { got: shape });
        }
        Ok(ProofView { b, _shape: PhantomData })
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
        &self.b[H_OOD..H_OOD + S::OOD_BYTES]
    }
    /// Cap of committed FRI layer `i` (1..=4).
    pub fn fri_cap(&self, i: usize) -> &'a [u8] {
        &self.b[h_fri_cap::<S>(i)..h_fri_cap::<S>(i) + COMMITMENT_BYTES]
    }
    pub fn final_poly_bytes(&self) -> &'a [u8] {
        &self.b[S::H_FINAL_POLY..S::H_FINAL_POLY + S::FINAL_POLY_BYTES]
    }
    pub fn pow_nonce(&self) -> u64 {
        let mut a = [0u8; 8];
        a.copy_from_slice(&self.b[S::H_POW_NONCE..S::H_POW_NONCE + 8]);
        u64::from_le_bytes(a)
    }

    /// OOD frame: T_c(z) for the constrained columns c = 0..w_c, T_c(z·g) for
    /// the same, then the chunks q̂_j(z), j = 0..k. The mask columns have none.
    pub fn ood_frame(&self) -> Result<OodFrame<S>, Error> {
        let mut f = OodFrame::<S>::zero();
        self.ood_frame_into(&mut f)?;
        Ok(f)
    }

    /// [`ProofView::ood_frame`] into an existing frame (a heap-held one on SBF,
    /// whose stack frames are 4 KB).
    pub fn ood_frame_into(&self, f: &mut OodFrame<S>) -> Result<(), Error> {
        let wc = S::CONSTRAINED_COLUMNS;
        for (c, v) in f.cur.as_mut().iter_mut().enumerate() {
            *v = ext_at(self.b, H_OOD + c * EXT_BYTES)?;
        }
        for (c, v) in f.next.as_mut().iter_mut().enumerate() {
            *v = ext_at(self.b, H_OOD + (wc + c) * EXT_BYTES)?;
        }
        for (j, v) in f.quot.iter_mut().enumerate() {
            *v = ext_at(self.b, H_OOD + (2 * wc + j) * EXT_BYTES)?;
        }
        Ok(())
    }

    pub fn final_poly(&self) -> Result<S::FinalPoly, Error> {
        let mut out = S::FinalPoly::filled(Ext3::ZERO);
        self.final_poly_into(&mut out)?;
        Ok(out)
    }

    /// [`ProofView::final_poly`] into an existing array.
    pub fn final_poly_into(&self, out: &mut S::FinalPoly) -> Result<(), Error> {
        for (i, o) in out.as_mut().iter_mut().enumerate() {
            *o = ext_at(self.b, S::H_FINAL_POLY + i * EXT_BYTES)?;
        }
        Ok(())
    }

    pub fn query(&self, q: usize) -> QueryView<'a, S> {
        let off = query_offset::<S>(q);
        QueryView { b: self.b, off, _shape: PhantomData }
    }
}

/// One query's openings. `off` is the query's offset in the whole proof, so
/// error offsets point into the proof.
pub struct QueryView<'a, S: Shape> {
    b: &'a [u8],
    off: usize,
    _shape: PhantomData<S>,
}

impl<S: Shape> Clone for QueryView<'_, S> {
    fn clone(&self) -> Self {
        *self
    }
}
impl<S: Shape> Copy for QueryView<'_, S> {}

impl<'a, S: Shape> QueryView<'a, S> {
    fn slice(&self, rel: usize, len: usize) -> &'a [u8] {
        &self.b[self.off + rel..self.off + rel + len]
    }
    /// One trace-tree row: w_c constrained felts, then the 3 mask felts.
    fn row(&self, rel: usize) -> Result<S::Row, Error> {
        let mut r = S::Row::filled(Felt::ZERO);
        for (c, v) in r.as_mut().iter_mut().enumerate() {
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
        self.slice(Q_TRACE_LO, S::ROW_BYTES)
    }
    pub fn trace_hi_bytes(&self) -> &'a [u8] {
        self.slice(S::Q_TRACE_HI, S::ROW_BYTES)
    }
    pub fn trace_lo(&self) -> Result<S::Row, Error> {
        self.row(Q_TRACE_LO)
    }
    pub fn trace_hi(&self) -> Result<S::Row, Error> {
        self.row(S::Q_TRACE_HI)
    }
    /// The trace leaf's 32-byte salt.
    pub fn trace_salt(&self) -> &'a [u8] {
        self.slice(S::Q_TRACE_SALT, SALT_BYTES)
    }
    pub fn trace_path(&self) -> &'a [u8] {
        self.slice(S::Q_TRACE_PATH, S::PATH0_BYTES)
    }

    pub fn quot_lo_bytes(&self) -> &'a [u8] {
        self.slice(S::Q_QUOT_LO, QROW_BYTES)
    }
    pub fn quot_hi_bytes(&self) -> &'a [u8] {
        self.slice(S::Q_QUOT_HI, QROW_BYTES)
    }
    pub fn quot_lo(&self) -> Result<[Ext3; QUOTIENT_SEGMENTS], Error> {
        self.qrow(S::Q_QUOT_LO)
    }
    pub fn quot_hi(&self) -> Result<[Ext3; QUOTIENT_SEGMENTS], Error> {
        self.qrow(S::Q_QUOT_HI)
    }
    /// The quotient leaf's 32-byte salt.
    pub fn quot_salt(&self) -> &'a [u8] {
        self.slice(S::Q_QUOT_SALT, SALT_BYTES)
    }
    pub fn quot_path(&self) -> &'a [u8] {
        self.slice(S::Q_QUOT_PATH, S::PATH0_BYTES)
    }

    /// Sibling of committed layer `i` (1..=4): the pair slot the verifier does
    /// not compute itself.
    pub fn fri_sibling(&self, i: usize) -> Result<Ext3, Error> {
        ext_at(self.b, self.off + q_fri_sibling::<S>(i))
    }
    pub fn fri_path(&self, i: usize) -> &'a [u8] {
        self.slice(q_fri_path::<S>(i), fri_path_len::<S>(i) * NODE_BYTES)
    }
}
