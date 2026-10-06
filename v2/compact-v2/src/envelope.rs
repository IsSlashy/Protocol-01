//! The on-chain envelope WP6 builds around this format (SPEC.md §10). Byte
//! layouts only, plus the pure checks of the leased buffers (`lease.rs`): no
//! Solana dependency here, so the prover, the wasm client and the program
//! share one definition.
//!
//! Per proof of shape S, for every circuit of the shape:
//!   tx A  (overlaps proving)  create the buffer (random keypair address,
//!                             `buffer_account_bytes::<S>()`) + init + create
//!                             the `S::NUM_FRAGMENTS` receipts
//!   `S::NUM_CHUNKS` × WriteChunk  order-free: chunk c always lands at c·3,840
//!   `S::NUM_FRAGMENTS` × VerifyFragment  read-only on the buffer, each writes its receipt
//!   1 × pool transaction      Finalize by CPI (phase 2), pool instruction,
//!                             close the buffer and the receipts
//!
//! That is the per-flow buffer of the committed WP4 envelope, byte for byte.
//! Founder decision D-V10 adds one alternative (SPEC.md §10.1, SPEC-DELTA-V2-VALUE
//! §6.9): protocol-owned buffers reused under leases, with lessee-only writes,
//! receipts seeded by the lease nonce, a bond and an expiry; the per-flow
//! buffer stays accepted whatever the leased pool holds. `lease.rs` states
//! those rules as checks.
//!
//! The payload of a buffer is the proof, then the shape's output records
//! (`S::RECORDS` × RECORD_BYTES: none for R, two for V48 and V36).

use crate::layout::chunk_range;
use crate::params::{CHUNK_BYTES, RECORD_BYTES};
use crate::params::{ProfileR, ProfileV36, ProfileV48};
use crate::shape::Shape;

// ---- proof buffer (owner: verifier v2) --------------------------------------
pub const BUFFER_DISCRIMINATOR: [u8; 8] = *b"P1V2BUF\0";
pub const BUF_DISCRIMINATOR: usize = 0;
/// Per-flow buffer: the rent payer, which signs every chunk write and
/// receives all rent at close. Leased buffer: the protocol's buffer-pool
/// authority (the lessee is in the lease record, `lease.rs`).
pub const BUF_AUTHORITY: usize = 8;
/// u64 LE, bit c set once chunk c has been written.
pub const BUF_CHUNK_BITMAP: usize = 40;
/// u8: bit 0 = initialised; bit 1 = protocol-owned (a leased buffer, D-V10).
pub const BUF_FLAGS: usize = 48;
/// Flag bit 0 (the committed flag).
pub const FLAG_INITIALISED: u8 = 0x01;
/// Flag bit 1: a protocol-owned buffer, reused under leases (`lease.rs`).
pub const FLAG_PROTOCOL_OWNED: u8 = 0x02;
/// Flag bit 2 (WP10c): an operator buffer, a protocol-owned buffer that only
/// its authority leases, with a clean abort and no expiry to the fee pot.
pub const FLAG_OPERATOR: u8 = 0x04;
/// 15 reserved bytes (zero), then the payload: the proof, then the records.
pub const BUF_PROOF: usize = 64;

/// Bytes of the buffer account of shape `S`: the header, the proof, the records.
pub const fn buffer_account_bytes<S: Shape>() -> usize {
    BUF_PROOF + S::PAYLOAD_BYTES
}
/// Offset of output record `r` in the buffer account (after the proof).
pub const fn buf_record<S: Shape>(r: usize) -> usize {
    BUF_PROOF + S::PROOF_BYTES + r * RECORD_BYTES
}

/// Size of the payload of chunk `c` (the last one may be short).
pub const fn chunk_len<S: Shape>(c: usize) -> usize {
    let (start, end) = chunk_range::<S>(c);
    end - start
}

// ---- fragment receipt (owner: verifier v2) ----------------------------------
/// Per-flow receipt, PDA seeds [RECEIPT_SEED, buffer, [f]]. Created in tx A
/// (rent from the authority), written once by VerifyFragment, closed by
/// Finalize.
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
    use crate::shape::Shape;

    /// tx A. Accounts: authority (signer, writable), buffer (signer, writable,
    /// fresh, created by SystemProgram::CreateAccount earlier in the same tx),
    /// the receipt PDAs (writable), system program.
    pub struct InitBuffer;
    /// Accounts: authority or live lessee (signer), buffer (writable), and
    /// the lease record for a leased buffer. Idempotent: a retried chunk
    /// rewrites the same bytes. No lock: fragments take the buffer read-only
    /// so they can run in parallel, and a rewrite after a fragment ran gains
    /// nothing, because Finalize replays the header itself and compares the
    /// result with every receipt (SPEC.md §10).
    pub struct WriteChunk<'a> {
        pub chunk: u8,
        pub data: &'a [u8],
    }
    /// Accounts: buffer (read-only), receipt f (writable), any fee payer
    /// (per-flow; for a leased buffer the lessee pays the receipt's rent and
    /// the lease record is read). Permissionless: a copy of the transaction
    /// writes the same receipt.
    pub struct VerifyFragment {
        pub digest: [u8; 32],
        pub fragment: u8,
    }
    /// By CPI from the pool. Accounts: buffer (writable), the receipts
    /// (writable), authority (writable, rent destination), submitter (signer),
    /// consumer PDA (signer).
    pub struct Finalize<S: Shape> {
        pub circuit_id: u16,
        pub public_inputs: S::PiLimbs,
    }
}

// Pins: SPEC.md §10 states these numbers for profile R (the committed envelope).
const _: () = assert!(ProfileR::NUM_FRAGMENTS == 4);
const _: () = assert!(buffer_account_bytes::<ProfileR>() == 98_560);
const _: () = assert!(chunk_len::<ProfileR>(ProfileR::NUM_CHUNKS - 1) == 2_496);
const _: () = assert!(ProfileR::PAYLOAD_BYTES == ProfileR::PROOF_BYTES && CHUNK_BYTES == 3_840);
// Profile V48 at w_c = 61 [WP5]: the proof, then 2 records of 1,344 bytes
// (SPEC-DELTA-V2-VALUE §1.2, §4.3).
const _: () = assert!(ProfileV48::NUM_FRAGMENTS == 8 && ProfileV48::RECORDS == 2);
const _: () = assert!(buffer_account_bytes::<ProfileV48>() == 176_416);
const _: () = assert!(ProfileV48::PAYLOAD_BYTES == 176_352 && chunk_len::<ProfileV48>(ProfileV48::NUM_CHUNKS - 1) == 3_552);
const _: () = assert!(buf_record::<ProfileV48>(0) == 173_728 && buf_record::<ProfileV48>(1) == 175_072);
// Profile V36 at w_c = 61 [WP5]: the same records after a proof of 36 queries
// (SPEC-DELTA-V2-VALUE §2.1, row V36: 136,032 bytes in 36 chunks).
const _: () = assert!(ProfileV36::NUM_FRAGMENTS == 6 && ProfileV36::RECORDS == 2);
const _: () = assert!(buffer_account_bytes::<ProfileV36>() == 136_096);
const _: () = assert!(ProfileV36::PAYLOAD_BYTES == 136_032 && chunk_len::<ProfileV36>(ProfileV36::NUM_CHUNKS - 1) == 1_632);
const _: () = assert!(buf_record::<ProfileV36>(0) == 133_408 && buf_record::<ProfileV36>(1) == 134_752);
