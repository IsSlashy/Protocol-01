//! Samplers over a stream of 64-bit chunks (SPEC §3). All are rejection
//! samplers: a chunk outside the acceptance zone is discarded, never reduced,
//! so each output is exactly uniform given uniform chunks.

use core::num::NonZeroU64;
use crate::Ext;
use p01_ext4::Felt;

/// A source of uniform 64-bit chunks (the transcript's challenge stream).
pub trait ChunkSource {
    fn next_chunk(&mut self) -> u64;
}

/// Any iterator of u64 is a chunk source (tests inject chosen chunks).
/// Panics when the iterator runs dry; the transcript stream never does.
impl<I: Iterator<Item = u64>> ChunkSource for I {
    fn next_chunk(&mut self) -> u64 {
        match self.next() {
            Some(v) => v,
            None => panic!("chunk source exhausted"),
        }
    }
}

/// Uniform on F_p: accept a chunk iff it is < p (reject probability ≈ 2^-32).
pub fn felt<S: ChunkSource>(s: &mut S) -> Felt {
    loop {
        if let Some(f) = Felt::from_canonical(s.next_chunk()) {
            return f;
        }
    }
}

/// Uniform on F_p^4: four base elements, c0 then c1 then c2 then c3.
pub fn ext<S: ChunkSource>(s: &mut S) -> Ext {
    let c0 = felt(s);
    let c1 = felt(s);
    let c2 = felt(s);
    let c3 = felt(s);
    Ext::new(c0, c1, c2, c3)
}

/// Uniform on F_p^4 \ F_p: redraw while the candidate lies in the base field
/// (where it could hit the trace or evaluation domain). Probability 2^-192 per draw.
pub fn ext_outside_base<S: ChunkSource>(s: &mut S) -> Ext {
    loop {
        let z = ext(s);
        if !z.is_base() {
            return z;
        }
    }
}

/// Uniform on [0, n). With r = 2^64 mod n, accept v iff v < 2^64 - r, then
/// return v mod n: the accepted zone is a whole number of copies of [0, n).
/// For n a power of two, r = 0 and nothing is rejected.
pub fn below<S: ChunkSource>(s: &mut S, n: NonZeroU64) -> u64 {
    let n = n.get();
    // 2^64 mod n, without u128: (2^64 - 1) mod n, plus one, mod n.
    let r = (u64::MAX % n + 1) % n;
    if r == 0 {
        return s.next_chunk() % n;
    }
    let limit = 0u64.wrapping_sub(r); // 2^64 - r
    loop {
        let v = s.next_chunk();
        if v < limit {
            return v % n;
        }
    }
}
