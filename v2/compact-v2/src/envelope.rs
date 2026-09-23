//! The on-chain envelope WP6 builds around this format (SPEC.md §10). Byte
//! layouts only: no Solana dependency here, so the prover, the wasm client and
//! the program share one definition.
//!
//! Per proof, for BOTH circuits:
//!   tx A  (overlaps proving)  create the buffer (random keypair address,
//!                             BUFFER_ACCOUNT_BYTES) + init + create 4 receipts
//!   26 × WriteChunk           order-free: chunk c always lands at c·3,840
//!   4 × VerifyFragment        read-only on the buffer, each writes its receipt
//!   1 × pool transaction      Finalize by CPI (phase 2), pool insert or spend,
//!                             close the buffer and the 4 receipts

use crate::layout::{CHUNK_BYTES, NUM_CHUNKS, PROOF_BYTES};
use crate::params::NUM_FRAGMENTS;

// ---- proof buffer (owner: verifier v2) --------------------------------------
pub const BUFFER_DISCRIMINATOR: [u8; 8] = *b"P1V2BUF\0";
pub const BUF_DISCRIMINATOR: usize = 0;
/// Rent payer; signs every chunk write; receives all rent at close.
pub const BUF_AUTHORITY: usize = 8;
/// u64 LE, bit c set once chunk c has been written.
pub const BUF_CHUNK_BITMAP: usize = 40;
/// u8: bit 0 = initialised.
pub const BUF_FLAGS: usize = 48;
/// 15 reserved bytes (zero), then the proof.
pub const BUF_PROOF: usize = 64;
pub const BUFFER_ACCOUNT_BYTES: usize = BUF_PROOF + PROOF_BYTES;
pub const CHUNKS_FULL: u64 = (1u64 << NUM_CHUNKS) - 1;

/// Size of the payload of chunk `c` (the last one is short: 2,496 bytes).
pub const fn chunk_len(c: usize) -> usize {
    let start = c * CHUNK_BYTES;
    if start + CHUNK_BYTES <= PROOF_BYTES {
        CHUNK_BYTES
    } else {
        PROOF_BYTES - start
    }
}

// ---- fragment receipt (owner: verifier v2) ----------------------------------
/// PDA seeds: [RECEIPT_SEED, buffer, [f]]. Created in tx A (rent from the
/// authority), written once by VerifyFragment, closed by Finalize.
pub const RECEIPT_SEED: &[u8] = b"p01v2-rcpt";
pub const RECEIPT_DISCRIMINATOR: [u8; 8] = *b"P1V2RCP\0";
pub const RCPT_DISCRIMINATOR: usize = 0;
pub const RCPT_BUFFER: usize = 8;
pub const RCPT_FRAGMENT: usize = 40;
/// u8: 0 = empty, 1 = verified.
pub const RCPT_STATE: usize = 41;
pub const RCPT_BUMP: usize = 42;
/// 5 reserved bytes, then the transcript's final state.
pub const RCPT_TRANSCRIPT_STATE: usize = 48;
pub const RECEIPT_ACCOUNT_BYTES: usize = RCPT_TRANSCRIPT_STATE + 32;

// ---- consumer ---------------------------------------------------------------
/// Finalize requires a signer PDA [CONSUMER_SEED] of the one consuming program
/// the verifier accepts (zk_shielded); that program id is the statement's
/// `deployment`.
pub const CONSUMER_SEED: &[u8] = b"p01v2-consumer";

/// Instruction data, for WP6 (Anchor or not, the fields are these).
pub mod ix {
    /// tx A. Accounts: authority (signer, writable), buffer (signer, writable,
    /// fresh, created by SystemProgram::CreateAccount earlier in the same tx),
    /// the 4 receipt PDAs (writable), system program.
    pub struct InitBuffer;
    /// Accounts: authority (signer), buffer (writable). Idempotent: a retried
    /// chunk rewrites the same bytes. No lock: fragments take the buffer
    /// read-only so they can run in parallel, and a rewrite after a fragment
    /// ran gains nothing, because Finalize replays the header itself and
    /// compares the result with every receipt (SPEC.md §10).
    pub struct WriteChunk<'a> {
        pub chunk: u8,
        pub data: &'a [u8],
    }
    /// Accounts: buffer (read-only), receipt f (writable), any fee payer.
    /// Permissionless: a copy of the transaction writes the same receipt.
    pub struct VerifyFragment {
        pub digest: [u8; 32],
        pub fragment: u8,
    }
    /// By CPI from the pool. Accounts: buffer (writable), 4 receipts
    /// (writable), authority (writable, rent destination), submitter (signer),
    /// consumer PDA (signer).
    pub struct Finalize {
        pub circuit_id: u16,
        pub public_inputs: [u64; crate::params::PI_FELTS],
    }
}

const _: () = assert!(NUM_FRAGMENTS == 4);
const _: () = assert!(BUFFER_ACCOUNT_BYTES == 98_560);
const _: () = assert!(chunk_len(NUM_CHUNKS - 1) == 2_496);
