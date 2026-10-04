//! A test-only SHA-256 backend that answers programmed points (compact-v2
//! SPEC 12.5, step 5 of S_v2^ROM; WP7 V7). With a program set on the calling
//! thread, every challenge-stream block H(0x03 ‖ s ‖ step ‖ round ‖ j) is a
//! function of (seed, step, round, j) alone, and the proof-of-work answer is a
//! success at nonce nu only. So the challenges of a replay are fixed by the
//! program, whatever the commitments are. Every other call (statement digest,
//! absorb, ratchet, Merkle leaves and nodes, leaf salts) is the real SHA-256.
//! With no program set, the backend is the real SHA-256 and counts the
//! challenge-stream blocks (the N_P input of the random-oracle residual).

use std::cell::{Cell, RefCell};

use p01_transcript_v2::{Sha256, Sha2Backend, Step};

const TAG_SQUEEZE: u8 = 0x03;
const TAG_POW: u8 = 0x05;

#[derive(Clone, Debug)]
pub struct Program {
    pub seed: [u8; 32],
    /// Query positions in [0, |D0|): the stream of step QueryPositions
    /// returns them as its chunks (|D0| is a power of two, so the sampler
    /// takes each chunk mod |D0| with no rejection).
    pub positions: Option<Vec<u64>>,
    pub nu: u64,
}

thread_local! {
    static PROGRAM: RefCell<Option<Program>> = const { RefCell::new(None) };
    static SQUEEZES: Cell<u64> = const { Cell::new(0) };
}

pub fn set(p: Option<Program>) {
    PROGRAM.with(|c| *c.borrow_mut() = p);
}

pub fn nu() -> u64 {
    PROGRAM.with(|c| c.borrow().as_ref().map(|p| p.nu).unwrap_or(0))
}

/// Challenge-stream blocks hashed on this thread since the last call.
pub fn take_squeezes() -> u64 {
    SQUEEZES.with(|c| c.replace(0))
}

pub struct Prog;

impl Sha256 for Prog {
    fn hashv(parts: &[&[u8]]) -> [u8; 32] {
        let squeeze = parts.len() == 5 && parts[0] == [TAG_SQUEEZE];
        let pow = parts.len() == 4 && parts[0] == [TAG_POW];
        if !squeeze && !pow {
            return Sha2Backend::hashv(parts);
        }
        if squeeze {
            SQUEEZES.with(|c| c.set(c.get() + 1));
        }
        PROGRAM.with(|c| {
            let b = c.borrow();
            let Some(p) = b.as_ref() else {
                return Sha2Backend::hashv(parts);
            };
            if pow {
                let nonce = u64::from_le_bytes(parts[3].try_into().unwrap());
                return if nonce == p.nu { [0u8; 32] } else { [0xFF; 32] };
            }
            let step = parts[2][0];
            let block = u32::from_le_bytes(parts[4].try_into().unwrap()) as usize;
            if let (true, Some(pos)) = (step == Step::QueryPositions.id(), p.positions.as_ref()) {
                let mut out = [0u8; 32];
                for k in 0..4 {
                    let v = pos.get(4 * block + k).copied().unwrap_or(0);
                    out[8 * k..8 * k + 8].copy_from_slice(&v.to_le_bytes());
                }
                return out;
            }
            Sha2Backend::hashv(&[b"wp7-programmed-oracle", &p.seed, parts[2], parts[3], parts[4]])
        })
    }
}
