//! Leased protocol-owned proof buffers: the one change of the committed WP4
//! envelope (founder decision D-V10; SPEC.md §10.1; SPEC-DELTA-V2-VALUE §6.9),
//! as a reference model the verifier-v2 program (WP6) and the value pool
//! (WP8) must reproduce. No Solana dependency: the state is plain data with a
//! byte layout, and every rule is a check that returns an error.
//!
//! The committed per-flow buffer (SPEC.md §10 row A: a fresh random address,
//! its creator as authority, closed to it with its receipts at the pool
//! transaction) keeps its layout, its receipt seeds and its rules, byte for
//! byte. A protocol-owned buffer (flag bit 1) is reused across flows under
//! leases, with four rules:
//!
//! 1. **Lessee-only writes.** [`Lease::lease`] records the lessee (the key that
//!    will submit the pool transaction), a fresh nonce, the bond and an expiry
//!    slot at most [`LEASE_MAX_SLOTS`] after the lease. Only a free buffer can
//!    be leased, and the chunk bitmap starts empty, so every flow rewrites the
//!    whole payload. [`write_chunk`] to a leased buffer is accepted only when
//!    signed by the live lessee, up to the expiry slot.
//! 2. **Receipts per lease.** The fragment receipts of a leased buffer are
//!    PDAs seeded by (buffer, lease nonce, fragment index)
//!    ([`leased_receipt_seeds`]). A receipt of another nonce can neither
//!    satisfy the pool transaction of the current lease nor block the creation
//!    of its receipts.
//! 3. **A bond and a maximum duration.** A lease costs [`LEASE_BOND_LAMPORTS`],
//!    refunded to the lessee by the consuming pool transaction
//!    ([`Lease::release`]) and forfeited to the fee pot by `expire_lease`
//!    ([`Lease::expire`], permissionless, only after the expiry slot), which
//!    also frees the buffer and closes the lease's receipts with their rent to
//!    the fee pot. A write, a fragment receipt or a pool transaction after the
//!    expiry slot is refused.
//! 4. **The per-flow buffer is always accepted.** [`authorize_pool_buffer`]
//!    takes a per-flow buffer on the committed rules alone: it reads no lease
//!    record and depends on nothing the leased pool holds.
//!
//! Account keys: [`seed_key`] turns a seed list into a key for this model
//! (SHA-256 over the seeds, then the program id). It stands in for the
//! program-derived address in the tests; the program derives the address from
//! the same seeds with the runtime's own derivation. The bond (0.01 SOL) and
//! the maximum duration (150 slots, about 60 s) are estimates [E] of
//! SPEC-DELTA-V2-VALUE §6.9, to be set against measured upload times (§14).

use crate::envelope::{
    BUFFER_DISCRIMINATOR, BUF_AUTHORITY, BUF_CHUNK_BITMAP, BUF_DISCRIMINATOR, BUF_FLAGS, BUF_PROOF, FLAG_INITIALISED,
    FLAG_OPERATOR, FLAG_PROTOCOL_OWNED, RECEIPT_SEED,
};
use crate::shape::Shape;
use p01_transcript_v2::Sha256;

/// The bond a lessee pays to lease a buffer: 0.01 SOL [E].
pub const LEASE_BOND_LAMPORTS: u64 = 10_000_000;
/// The longest lease: 150 slots after the lease, about 60 s [E].
pub const LEASE_MAX_SLOTS: u64 = 150;
/// WP10c: the longest lease of an operator buffer, the launch proof window W
/// (3E = 2,250 slots, zk_shielded launch_params P_W), so a flow slowed by the
/// network can still land within its window. zk_shielded's value_pool test
/// an_operator_lease_spans_the_launch_proof_window fails if W grows past it.
pub const OPERATOR_LEASE_MAX_SLOTS: u64 = 2_250;

// ---- lease record account (owner: verifier v2): PDA [LEASE_SEED, buffer] ----
pub const LEASE_SEED: &[u8] = b"p01v2-lease";
pub const LEASE_DISCRIMINATOR: [u8; 8] = *b"P1V2LSE\0";
pub const LEASE_DISC: usize = 0;
pub const LEASE_BUFFER: usize = 8;
/// The live lessee, zero when the buffer is free.
pub const LEASE_LESSEE: usize = 40;
/// u64 LE: the nonce of the live lease, or of the last one; 0 = never leased.
pub const LEASE_NONCE: usize = 72;
/// u64 LE: the bond held while leased (lamports above the account's rent).
pub const LEASE_BOND: usize = 80;
/// u64 LE: the last slot at which the lease is live.
pub const LEASE_EXPIRY: usize = 88;
/// u8: [`LEASE_STATE_FREE`] or [`LEASE_STATE_LEASED`].
pub const LEASE_STATE: usize = 96;
pub const LEASE_BUMP: usize = 97;
/// 6 reserved bytes (zero).
pub const LEASE_ACCOUNT_BYTES: usize = 104;
pub const LEASE_STATE_FREE: u8 = 0;
pub const LEASE_STATE_LEASED: u8 = 1;

// ---- leased receipts: PDA [LEASED_RECEIPT_SEED, buffer, u64le(nonce), [f]] ----
/// The seed prefix of a leased buffer's receipts. The per-flow receipts keep
/// the committed [`RECEIPT_SEED`] and seeds [RECEIPT_SEED, buffer, [f]].
pub const LEASED_RECEIPT_SEED: &[u8] = b"p01v2-lrcpt";
/// A leased receipt has the committed receipt layout (`envelope::RCPT_*`,
/// 80 bytes) under its own discriminator.
pub const LEASED_RECEIPT_DISCRIMINATOR: [u8; 8] = *b"P1V2LRC\0";

/// Why a lease rule refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LeaseError {
    /// `lease` on a buffer whose lease is live, or expired and not yet freed
    /// by `expire_lease` (rule 1: nobody takes over a flow).
    NotFree,
    /// The bond paid is not LEASE_BOND_LAMPORTS (rule 3).
    Bond { paid: u64 },
    /// A lease of 0 slots or of more than LEASE_MAX_SLOTS (rule 3).
    Duration { slots: u64 },
    /// `lease` on a buffer that is not protocol-owned, or a lease record of
    /// another buffer.
    WrongBuffer,
    /// A leased buffer written, verified or consumed without a live lease.
    NotLeased,
    /// A write or a pool transaction signed by another key than the live
    /// lessee (rule 1).
    NotLessee,
    /// A write, a receipt or a pool transaction after the expiry slot (rule 3).
    Expired,
    /// `expire_lease` at or before the expiry slot (rule 3).
    NotExpired,
    /// Receipt `fragment` is not the one the pool transaction must take: a
    /// receipt of another lease nonce, another buffer or another kind of
    /// buffer (rule 2), or a missing one.
    Receipt { fragment: usize },
    /// A leased flow that did not write every chunk of the payload in this lease.
    Chunks,
    /// A chunk index past the payload.
    ChunkIndex { chunk: usize },
    /// A per-flow write not signed by the buffer's authority (the committed rule).
    NotAuthority,
    /// Account bytes that do not decode (discriminator, state, flags).
    Layout,
}

// ---- the buffer header ---------------------------------------------------------

/// The header of a proof buffer (the committed layout of `envelope.rs`, the
/// BUF_PROOF bytes before the payload).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BufferHeader {
    /// Per-flow: the buffer's creator. Protocol-owned: the buffer pool's authority.
    pub authority: [u8; 32],
    /// Bit c set once chunk c has been written (in this lease, for a leased buffer).
    pub chunk_bitmap: u64,
    pub flags: u8,
}

impl BufferHeader {
    /// A per-flow buffer as tx A creates it (SPEC.md §10 row A).
    pub fn per_flow(authority: [u8; 32]) -> Self {
        BufferHeader { authority, chunk_bitmap: 0, flags: FLAG_INITIALISED }
    }

    /// A protocol-owned buffer of the leased pool.
    pub fn protocol_owned(pool_authority: [u8; 32]) -> Self {
        BufferHeader { authority: pool_authority, chunk_bitmap: 0, flags: FLAG_INITIALISED | FLAG_PROTOCOL_OWNED }
    }

    pub fn is_protocol_owned(&self) -> bool {
        self.flags & FLAG_PROTOCOL_OWNED != 0
    }
    /// WP10c: an operator buffer (protocol-owned, leased by its authority alone).
    pub fn operator(authority: [u8; 32]) -> Self {
        BufferHeader { authority, chunk_bitmap: 0, flags: FLAG_INITIALISED | FLAG_PROTOCOL_OWNED | FLAG_OPERATOR }
    }
    pub fn is_operator(&self) -> bool {
        self.flags & FLAG_OPERATOR != 0
    }

    pub fn to_bytes(&self) -> [u8; BUF_PROOF] {
        let mut b = [0u8; BUF_PROOF];
        b[BUF_DISCRIMINATOR..BUF_DISCRIMINATOR + 8].copy_from_slice(&BUFFER_DISCRIMINATOR);
        b[BUF_AUTHORITY..BUF_AUTHORITY + 32].copy_from_slice(&self.authority);
        b[BUF_CHUNK_BITMAP..BUF_CHUNK_BITMAP + 8].copy_from_slice(&self.chunk_bitmap.to_le_bytes());
        b[BUF_FLAGS] = self.flags;
        b
    }

    pub fn from_bytes(b: &[u8]) -> Result<Self, LeaseError> {
        if b.len() < BUF_PROOF || b[BUF_DISCRIMINATOR..BUF_DISCRIMINATOR + 8] != BUFFER_DISCRIMINATOR {
            return Err(LeaseError::Layout);
        }
        let flags = b[BUF_FLAGS];
        if flags & FLAG_INITIALISED == 0 || flags & !(FLAG_INITIALISED | FLAG_PROTOCOL_OWNED | FLAG_OPERATOR) != 0 {
            return Err(LeaseError::Layout);
        }
        if flags & FLAG_OPERATOR != 0 && flags & FLAG_PROTOCOL_OWNED == 0 {
            return Err(LeaseError::Layout);
        }
        if b[BUF_FLAGS + 1..BUF_PROOF].iter().any(|&x| x != 0) {
            return Err(LeaseError::Layout);
        }
        let mut authority = [0u8; 32];
        authority.copy_from_slice(&b[BUF_AUTHORITY..BUF_AUTHORITY + 32]);
        let mut bm = [0u8; 8];
        bm.copy_from_slice(&b[BUF_CHUNK_BITMAP..BUF_CHUNK_BITMAP + 8]);
        Ok(BufferHeader { authority, chunk_bitmap: u64::from_le_bytes(bm), flags })
    }
}

// ---- the lease record -----------------------------------------------------------

/// Who receives the bond and the rent of the receipts when a lease ends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Payee {
    /// The lessee: the consuming pool transaction released the lease.
    Lessee([u8; 32]),
    /// The fee pot (SPEC-DELTA-V2-VALUE §6.12), added to its surplus counter:
    /// `expire_lease` forfeited the lease.
    FeePot,
}

/// How a lease ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Settlement {
    /// The bond, and who receives it.
    pub bond: u64,
    pub to: Payee,
    /// The nonce whose receipts close, their rent to the same payee.
    pub receipts_of_nonce: u64,
}

/// The lease record of one protocol-owned buffer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Lease {
    pub buffer: [u8; 32],
    pub leased: bool,
    pub lessee: [u8; 32],
    pub nonce: u64,
    pub bond: u64,
    pub expiry_slot: u64,
}

impl Lease {
    /// The record of a buffer never leased.
    pub fn new(buffer: [u8; 32]) -> Self {
        Lease { buffer, leased: false, lessee: [0u8; 32], nonce: 0, bond: 0, expiry_slot: 0 }
    }

    /// Live at slot `now`: leased, and not past its expiry slot.
    pub fn is_live(&self, now: u64) -> bool {
        self.leased && now <= self.expiry_slot
    }

    /// `lease(buffer)` at slot `now` for `slots` slots (rules 1 and 3): the
    /// buffer must be protocol-owned and free, the bond exactly
    /// LEASE_BOND_LAMPORTS and the duration 1..=LEASE_MAX_SLOTS. The nonce is
    /// fresh (the previous one plus one), and the chunk bitmap is emptied, so
    /// the flow must rewrite the whole payload. Returns the nonce.
    pub fn lease(
        &mut self,
        header: &mut BufferHeader,
        lessee: &[u8; 32],
        now: u64,
        bond_paid: u64,
        slots: u64,
    ) -> Result<u64, LeaseError> {
        if !header.is_protocol_owned() {
            return Err(LeaseError::WrongBuffer);
        }
        if self.leased {
            return Err(LeaseError::NotFree);
        }
        if header.is_operator() && lessee != &header.authority {
            return Err(LeaseError::NotAuthority);
        }
        if bond_paid != LEASE_BOND_LAMPORTS {
            return Err(LeaseError::Bond { paid: bond_paid });
        }
        let max = if header.is_operator() { OPERATOR_LEASE_MAX_SLOTS } else { LEASE_MAX_SLOTS };
        if slots == 0 || slots > max {
            return Err(LeaseError::Duration { slots });
        }
        let nonce = self.nonce.checked_add(1).ok_or(LeaseError::Layout)?;
        let expiry_slot = now.checked_add(slots).ok_or(LeaseError::Duration { slots })?;
        *self = Lease { buffer: self.buffer, leased: true, lessee: *lessee, nonce, bond: bond_paid, expiry_slot };
        header.chunk_bitmap = 0;
        Ok(nonce)
    }

    /// A chunk write to the leased buffer (rule 1): only the live lessee, up
    /// to the expiry slot.
    pub fn authorize_write(&self, signer: &[u8; 32], now: u64) -> Result<(), LeaseError> {
        if !self.leased {
            return Err(LeaseError::NotLeased);
        }
        if now > self.expiry_slot {
            return Err(LeaseError::Expired);
        }
        if signer != &self.lessee {
            return Err(LeaseError::NotLessee);
        }
        Ok(())
    }

    /// The consuming pool transaction releases the lease (rule 3): the buffer
    /// is free again, and the bond and the rent of this lease's receipts go
    /// back to the lessee.
    pub fn release(&mut self) -> Result<Settlement, LeaseError> {
        if !self.leased {
            return Err(LeaseError::NotLeased);
        }
        let s = Settlement { bond: self.bond, to: Payee::Lessee(self.lessee), receipts_of_nonce: self.nonce };
        self.leased = false;
        self.lessee = [0u8; 32];
        self.bond = 0;
        Ok(s)
    }

    /// `expire_lease` (permissionless) at slot `now` (rule 3): refused while
    /// the lease can still be used (up to its expiry slot); afterwards the
    /// buffer is free, the bond is forfeited to the fee pot, and the stale
    /// receipts close with their rent to the fee pot.
    /// WP10c clean abort of an operator buffer's lease by its lessee (the
    /// operator), live or past its expiry: the bond and the receipts' rent go
    /// back to the operator and the buffer is free for the next flow.
    pub fn release_operator(&mut self, header: &BufferHeader, signer: &[u8; 32]) -> Result<Settlement, LeaseError> {
        if !header.is_operator() {
            return Err(LeaseError::WrongBuffer);
        }
        if !self.leased {
            return Err(LeaseError::NotLeased);
        }
        if signer != &self.lessee {
            return Err(LeaseError::NotLessee);
        }
        self.release()
    }
    /// `expire` with the buffer kind: refused on an operator buffer (nobody
    /// else can lease it, so an expired operator lease blocks no one; its
    /// operator releases it with `release_operator`).
    pub fn expire_checked(&mut self, header: &BufferHeader, now: u64) -> Result<Settlement, LeaseError> {
        if header.is_operator() {
            return Err(LeaseError::WrongBuffer);
        }
        self.expire(now)
    }
    pub fn expire(&mut self, now: u64) -> Result<Settlement, LeaseError> {
        if !self.leased {
            return Err(LeaseError::NotLeased);
        }
        if now <= self.expiry_slot {
            return Err(LeaseError::NotExpired);
        }
        let s = Settlement { bond: self.bond, to: Payee::FeePot, receipts_of_nonce: self.nonce };
        self.leased = false;
        self.lessee = [0u8; 32];
        self.bond = 0;
        Ok(s)
    }

    pub fn to_bytes(&self, bump: u8) -> [u8; LEASE_ACCOUNT_BYTES] {
        let mut b = [0u8; LEASE_ACCOUNT_BYTES];
        b[LEASE_DISC..LEASE_DISC + 8].copy_from_slice(&LEASE_DISCRIMINATOR);
        b[LEASE_BUFFER..LEASE_BUFFER + 32].copy_from_slice(&self.buffer);
        b[LEASE_LESSEE..LEASE_LESSEE + 32].copy_from_slice(&self.lessee);
        b[LEASE_NONCE..LEASE_NONCE + 8].copy_from_slice(&self.nonce.to_le_bytes());
        b[LEASE_BOND..LEASE_BOND + 8].copy_from_slice(&self.bond.to_le_bytes());
        b[LEASE_EXPIRY..LEASE_EXPIRY + 8].copy_from_slice(&self.expiry_slot.to_le_bytes());
        b[LEASE_STATE] = if self.leased { LEASE_STATE_LEASED } else { LEASE_STATE_FREE };
        b[LEASE_BUMP] = bump;
        b
    }

    pub fn from_bytes(b: &[u8]) -> Result<Self, LeaseError> {
        if b.len() != LEASE_ACCOUNT_BYTES || b[LEASE_DISC..LEASE_DISC + 8] != LEASE_DISCRIMINATOR {
            return Err(LeaseError::Layout);
        }
        let leased = match b[LEASE_STATE] {
            LEASE_STATE_FREE => false,
            LEASE_STATE_LEASED => true,
            _ => return Err(LeaseError::Layout),
        };
        if b[LEASE_BUMP + 1..].iter().any(|&x| x != 0) {
            return Err(LeaseError::Layout);
        }
        let key = |off: usize| -> [u8; 32] {
            let mut k = [0u8; 32];
            k.copy_from_slice(&b[off..off + 32]);
            k
        };
        let word = |off: usize| -> u64 {
            let mut w = [0u8; 8];
            w.copy_from_slice(&b[off..off + 8]);
            u64::from_le_bytes(w)
        };
        Ok(Lease {
            buffer: key(LEASE_BUFFER),
            leased,
            lessee: key(LEASE_LESSEE),
            nonce: word(LEASE_NONCE),
            bond: word(LEASE_BOND),
            expiry_slot: word(LEASE_EXPIRY),
        })
    }
}

// ---- chunk writes -------------------------------------------------------------------

/// WriteChunk (SPEC.md §10 row B) of chunk `chunk` of shape `S` into the
/// buffer `buffer`, signed by `signer` at slot `now`. A per-flow buffer takes
/// its authority's writes (the committed rule); a protocol-owned buffer takes
/// the live lessee's alone (rule 1). The chunk's bit is set in the bitmap.
pub fn write_chunk<S: Shape>(
    header: &mut BufferHeader,
    lease: Option<&Lease>,
    buffer: &[u8; 32],
    signer: &[u8; 32],
    now: u64,
    chunk: usize,
) -> Result<(), LeaseError> {
    if chunk >= S::NUM_CHUNKS {
        return Err(LeaseError::ChunkIndex { chunk });
    }
    if header.is_operator() {
        // WP10c: an operator buffer is written by its authority (its only possible lessee); the lease's emptied
        // bitmap and nonce still decide what its pool transaction accepts
        if signer != &header.authority {
            return Err(LeaseError::NotAuthority);
        }
    } else if header.is_protocol_owned() {
        let lease = lease.ok_or(LeaseError::NotLeased)?;
        if &lease.buffer != buffer {
            return Err(LeaseError::WrongBuffer);
        }
        lease.authorize_write(signer, now)?;
    } else if signer != &header.authority {
        return Err(LeaseError::NotAuthority);
    }
    header.chunk_bitmap |= 1u64 << chunk;
    Ok(())
}

// ---- receipts --------------------------------------------------------------------

/// The seeds of one fragment receipt: [prefix, buffer, (u64le nonce,) [f]].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReceiptSeeds {
    prefix: &'static [u8],
    buffer: [u8; 32],
    nonce: Option<[u8; 8]>,
    fragment: [u8; 1],
}

impl ReceiptSeeds {
    /// The seeds, in order.
    pub fn parts(&self) -> ([&[u8]; 4], usize) {
        match &self.nonce {
            Some(n) => ([self.prefix, &self.buffer, n, &self.fragment], 4),
            None => ([self.prefix, &self.buffer, &self.fragment, &[]], 3),
        }
    }
}

/// The committed per-flow receipt seeds: [RECEIPT_SEED, buffer, [f]].
pub fn per_flow_receipt_seeds(buffer: &[u8; 32], f: u8) -> ReceiptSeeds {
    ReceiptSeeds { prefix: RECEIPT_SEED, buffer: *buffer, nonce: None, fragment: [f] }
}

/// A leased buffer's receipt seeds (rule 2): [LEASED_RECEIPT_SEED, buffer,
/// u64le(nonce), [f]].
pub fn leased_receipt_seeds(buffer: &[u8; 32], nonce: u64, f: u8) -> ReceiptSeeds {
    ReceiptSeeds { prefix: LEASED_RECEIPT_SEED, buffer: *buffer, nonce: Some(nonce.to_le_bytes()), fragment: [f] }
}

/// The key this model gives the account of `seeds` under `program`: SHA-256
/// of the seeds, then the program id. The seeds have fixed lengths within each
/// kind, and the two prefixes have different lengths, so distinct seed lists
/// give distinct byte strings.
pub fn seed_key<H: Sha256>(program: &[u8; 32], seeds: &ReceiptSeeds) -> [u8; 32] {
    let (parts, n) = seeds.parts();
    match n {
        3 => H::hashv(&[parts[0], parts[1], parts[2], program]),
        _ => H::hashv(&[parts[0], parts[1], parts[2], parts[3], program]),
    }
}

/// The receipt VerifyFragment `f` writes for the buffer at slot `now`: the
/// committed per-flow receipt, or for a leased buffer the live lease's
/// receipt, seeded by its nonce (rule 2); refused after the expiry slot.
pub fn fragment_receipt_key<S: Shape, H: Sha256>(
    program: &[u8; 32],
    buffer: &[u8; 32],
    header: &BufferHeader,
    lease: Option<&Lease>,
    now: u64,
    f: usize,
) -> Result<[u8; 32], LeaseError> {
    if f >= S::NUM_FRAGMENTS {
        return Err(LeaseError::Receipt { fragment: f });
    }
    if !header.is_protocol_owned() {
        return Ok(seed_key::<H>(program, &per_flow_receipt_seeds(buffer, f as u8)));
    }
    let lease = lease.ok_or(LeaseError::NotLeased)?;
    if &lease.buffer != buffer {
        return Err(LeaseError::WrongBuffer);
    }
    if !lease.leased {
        return Err(LeaseError::NotLeased);
    }
    if now > lease.expiry_slot {
        return Err(LeaseError::Expired);
    }
    Ok(seed_key::<H>(program, &leased_receipt_seeds(buffer, lease.nonce, f as u8)))
}

// ---- the pool transaction ------------------------------------------------------

/// The kind of buffer a pool transaction consumed, and where its rent goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Consumed {
    /// The committed per-flow buffer: it and its receipts close, all rent to
    /// the buffer's authority.
    PerFlow { rent_to: [u8; 32] },
    /// A leased buffer: the lease is released (`Lease::release`): the bond and
    /// the receipts' rent back to the lessee; the buffer stays.
    Leased { nonce: u64 },
}

/// SPEC-DELTA-V2-VALUE §7.3 step 1, the buffer of the pool transaction, at
/// slot `now`, signed by `submitter`, with the receipt accounts `receipts` (in
/// fragment order). Phase 2 (`verify::finalize`) then checks the receipts'
/// transcript states, as committed.
///
/// - A per-flow buffer (rule 4): the committed envelope alone, whatever the
///   leased pool holds: the receipts are the per-flow PDAs of this buffer.
/// - A protocol-owned buffer (rules 1 to 3): a live lease of this buffer names
///   the submitter as lessee, the slot is not past the expiry, every chunk of
///   the payload was written in this lease, and receipt f is the PDA seeded by
///   (buffer, live nonce, f).
pub fn authorize_pool_buffer<S: Shape, H: Sha256>(
    program: &[u8; 32],
    buffer: &[u8; 32],
    header: &BufferHeader,
    lease: Option<&Lease>,
    submitter: &[u8; 32],
    now: u64,
    receipts: &[[u8; 32]],
) -> Result<Consumed, LeaseError> {
    if receipts.len() != S::NUM_FRAGMENTS {
        return Err(LeaseError::Receipt { fragment: receipts.len().min(S::NUM_FRAGMENTS) });
    }
    if !header.is_protocol_owned() {
        for (f, key) in receipts.iter().enumerate() {
            if key != &seed_key::<H>(program, &per_flow_receipt_seeds(buffer, f as u8)) {
                return Err(LeaseError::Receipt { fragment: f });
            }
        }
        return Ok(Consumed::PerFlow { rent_to: header.authority });
    }
    let lease = lease.ok_or(LeaseError::NotLeased)?;
    if &lease.buffer != buffer {
        return Err(LeaseError::WrongBuffer);
    }
    if !lease.leased {
        return Err(LeaseError::NotLeased);
    }
    if now > lease.expiry_slot {
        return Err(LeaseError::Expired);
    }
    if submitter != &lease.lessee {
        return Err(LeaseError::NotLessee);
    }
    if header.chunk_bitmap != S::CHUNKS_FULL {
        return Err(LeaseError::Chunks);
    }
    for (f, key) in receipts.iter().enumerate() {
        if key != &seed_key::<H>(program, &leased_receipt_seeds(buffer, lease.nonce, f as u8)) {
            return Err(LeaseError::Receipt { fragment: f });
        }
    }
    Ok(Consumed::Leased { nonce: lease.nonce })
}

// Layout pins: the lease record's fields tile its 104 bytes, and the two receipt
// prefixes differ in length (so no per-flow seed list concatenates to a leased one).
const _: () = assert!(LEASE_LESSEE == LEASE_BUFFER + 32 && LEASE_NONCE == LEASE_LESSEE + 32);
const _: () = assert!(LEASE_BOND == LEASE_NONCE + 8 && LEASE_EXPIRY == LEASE_BOND + 8 && LEASE_STATE == LEASE_EXPIRY + 8);
const _: () = assert!(LEASE_BUMP == LEASE_STATE + 1 && LEASE_ACCOUNT_BYTES == 104);
const _: () = assert!(LEASED_RECEIPT_SEED.len() != RECEIPT_SEED.len());
const _: () = assert!(LEASE_BOND_LAMPORTS == 10_000_000 && LEASE_MAX_SLOTS == 150);
