//! p01_stark_verifier_v2: the verifier program of the value join-split (VJS)
//! proof shape (SPEC-DELTA-V2-VALUE section 13, WP6; compact-v2 SPEC sections
//! 8 to 10 and 10.1).
//!
//! The proof logic is compact-v2's no_std verifier (`verify::verify_fragment_in`,
//! `verify::finalize_in`) and the VJS AIR of v2/vjs (`VjsAir`, phase 2); the
//! buffer, receipt and lease rules are compact-v2's `envelope.rs` and `lease.rs`
//! models. This file only maps them onto accounts: real PDAs, lamport moves,
//! account creation and closing.
//!
//! Instructions: init_buffer (per-flow), init_pool_buffer, lease, write_chunk,
//! verify_fragment, verify_phase2_part, aggregate_receipts, finalize (CPI from
//! zk_shielded only), expire_lease (CPI from zk_shielded only), close_per_flow.
//!
//! D12 (founder 2026-11-04, lane ext4-2): after the fragments and the parts,
//! `aggregate_receipts` checks the NUM_RECEIPTS receipts as finalize did,
//! writes their one transcript state and the parts' sum into ONE aggregate
//! receipt, and closes them; the pool transaction (payments and claims alike)
//! names that account instead of the receipts.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::program::set_return_data;
use anchor_lang::system_program;
use p01_compact_v2::envelope::{
    buf_record, buffer_account_bytes, chunk_len, BUF_CHUNK_BITMAP, BUF_PROOF, CONSUMER_SEED, RCPT_BUFFER, RCPT_BUMP,
    RCPT_DISCRIMINATOR, RCPT_FRAGMENT, RCPT_STATE, RCPT_TRANSCRIPT_STATE, RECEIPT_ACCOUNT_BYTES,
    RECEIPT_DISCRIMINATOR, RECEIPT_SEED,
};
use p01_compact_v2::layout::chunk_range;
use p01_compact_v2::lease::{
    self as model, BufferHeader, Lease, LeaseError, LEASED_RECEIPT_DISCRIMINATOR, LEASED_RECEIPT_SEED,
    LEASE_ACCOUNT_BYTES, LEASE_BUMP, LEASE_SEED,
};
use p01_compact_v2::params::CIRCUIT_VJS;
use p01_compact_v2::shape::Shape;
use p01_compact_v2::statement::PublicStatement;
use p01_compact_v2::proof::ProofView;
use p01_compact_v2::verify::{recombine_quotient, replay_transcript_into, verify_fragment_in, Scratch};
use p01_compact_v2::{Ext, EXT_BYTES};

declare_id!("DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN");

/// The one consuming program (the "deployment" of every statement): zk_shielded.
pub const CONSUMER_PROGRAM: Pubkey = pubkey!("GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c");

/// The pinned shape: V61 (F_p^4, q = 61, grinding 20; lane ext4). The F_p^3
/// shapes V48 (D-V2) and its fallback V36 (feature `shape-v36`) are retired:
/// their proofs are refused by length and by the header's shape field.
pub type S = p01_compact_v2::ProfileV61;

/// The program's AIR table: the VJS AIR alone (circuit 8). No test AIR.
pub type Air = p01_vjs::VjsAir<S>;

pub const NUM_FRAGMENTS: usize = <S as Shape>::NUM_FRAGMENTS;
/// Phase 2 runs in PHASE2_PARTS permissionless transactions next to the
/// fragments (`verify_phase2_part`), each leaving a part receipt: index
/// NUM_FRAGMENTS + k in the receipt family, 112 bytes (the 80-byte receipt,
/// then the part's value, an F_p^4 element of EXT_BYTES = 32 bytes). The pool
/// transaction's finalize checks that the parts sum to q(z) recombined from
/// the OOD chunks.
pub const NUM_PARTS: usize = p01_vjs::air::PHASE2_PARTS;
pub const NUM_RECEIPTS: usize = NUM_FRAGMENTS + NUM_PARTS;
pub const PART_VALUE: usize = RECEIPT_ACCOUNT_BYTES;
pub const PART_RECEIPT_BYTES: usize = RECEIPT_ACCOUNT_BYTES + EXT_BYTES;
const _: () = assert!(PART_RECEIPT_BYTES == 112);
pub const fn receipt_len(f: usize) -> usize {
    if f < NUM_FRAGMENTS {
        RECEIPT_ACCOUNT_BYTES
    } else {
        PART_RECEIPT_BYTES
    }
}
/// D12: the aggregate receipt of a buffer, written once by `aggregate_receipts`
/// when every receipt is verified and carries one transcript state, named by
/// the pool transaction, closed by finalize (or with an abandoned flow).
/// Per-flow PDA [AGGREGATE_SEED, buffer]; leased PDA [LEASED_AGGREGATE_SEED,
/// buffer, u64le(nonce)], so an aggregate of one lease never serves another.
/// Layout: discriminator 8, buffer 32, bump 1, the receipts' transcript state
/// 32, the sum of the parts' values (an F_p^4 element, EXT_BYTES = 32): 105
/// bytes. No state byte: the account exists only once complete.
pub const AGGREGATE_SEED: &[u8] = b"p01v2-agg";
pub const LEASED_AGGREGATE_SEED: &[u8] = b"p01v2-lagg";
pub const AGGREGATE_DISCRIMINATOR: [u8; 8] = *b"P1V2AGG\0";
pub const LEASED_AGGREGATE_DISCRIMINATOR: [u8; 8] = *b"P1V2LAG\0";
pub const AGG_DISCRIMINATOR: usize = 0;
pub const AGG_BUFFER: usize = 8;
pub const AGG_BUMP: usize = 40;
pub const AGG_TRANSCRIPT_STATE: usize = 41;
pub const AGG_PARTS_SUM: usize = 73;
pub const AGGREGATE_ACCOUNT_BYTES: usize = AGG_PARTS_SUM + EXT_BYTES;
const _: () = assert!(AGGREGATE_ACCOUNT_BYTES == 105);
// An aggregate never has a receipt's size, so the close paths tell them apart before any check.
const _: () = assert!(AGGREGATE_ACCOUNT_BYTES != RECEIPT_ACCOUNT_BYTES && AGGREGATE_ACCOUNT_BYTES != PART_RECEIPT_BYTES);
pub const NUM_CHUNKS: usize = <S as Shape>::NUM_CHUNKS;
pub const BUFFER_BYTES: usize = buffer_account_bytes::<S>();
pub const PI_LIMBS: usize = 40;
const _: () = assert!(<S as Shape>::PI_FELTS == PI_LIMBS);

/// SHA-256 through the `sol_sha256` syscall.
pub struct SolSha;
impl p01_transcript_v2::Sha256 for SolSha {
    fn hashv(parts: &[&[u8]]) -> [u8; 32] {
        solana_sha256_hasher::hashv(parts).to_bytes()
    }
}

#[error_code]
pub enum VerifierError {
    #[msg("account layout, owner, size or address")]
    BadAccount = 0,
    #[msg("buffer is not fresh")]
    NotFresh,
    #[msg("signer is not the buffer authority")]
    NotAuthority,
    #[msg("signer is not the live lessee")]
    NotLessee,
    #[msg("lease expired")]
    Expired,
    #[msg("lease not expired")]
    NotExpired,
    #[msg("buffer not leased")]
    NotLeased,
    #[msg("lease not free")]
    NotFree,
    #[msg("bond is not the lease bond")]
    Bond,
    #[msg("lease duration")]
    Duration,
    #[msg("not every chunk written in this lease")]
    Chunks,
    #[msg("chunk index or length")]
    ChunkIndex,
    #[msg("receipt account")]
    Receipt,
    #[msg("receipt not verified")]
    ReceiptState,
    #[msg("wrong buffer kind")]
    WrongBuffer,
    #[msg("consumer PDA")]
    Consumer,
    #[msg("rent destination")]
    RentTo,
    #[msg("circuit")]
    Circuit,
    // compact-v2 verify errors
    #[msg("proof length")]
    ProofLength,
    #[msg("proof header")]
    ProofHeader,
    #[msg("non-canonical field element")]
    NonCanonical,
    #[msg("transcript or proof of work")]
    Transcript,
    #[msg("Merkle opening")]
    Merkle,
    #[msg("terminal (final polynomial)")]
    Terminal,
    #[msg("DEEP denominator")]
    Deep,
    #[msg("fragment index")]
    Fragment,
    #[msg("public inputs")]
    PublicInputs,
    #[msg("AIR identity at z")]
    Phase2Mismatch,
    #[msg("AIR")]
    AirRefused,
    #[msg("receipts do not match the replay")]
    Receipts,
    #[msg("internal")]
    Internal,
    // D12, appended so that no earlier code moves
    #[msg("aggregate receipt")]
    Aggregate,
}

fn verr(e: p01_compact_v2::Error) -> Error {
    use p01_compact_v2::Error as E;
    match e {
        E::WrongLength { .. } => VerifierError::ProofLength,
        E::BadMagic | E::BadVersion { .. } | E::BadShape { .. } => VerifierError::ProofHeader,
        E::NonCanonical { .. } => VerifierError::NonCanonical,
        E::Transcript(_) => VerifierError::Transcript,
        E::Merkle { .. } => VerifierError::Merkle,
        E::Terminal { .. } => VerifierError::Terminal,
        E::DeepDenominatorZero => VerifierError::Deep,
        E::BadFragment { .. } => VerifierError::Fragment,
        E::PublicInputs => VerifierError::PublicInputs,
        E::Phase2Mismatch => VerifierError::Phase2Mismatch,
        E::Air => VerifierError::AirRefused,
        E::Receipts => VerifierError::Receipts,
        E::ProverInvariant => VerifierError::Internal,
    }
    .into()
}

fn lerr(e: LeaseError) -> Error {
    match e {
        LeaseError::NotFree => VerifierError::NotFree,
        LeaseError::Bond { .. } => VerifierError::Bond,
        LeaseError::Duration { .. } => VerifierError::Duration,
        LeaseError::WrongBuffer => VerifierError::WrongBuffer,
        LeaseError::NotLeased => VerifierError::NotLeased,
        LeaseError::NotLessee => VerifierError::NotLessee,
        LeaseError::Expired => VerifierError::Expired,
        LeaseError::NotExpired => VerifierError::NotExpired,
        LeaseError::Receipt { .. } => VerifierError::Receipt,
        LeaseError::Chunks => VerifierError::Chunks,
        LeaseError::ChunkIndex { .. } => VerifierError::ChunkIndex,
        LeaseError::NotAuthority => VerifierError::NotAuthority,
        _ => VerifierError::BadAccount,
    }
    .into()
}

// ---- helpers ---------------------------------------------------------------------

/// The working state of a fragment or of phase 2, on the heap and zeroed in
/// place (19,400 bytes for V61 [D]: the challenges 11,144, the OOD frame
/// 4,160 and the final polynomial 4,096, the sizes compact-v2's
/// tests/shapes.rs pins; an SBF stack frame is 4 KB).
fn scratch() -> Box<Scratch<S>> {
    let layout = core::alloc::Layout::new::<Scratch<S>>();
    // SAFETY: Scratch holds only arrays of integers and field elements (u64
    // limbs), for which all-zero bytes are a valid value; the pointer comes
    // from the global allocator with Scratch's own layout.
    unsafe {
        let p = std::alloc::alloc_zeroed(layout) as *mut Scratch<S>;
        if p.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        Box::from_raw(p)
    }
}

fn key_bytes(k: &Pubkey) -> [u8; 32] {
    k.to_bytes()
}

/// A buffer account of this program: owner, size, header.
fn read_buffer(buffer: &AccountInfo) -> Result<BufferHeader> {
    require_keys_eq!(*buffer.owner, crate::ID, VerifierError::BadAccount);
    let d = buffer.try_borrow_data()?;
    require!(d.len() == BUFFER_BYTES, VerifierError::BadAccount);
    BufferHeader::from_bytes(&d[..BUF_PROOF]).map_err(|_| error!(VerifierError::BadAccount))
}

fn write_bitmap(buffer: &AccountInfo, bitmap: u64) -> Result<()> {
    let mut d = buffer.try_borrow_mut_data()?;
    d[BUF_CHUNK_BITMAP..BUF_CHUNK_BITMAP + 8].copy_from_slice(&bitmap.to_le_bytes());
    Ok(())
}

/// The lease record of `buffer`: owner, size, address (stored bump), buffer field.
fn read_lease(rec: &AccountInfo, buffer: &Pubkey) -> Result<(Lease, u8)> {
    require_keys_eq!(*rec.owner, crate::ID, VerifierError::BadAccount);
    let d = rec.try_borrow_data()?;
    require!(d.len() == LEASE_ACCOUNT_BYTES, VerifierError::BadAccount);
    let lease = Lease::from_bytes(&d).map_err(|_| error!(VerifierError::BadAccount))?;
    let bump = d[LEASE_BUMP];
    drop(d);
    require!(is_pda(rec.key, &[LEASE_SEED, buffer.as_ref(), &[bump]]), VerifierError::BadAccount);
    require!(lease.buffer == key_bytes(buffer), VerifierError::WrongBuffer);
    Ok((lease, bump))
}

fn write_lease(rec: &AccountInfo, lease: &Lease, bump: u8) -> Result<()> {
    rec.try_borrow_mut_data()?.copy_from_slice(&lease.to_bytes(bump));
    Ok(())
}

/// Which receipt PDA family: per-flow [RECEIPT_SEED, buffer, [f]] or leased
/// [LEASED_RECEIPT_SEED, buffer, u64le(nonce), [f]].
#[derive(Clone, Copy)]
enum Kind {
    PerFlow,
    Leased(u64),
}

impl Kind {
    fn discriminator(self) -> [u8; 8] {
        match self {
            Kind::PerFlow => RECEIPT_DISCRIMINATOR,
            Kind::Leased(_) => LEASED_RECEIPT_DISCRIMINATOR,
        }
    }

    fn aggregate_discriminator(self) -> [u8; 8] {
        match self {
            Kind::PerFlow => AGGREGATE_DISCRIMINATOR,
            Kind::Leased(_) => LEASED_AGGREGATE_DISCRIMINATOR,
        }
    }
}

/// WP10c repair (CU): true when `key` is the address `create_program_address(seeds, crate::ID)` returns, the
/// seeds ending with the stored bump. One `sol_sha256` over the same bytes Solana hashes for a PDA (the seeds, the
/// program id, "ProgramDerivedAddress") instead of `create_program_address` (1,500 CU each, two per
/// verify_fragment). The curve test that `create_program_address` adds is not needed here: every caller has already
/// checked that the account is owned by this program, and an account at a hash output that happened to be on the
/// curve could only have been created by the holder of its private key, which nobody can derive from a hash output;
/// this program itself only ever creates PDAs at bumps from find_program_address (off the curve).
fn is_pda(key: &Pubkey, seeds: &[&[u8]]) -> bool {
    // our seed lists have at most 5 entries (the leased receipt); Solana refuses a seed over 32 bytes
    const MAX_SEEDS: usize = 5;
    if seeds.len() > MAX_SEEDS || seeds.iter().any(|s| s.len() > 32) {
        return false;
    }
    let mut parts: [&[u8]; MAX_SEEDS + 2] = [&[]; MAX_SEEDS + 2];
    parts[..seeds.len()].copy_from_slice(seeds);
    let id = crate::ID;
    parts[seeds.len()] = id.as_ref();
    parts[seeds.len() + 1] = PDA_MARKER;
    solana_sha256_hasher::hashv(&parts[..seeds.len() + 2]).to_bytes() == key.to_bytes()
}
const PDA_MARKER: &[u8] = b"ProgramDerivedAddress";

fn receipt_matches(kind: Kind, key: &Pubkey, buffer: &Pubkey, f: u8, bump: u8) -> bool {
    match kind {
        Kind::PerFlow => is_pda(key, &[RECEIPT_SEED, buffer.as_ref(), &[f], &[bump]]),
        Kind::Leased(n) => is_pda(key, &[LEASED_RECEIPT_SEED, buffer.as_ref(), &n.to_le_bytes(), &[f], &[bump]]),
    }
}

fn find_receipt(kind: Kind, buffer: &Pubkey, f: u8) -> (Pubkey, u8) {
    match kind {
        Kind::PerFlow => Pubkey::find_program_address(&[RECEIPT_SEED, buffer.as_ref(), &[f]], &crate::ID),
        Kind::Leased(n) => {
            Pubkey::find_program_address(&[LEASED_RECEIPT_SEED, buffer.as_ref(), &n.to_le_bytes(), &[f]], &crate::ID)
        }
    }
}

/// Receipt `f` of `buffer` in family `kind`: owner, size, discriminator,
/// fields, and its address from the stored bump. Returns (state, transcript state).
fn read_receipt(acc: &AccountInfo, kind: Kind, buffer: &Pubkey, f: u8) -> Result<(u8, [u8; 32])> {
    require_keys_eq!(*acc.owner, crate::ID, VerifierError::Receipt);
    let d = acc.try_borrow_data()?;
    require!(d.len() == receipt_len(f as usize), VerifierError::Receipt);
    require!(d[RCPT_DISCRIMINATOR..RCPT_DISCRIMINATOR + 8] == kind.discriminator(), VerifierError::Receipt);
    require!(d[RCPT_BUFFER..RCPT_BUFFER + 32] == buffer.to_bytes(), VerifierError::Receipt);
    require!(d[RCPT_FRAGMENT] == f, VerifierError::Receipt);
    let state = d[RCPT_STATE];
    require!(state <= 1, VerifierError::Receipt);
    let bump = d[RCPT_BUMP];
    let mut ts = [0u8; 32];
    ts.copy_from_slice(&d[RCPT_TRANSCRIPT_STATE..RCPT_TRANSCRIPT_STATE + 32]);
    drop(d);
    require!(receipt_matches(kind, acc.key, buffer, f, bump), VerifierError::Receipt);
    Ok((state, ts))
}

/// D12: every receipt of `buffer` in family `kind`, rem[f] for f = 0..NUM_RECEIPTS
/// (the fragments, then the parts), read as finalize read them before D12: each
/// one at its own index and address, of this kind and buffer, verified; and all
/// with ONE transcript state, the one finalize compared each of them with.
/// Returns (that state, the sum of the parts' values).
fn collect_receipts(rem: &[AccountInfo], kind: Kind, buffer: &Pubkey) -> Result<([u8; 32], Ext)> {
    require!(rem.len() >= NUM_RECEIPTS, VerifierError::Receipt);
    let (state, first) = read_receipt(&rem[0], kind, buffer, 0)?;
    require!(state == 1, VerifierError::ReceiptState);
    let mut sum = Ext::ZERO;
    for (f, acc) in rem.iter().enumerate().take(NUM_RECEIPTS).skip(1) {
        let (state, ts) = read_receipt(acc, kind, buffer, f as u8)?;
        require!(state == 1, VerifierError::ReceiptState);
        require!(ts == first, VerifierError::Receipts);
        if f >= NUM_FRAGMENTS {
            let d = acc.try_borrow_data()?;
            sum += Ext::from_slice(&d[PART_VALUE..PART_VALUE + EXT_BYTES]).map_err(|_| error!(VerifierError::Internal))?;
        }
    }
    Ok((first, sum))
}

fn aggregate_matches(kind: Kind, key: &Pubkey, buffer: &Pubkey, bump: u8) -> bool {
    match kind {
        Kind::PerFlow => is_pda(key, &[AGGREGATE_SEED, buffer.as_ref(), &[bump]]),
        Kind::Leased(n) => is_pda(key, &[LEASED_AGGREGATE_SEED, buffer.as_ref(), &n.to_le_bytes(), &[bump]]),
    }
}

fn find_aggregate(kind: Kind, buffer: &Pubkey) -> (Pubkey, u8) {
    match kind {
        Kind::PerFlow => Pubkey::find_program_address(&[AGGREGATE_SEED, buffer.as_ref()], &crate::ID),
        Kind::Leased(n) => Pubkey::find_program_address(&[LEASED_AGGREGATE_SEED, buffer.as_ref(), &n.to_le_bytes()], &crate::ID),
    }
}

/// D12: the aggregate receipt of `buffer` in family `kind`: owner, size,
/// discriminator, buffer field, and its address from the stored bump (the
/// nonce in the seeds for a leased buffer). Returns (transcript state, parts' sum).
fn read_aggregate(acc: &AccountInfo, kind: Kind, buffer: &Pubkey) -> Result<([u8; 32], Ext)> {
    require_keys_eq!(*acc.owner, crate::ID, VerifierError::Aggregate);
    let d = acc.try_borrow_data()?;
    require!(d.len() == AGGREGATE_ACCOUNT_BYTES, VerifierError::Aggregate);
    require!(d[AGG_DISCRIMINATOR..AGG_DISCRIMINATOR + 8] == kind.aggregate_discriminator(), VerifierError::Aggregate);
    require!(d[AGG_BUFFER..AGG_BUFFER + 32] == buffer.to_bytes(), VerifierError::Aggregate);
    let bump = d[AGG_BUMP];
    let mut ts = [0u8; 32];
    ts.copy_from_slice(&d[AGG_TRANSCRIPT_STATE..AGG_TRANSCRIPT_STATE + 32]);
    let sum = Ext::from_slice(&d[AGG_PARTS_SUM..AGG_PARTS_SUM + EXT_BYTES]).map_err(|_| error!(VerifierError::Internal))?;
    drop(d);
    require!(aggregate_matches(kind, acc.key, buffer, bump), VerifierError::Aggregate);
    Ok((ts, sum))
}

/// What a flow holds besides its buffer, for the close paths (expire_lease,
/// release_lease, close_per_flow): its NUM_RECEIPTS receipts before the
/// aggregation, its aggregate after it (the aggregation closes the receipts
/// in the same instruction, so a flow never holds both). rem[0] of an
/// aggregate's size selects the aggregate; either way every account is
/// checked before anything moves. Returns how many accounts of `rem` to close.
fn check_flow_accounts(rem: &[AccountInfo], kind: Kind, buffer: &Pubkey) -> Result<usize> {
    let first = rem.first().ok_or(VerifierError::Receipt)?;
    if first.data_len() == AGGREGATE_ACCOUNT_BYTES {
        read_aggregate(first, kind, buffer)?;
        return Ok(1);
    }
    require!(rem.len() >= NUM_RECEIPTS, VerifierError::Receipt);
    for (f, acc) in rem.iter().take(NUM_RECEIPTS).enumerate() {
        read_receipt(acc, kind, buffer, f as u8)?;
    }
    Ok(NUM_RECEIPTS)
}

/// Create the PDA `target` (seeds `signer_seeds`) owned by this program, with
/// `space` bytes, rent from `payer`. An address someone pre-funded is still
/// created (transfer the shortfall, allocate, assign), so nobody can block it.
fn create_pda<'info>(
    payer: &AccountInfo<'info>,
    target: &AccountInfo<'info>,
    sys: &AccountInfo<'info>,
    space: usize,
    signer_seeds: &[&[u8]],
) -> Result<()> {
    let rent = Rent::get()?.minimum_balance(space);
    let seeds = &[signer_seeds];
    if target.lamports() == 0 {
        system_program::create_account(
            CpiContext::new_with_signer(
                sys.clone(),
                system_program::CreateAccount { from: payer.clone(), to: target.clone() },
                seeds,
            ),
            rent,
            space as u64,
            &crate::ID,
        )?;
        return Ok(());
    }
    require_keys_eq!(*target.owner, system_program::ID, VerifierError::BadAccount);
    require!(target.data_len() == 0, VerifierError::BadAccount);
    let short = rent.saturating_sub(target.lamports());
    if short > 0 {
        system_program::transfer(
            CpiContext::new(sys.clone(), system_program::Transfer { from: payer.clone(), to: target.clone() }),
            short,
        )?;
    }
    system_program::allocate(
        CpiContext::new_with_signer(sys.clone(), system_program::Allocate { account_to_allocate: target.clone() }, seeds),
        space as u64,
    )?;
    system_program::assign(
        CpiContext::new_with_signer(sys.clone(), system_program::Assign { account_to_assign: target.clone() }, seeds),
        &crate::ID,
    )?;
    Ok(())
}

/// Create receipts f = 0..NUM_FRAGMENTS of `kind` for `buffer` (state 0).
fn create_receipts<'info>(
    payer: &AccountInfo<'info>,
    sys: &AccountInfo<'info>,
    buffer: &Pubkey,
    kind: Kind,
    accs: &[AccountInfo<'info>],
) -> Result<()> {
    require!(accs.len() >= NUM_RECEIPTS, VerifierError::Receipt);
    for (f, acc) in accs.iter().take(NUM_RECEIPTS).enumerate() {
        let len = receipt_len(f);
        let f = f as u8;
        let (addr, bump) = find_receipt(kind, buffer, f);
        require_keys_eq!(addr, *acc.key, VerifierError::Receipt);
        match kind {
            Kind::PerFlow => create_pda(payer, acc, sys, len, &[RECEIPT_SEED, buffer.as_ref(), &[f], &[bump]])?,
            Kind::Leased(n) => create_pda(
                payer,
                acc,
                sys,
                len,
                &[LEASED_RECEIPT_SEED, buffer.as_ref(), &n.to_le_bytes(), &[f], &[bump]],
            )?,
        }
        let mut d = acc.try_borrow_mut_data()?;
        d[RCPT_DISCRIMINATOR..RCPT_DISCRIMINATOR + 8].copy_from_slice(&kind.discriminator());
        d[RCPT_BUFFER..RCPT_BUFFER + 32].copy_from_slice(buffer.as_ref());
        d[RCPT_FRAGMENT] = f;
        d[RCPT_STATE] = 0;
        d[RCPT_BUMP] = bump;
    }
    Ok(())
}

/// Close `acc` (owned by this program): all its lamports to `to`, no data,
/// owner back to the system program. Returns the lamports moved.
fn close<'info>(acc: &AccountInfo<'info>, to: &AccountInfo<'info>) -> Result<u64> {
    require_keys_eq!(*acc.owner, crate::ID, VerifierError::BadAccount);
    require!(acc.key != to.key, VerifierError::RentTo);
    let l = acc.lamports();
    **to.try_borrow_mut_lamports()? = to.lamports().checked_add(l).ok_or(VerifierError::Internal)?;
    **acc.try_borrow_mut_lamports()? = 0;
    acc.resize(0)?;
    acc.assign(&system_program::ID);
    Ok(l)
}

fn move_lamports(from: &AccountInfo, to: &AccountInfo, amount: u64) -> Result<()> {
    let f = from.lamports().checked_sub(amount).ok_or(VerifierError::Internal)?;
    let t = to.lamports().checked_add(amount).ok_or(VerifierError::Internal)?;
    **from.try_borrow_mut_lamports()? = f;
    **to.try_borrow_mut_lamports()? = t;
    Ok(())
}

fn consumer_pda() -> Pubkey {
    Pubkey::find_program_address(&[CONSUMER_SEED], &CONSUMER_PROGRAM).0
}

fn check_consumer(consumer: &AccountInfo) -> Result<()> {
    require!(consumer.is_signer, VerifierError::Consumer);
    require_keys_eq!(*consumer.key, consumer_pda(), VerifierError::Consumer);
    Ok(())
}

/// The buffer kind decides the rules (rule 4): per-flow receipts, or the
/// leased receipts of the live lease, which must be live at `now`.
fn receipt_kind(header: &BufferHeader, lease: Option<&Lease>, now: u64) -> Result<Kind> {
    if !header.is_protocol_owned() {
        return Ok(Kind::PerFlow);
    }
    let l = lease.ok_or(VerifierError::NotLeased)?;
    require!(l.leased, VerifierError::NotLeased);
    require!(now <= l.expiry_slot, VerifierError::Expired);
    Ok(Kind::Leased(l.nonce))
}

#[program]
pub mod p01_stark_verifier_v2 {
    use super::*;

    /// Per-flow buffer (SPEC §10 row A): in the transaction that created the
    /// buffer account (SystemProgram::CreateAccount, BUFFER_BYTES, owner this
    /// program); creates its NUM_RECEIPTS receipts. rem: receipts f = 0..NUM_RECEIPTS.
    pub fn init_buffer<'info>(ctx: Context<'_, '_, 'info, 'info, InitBuffer<'info>>) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        init_header(&buffer, BufferHeader::per_flow(key_bytes(ctx.accounts.authority.key)))?;
        create_receipts(
            &ctx.accounts.authority.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            buffer.key,
            Kind::PerFlow,
            ctx.remaining_accounts,
        )
    }

    /// A protocol-owned buffer of the leased pool (D-V10) and its lease record.
    pub fn init_pool_buffer<'info>(ctx: Context<'_, '_, 'info, 'info, InitPoolBuffer<'info>>) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        init_header(&buffer, BufferHeader::protocol_owned(key_bytes(ctx.accounts.authority.key)))?;
        let rec = ctx.accounts.lease_record.to_account_info();
        let (addr, bump) = Pubkey::find_program_address(&[LEASE_SEED, buffer.key.as_ref()], &crate::ID);
        require_keys_eq!(addr, *rec.key, VerifierError::BadAccount);
        create_pda(
            &ctx.accounts.authority.to_account_info(),
            &rec,
            &ctx.accounts.system_program.to_account_info(),
            LEASE_ACCOUNT_BYTES,
            &[LEASE_SEED, buffer.key.as_ref(), &[bump]],
        )?;
        write_lease(&rec, &Lease::new(key_bytes(buffer.key)), bump)
    }

    /// WP10c: an operator buffer (protocol-owned, leased by its authority alone,
    /// reused flow after flow) and its lease record; the signer is the operator.
    pub fn init_operator_buffer<'info>(ctx: Context<'_, '_, 'info, 'info, InitPoolBuffer<'info>>) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        init_header(&buffer, BufferHeader::operator(key_bytes(ctx.accounts.authority.key)))?;
        let rec = ctx.accounts.lease_record.to_account_info();
        let (addr, bump) = Pubkey::find_program_address(&[LEASE_SEED, buffer.key.as_ref()], &crate::ID);
        require_keys_eq!(addr, *rec.key, VerifierError::BadAccount);
        create_pda(
            &ctx.accounts.authority.to_account_info(),
            &rec,
            &ctx.accounts.system_program.to_account_info(),
            LEASE_ACCOUNT_BYTES,
            &[LEASE_SEED, buffer.key.as_ref(), &[bump]],
        )?;
        write_lease(&rec, &Lease::new(key_bytes(buffer.key)), bump)
    }

    /// lease(buffer) (rule 1 and 3): fresh nonce, bond held by the lease
    /// record, bitmap emptied, the NUM_RECEIPTS receipts of the new nonce
    /// created (rent from the lessee). rem: those receipts.
    pub fn lease<'info>(ctx: Context<'_, '_, 'info, 'info, LeaseBuffer<'info>>, bond: u64, slots: u64) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        let rec = ctx.accounts.lease_record.to_account_info();
        let mut header = read_buffer(&buffer)?;
        let (mut lease, bump) = read_lease(&rec, buffer.key)?;
        let now = Clock::get()?.slot;
        let nonce = lease
            .lease(&mut header, &key_bytes(ctx.accounts.lessee.key), now, bond, slots)
            .map_err(lerr)?;
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                system_program::Transfer { from: ctx.accounts.lessee.to_account_info(), to: rec.clone() },
            ),
            bond,
        )?;
        write_lease(&rec, &lease, bump)?;
        write_bitmap(&buffer, header.chunk_bitmap)?;
        create_receipts(
            &ctx.accounts.lessee.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            buffer.key,
            Kind::Leased(nonce),
            ctx.remaining_accounts,
        )
    }

    /// WriteChunk (SPEC §10 row B): order-free, idempotent. Per-flow: signed by
    /// the authority; protocol-owned: by the live lessee (rem[0] = lease record).
    pub fn write_chunk<'info>(
        ctx: Context<'_, '_, 'info, 'info, WriteChunk<'info>>,
        chunk: u8,
        data: Vec<u8>,
    ) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        let mut header = read_buffer(&buffer)?;
        let c = chunk as usize;
        require!(c < NUM_CHUNKS && data.len() == chunk_len::<S>(c), VerifierError::ChunkIndex);
        // WP10c: an operator buffer's writer is its authority (no lease record: a chunk transaction has no room)
        let lease = if header.is_protocol_owned() && !header.is_operator() {
            let rec = ctx.remaining_accounts.first().ok_or(VerifierError::NotLeased)?;
            Some(read_lease(rec, buffer.key)?.0)
        } else {
            None
        };
        let now = Clock::get()?.slot;
        model::write_chunk::<S>(
            &mut header,
            lease.as_ref(),
            &key_bytes(buffer.key),
            &key_bytes(ctx.accounts.signer.key),
            now,
            c,
        )
        .map_err(lerr)?;
        let (start, end) = chunk_range::<S>(c);
        let mut d = buffer.try_borrow_mut_data()?;
        d[BUF_PROOF + start..BUF_PROOF + end].copy_from_slice(&data);
        d[BUF_CHUNK_BITMAP..BUF_CHUNK_BITMAP + 8].copy_from_slice(&header.chunk_bitmap.to_le_bytes());
        Ok(())
    }

    /// VerifyFragment (SPEC §8): permissionless, buffer read-only, writes only
    /// receipt `fragment`. rem[0] = lease record for a protocol-owned buffer.
    pub fn verify_fragment<'info>(
        ctx: Context<'_, '_, 'info, 'info, VerifyFragment<'info>>,
        digest: [u8; 32],
        fragment: u8,
    ) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        let header = read_buffer(&buffer)?;
        let lease = if header.is_protocol_owned() {
            let rec = ctx.remaining_accounts.first().ok_or(VerifierError::NotLeased)?;
            Some(read_lease(rec, buffer.key)?.0)
        } else {
            None
        };
        let now = Clock::get()?.slot;
        let kind = receipt_kind(&header, lease.as_ref(), now)?;
        let receipt = ctx.accounts.receipt.to_account_info();
        require!((fragment as usize) < NUM_FRAGMENTS, VerifierError::Fragment);
        read_receipt(&receipt, kind, buffer.key, fragment)?;
        let r = {
            let d = buffer.try_borrow_data()?;
            let mut s = scratch();
            verify_fragment_in::<S, SolSha>(
                &digest,
                &d[BUF_PROOF..BUF_PROOF + S::PROOF_BYTES],
                fragment as usize,
                &mut s,
                true,
            )
            .map_err(verr)?
        };
        require!(r.fragment == fragment, VerifierError::Internal);
        let mut d = receipt.try_borrow_mut_data()?;
        d[RCPT_STATE] = 1;
        d[RCPT_TRANSCRIPT_STATE..RCPT_TRANSCRIPT_STATE + 32].copy_from_slice(&r.transcript_state);
        Ok(())
    }

    /// Phase 2, part `part` (< NUM_PARTS), next to the fragments: signed by
    /// the buffer authority or the live lessee, buffer read-only, writes only part receipt
    /// NUM_FRAGMENTS + part. The statement digest is recomputed here from the
    /// 40 public inputs, `submitter`, the consumer program and the header salt;
    /// the receipt keeps the replay's final state and the part's value.
    /// rem[0] = lease record for a protocol-owned buffer.
    pub fn verify_phase2_part<'info>(
        ctx: Context<'_, '_, 'info, 'info, VerifyFragment<'info>>,
        public_inputs: [u64; PI_LIMBS],
        submitter: [u8; 32],
        part: u8,
    ) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        let header = read_buffer(&buffer)?;
        let lease = if header.is_protocol_owned() {
            let rec = ctx.remaining_accounts.first().ok_or(VerifierError::NotLeased)?;
            Some(read_lease(rec, buffer.key)?.0)
        } else {
            None
        };
        let now = Clock::get()?.slot;
        let kind = receipt_kind(&header, lease.as_ref(), now)?;
        require!((part as usize) < NUM_PARTS, VerifierError::Fragment);
        let f = (NUM_FRAGMENTS + part as usize) as u8;
        let receipt = ctx.accounts.receipt.to_account_info();
        read_receipt(&receipt, kind, buffer.key, f)?;
        // A part checks no opening, so it is signed by the buffer authority
        // (per-flow) or the live lessee (leased): no third party can overwrite
        // an honest part receipt with another statement's value.
        let signer = key_bytes(ctx.accounts.payer.key);
        match &lease {
            None => require!(signer == header.authority, VerifierError::NotAuthority),
            Some(l) => require!(signer == l.lessee, VerifierError::NotLessee),
        }
        let st = PublicStatement::<S>::new(CIRCUIT_VJS, public_inputs);
        let (ts, value) = {
            let d = buffer.try_borrow_data()?;
            let mut s = scratch();
            part_at(&d[BUF_PROOF..BUF_PROOF + S::PROOF_BYTES], &st, &submitter, part as usize, &mut s)?
        };
        let mut d = receipt.try_borrow_mut_data()?;
        d[RCPT_STATE] = 1;
        d[RCPT_TRANSCRIPT_STATE..RCPT_TRANSCRIPT_STATE + 32].copy_from_slice(&ts);
        d[PART_VALUE..PART_VALUE + EXT_BYTES].copy_from_slice(&value.to_bytes());
        Ok(())
    }

    /// D12 (founder 2026-11-04): the aggregation, after the fragments and the
    /// parts. Signed by the buffer authority (per-flow) or the live lessee
    /// (leased), like a part. It reads every receipt as finalize read them
    /// (`collect_receipts`: each at its own index and address, of this kind
    /// and buffer, verified, all with one transcript state), creates the
    /// aggregate receipt at its PDA with that state and the parts' sum (rent
    /// from the signer), and closes the receipts to the signer (who paid their
    /// rent: the authority in tx A, the lessee at lease). An aggregate cannot
    /// be created twice: its address must be empty, and the receipts are gone.
    /// rem: receipts f = 0..NUM_RECEIPTS, then the lease record for a protocol-owned buffer.
    pub fn aggregate_receipts<'info>(ctx: Context<'_, '_, 'info, 'info, AggregateReceipts<'info>>) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        let header = read_buffer(&buffer)?;
        let rem = ctx.remaining_accounts;
        let lease = if header.is_protocol_owned() {
            let rec = rem.get(NUM_RECEIPTS).ok_or(VerifierError::NotLeased)?;
            Some(read_lease(rec, buffer.key)?.0)
        } else {
            None
        };
        let now = Clock::get()?.slot;
        let kind = receipt_kind(&header, lease.as_ref(), now)?;
        let signer = key_bytes(ctx.accounts.payer.key);
        match &lease {
            None => require!(signer == header.authority, VerifierError::NotAuthority),
            Some(l) => require!(signer == l.lessee, VerifierError::NotLessee),
        }
        let (ts, sum) = collect_receipts(rem, kind, buffer.key)?;
        let agg = ctx.accounts.aggregate.to_account_info();
        let (addr, bump) = find_aggregate(kind, buffer.key);
        require_keys_eq!(addr, *agg.key, VerifierError::Aggregate);
        // Effects: the aggregate is created and written, then the receipts close
        // to the signer, in this order: a lamport move before the CreateAccount
        // CPI would leave the receipts out of the CPI's account sync, and the
        // runtime refuses the instruction as unbalanced. Same instruction, so
        // the effect is atomic either way; the signer advances the aggregate's
        // rent for the length of the instruction.
        let payer = ctx.accounts.payer.to_account_info();
        let sys = ctx.accounts.system_program.to_account_info();
        match kind {
            Kind::PerFlow => create_pda(&payer, &agg, &sys, AGGREGATE_ACCOUNT_BYTES, &[AGGREGATE_SEED, buffer.key.as_ref(), &[bump]])?,
            Kind::Leased(n) => create_pda(
                &payer,
                &agg,
                &sys,
                AGGREGATE_ACCOUNT_BYTES,
                &[LEASED_AGGREGATE_SEED, buffer.key.as_ref(), &n.to_le_bytes(), &[bump]],
            )?,
        }
        {
            let mut d = agg.try_borrow_mut_data()?;
            d[AGG_DISCRIMINATOR..AGG_DISCRIMINATOR + 8].copy_from_slice(&kind.aggregate_discriminator());
            d[AGG_BUFFER..AGG_BUFFER + 32].copy_from_slice(buffer.key.as_ref());
            d[AGG_BUMP] = bump;
            d[AGG_TRANSCRIPT_STATE..AGG_TRANSCRIPT_STATE + 32].copy_from_slice(&ts);
            d[AGG_PARTS_SUM..AGG_PARTS_SUM + EXT_BYTES].copy_from_slice(&sum.to_bytes());
        }
        for acc in rem.iter().take(NUM_RECEIPTS) {
            close(acc, &payer)?;
        }
        Ok(())
    }

    /// Finalize (SPEC §9) by CPI from the pool transaction only (the consumer
    /// PDA of zk_shielded signs). rem: the aggregate receipt (D12), then the
    /// lease record for a protocol-owned buffer. Return data: u16 LE circuit id ‖ digest.
    pub fn finalize<'info>(
        ctx: Context<'_, '_, 'info, 'info, Finalize<'info>>,
        circuit_id: u16,
        public_inputs: [u64; PI_LIMBS],
    ) -> Result<()> {
        check_consumer(&ctx.accounts.consumer)?;
        require!(circuit_id == CIRCUIT_VJS, VerifierError::Circuit);
        let buffer = ctx.accounts.buffer.to_account_info();
        let rent_to = ctx.accounts.rent_to.to_account_info();
        let submitter = key_bytes(ctx.accounts.submitter.key);
        let header = read_buffer(&buffer)?;
        let rem = ctx.remaining_accounts;
        let agg = rem.first().ok_or(VerifierError::Aggregate)?;
        let now = Clock::get()?.slot;
        let lease = if header.is_protocol_owned() {
            let rec = rem.get(1).ok_or(VerifierError::NotLeased)?;
            Some(read_lease(rec, buffer.key)?)
        } else {
            None
        };
        let kind = receipt_kind(&header, lease.as_ref().map(|l| &l.0), now)?;
        match &lease {
            None => require!(rent_to.key.to_bytes() == header.authority, VerifierError::RentTo),
            Some((l, _)) => {
                require!(submitter == l.lessee, VerifierError::NotLessee);
                require!(header.chunk_bitmap == S::CHUNKS_FULL, VerifierError::Chunks);
                require!(rent_to.key.to_bytes() == l.lessee, VerifierError::RentTo);
            }
        }
        let (ts, sum) = read_aggregate(agg, kind, buffer.key)?;
        let st = PublicStatement::<S>::new(circuit_id, public_inputs);
        let digest = {
            let d = buffer.try_borrow_data()?;
            let mut s = scratch();
            check_phase2(&d[BUF_PROOF..BUF_PROOF + S::PROOF_BYTES], &st, &submitter, &ts, sum, &mut s)?
        };
        // Effects.
        match lease {
            None => {
                close(agg, &rent_to)?;
                close(&buffer, &rent_to)?;
            }
            Some((mut l, bump)) => {
                let rec = &rem[1];
                let s = l.release().map_err(lerr)?;
                write_lease(rec, &l, bump)?;
                move_lamports(rec, &rent_to, s.bond)?;
                close(agg, &rent_to)?;
            }
        }
        let mut out = [0u8; 34];
        out[..2].copy_from_slice(&CIRCUIT_VJS.to_le_bytes());
        out[2..].copy_from_slice(&digest);
        set_return_data(&out);
        Ok(())
    }

    /// expire_lease (rule 3) by CPI from the pool only (the pool instruction is
    /// the permissionless one): refused up to and at the expiry slot; bond and
    /// the stale receipts' rent to `fee_pot`. rem: the NUM_RECEIPTS receipts
    /// of the expired nonce, or its aggregate receipt once aggregated (D12).
    /// Return data: u64 LE lamports moved to fee_pot.
    pub fn expire_lease<'info>(ctx: Context<'_, '_, 'info, 'info, ExpireLease<'info>>) -> Result<()> {
        check_consumer(&ctx.accounts.consumer)?;
        let buffer = ctx.accounts.buffer.to_account_info();
        let rec = ctx.accounts.lease_record.to_account_info();
        let pot = ctx.accounts.fee_pot.to_account_info();
        let header = read_buffer(&buffer)?;
        require!(header.is_protocol_owned(), VerifierError::WrongBuffer);
        let (mut l, bump) = read_lease(&rec, buffer.key)?;
        let now = Clock::get()?.slot;
        let s = l.expire_checked(&header, now).map_err(lerr)?;
        let kind = Kind::Leased(s.receipts_of_nonce);
        let rem = ctx.remaining_accounts;
        let n = check_flow_accounts(rem, kind, buffer.key)?;
        write_lease(&rec, &l, bump)?;
        move_lamports(&rec, &pot, s.bond)?;
        let mut total = s.bond;
        for acc in rem.iter().take(n) {
            total = total.checked_add(close(acc, &pot)?).ok_or(VerifierError::Internal)?;
        }
        set_return_data(&total.to_le_bytes());
        Ok(())
    }

    /// WP10c clean abort of an operator buffer's lease, by the operator, live
    /// or past its expiry: the bond and the lease's receipts' rent go back to
    /// the operator; the buffer is free for the next flow. rem: the
    /// NUM_RECEIPTS receipts of the lease's nonce, or its aggregate receipt (D12).
    pub fn release_lease<'info>(ctx: Context<'_, '_, 'info, 'info, ReleaseLease<'info>>) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        let rec = ctx.accounts.lease_record.to_account_info();
        let op = ctx.accounts.lessee.to_account_info();
        let header = read_buffer(&buffer)?;
        let (mut l, bump) = read_lease(&rec, buffer.key)?;
        let s = l.release_operator(&header, &key_bytes(op.key)).map_err(lerr)?;
        let kind = Kind::Leased(s.receipts_of_nonce);
        let rem = ctx.remaining_accounts;
        let n = check_flow_accounts(rem, kind, buffer.key)?;
        write_lease(&rec, &l, bump)?;
        move_lamports(&rec, &op, s.bond)?;
        for acc in rem.iter().take(n) {
            close(acc, &op)?;
        }
        Ok(())
    }

    /// WP10c: the operator closes its FREE operator buffer and its lease record;
    /// all their rent goes back to it (capacity given back to the budget).
    pub fn close_operator_buffer<'info>(ctx: Context<'_, '_, 'info, 'info, ReleaseLease<'info>>) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        let rec = ctx.accounts.lease_record.to_account_info();
        let op = ctx.accounts.lessee.to_account_info();
        let header = read_buffer(&buffer)?;
        require!(header.is_operator(), VerifierError::WrongBuffer);
        require!(key_bytes(op.key) == header.authority, VerifierError::NotAuthority);
        let (l, _) = read_lease(&rec, buffer.key)?;
        require!(!l.leased, VerifierError::NotFree);
        close(&rec, &op)?;
        close(&buffer, &op)?;
        Ok(())
    }

    /// An abandoned per-flow flow: the buffer and its receipts (or its
    /// aggregate receipt, D12) close, all rent back to the authority. rem: the
    /// NUM_RECEIPTS per-flow receipts, or the aggregate.
    pub fn close_per_flow<'info>(ctx: Context<'_, '_, 'info, 'info, ClosePerFlow<'info>>) -> Result<()> {
        let buffer = ctx.accounts.buffer.to_account_info();
        let auth = ctx.accounts.authority.to_account_info();
        let header = read_buffer(&buffer)?;
        require!(!header.is_protocol_owned(), VerifierError::WrongBuffer);
        require!(auth.key.to_bytes() == header.authority, VerifierError::NotAuthority);
        let rem = ctx.remaining_accounts;
        let n = check_flow_accounts(rem, Kind::PerFlow, buffer.key)?;
        for acc in rem.iter().take(n) {
            close(acc, &auth)?;
        }
        close(&buffer, &auth)?;
        Ok(())
    }

    /// Read-only check of a 1 SOL stock assignment against a complete set of per-flow fragment
    /// receipts. It returns a proof digest. Settlement must separately authenticate the inventory
    /// snapshot and apply the collateral, nullifier and successor together.
    #[cfg(feature = "stock-assignment")]
    pub fn verify_stock_assignment<'info>(
        ctx: Context<'_, '_, 'info, 'info, InspectStock<'info>>,
        public_inputs: [u64; PI_LIMBS],
    ) -> Result<()> {
        use p01_compact_v2::verify::{finalize_in, FragmentReceipt};
        use p01_vjs::stock_transfer::{StockTransferAir, CIRCUIT};

        let buffer = ctx.accounts.buffer.to_account_info();
        let header = read_buffer(&buffer)?;
        require!(!header.is_protocol_owned(), VerifierError::WrongBuffer);
        require!(ctx.remaining_accounts.len() == NUM_FRAGMENTS, VerifierError::Receipt);
        let mut receipts = [FragmentReceipt::EMPTY; NUM_FRAGMENTS];
        for (f, (acc, out)) in ctx.remaining_accounts.iter().zip(receipts.iter_mut()).enumerate() {
            let (state, transcript_state) = read_receipt(acc, Kind::PerFlow, buffer.key, f as u8)?;
            require!(state == 1, VerifierError::ReceiptState);
            *out = FragmentReceipt { fragment: f as u8, transcript_state };
        }
        let data = buffer.try_borrow_data()?;
        let proof = &data[BUF_PROOF..BUF_PROOF + S::PROOF_BYTES];
        let statement = PublicStatement::<S>::new(CIRCUIT, public_inputs);
        let (_, digest) = finalize_in::<StockTransferAir, SolSha>(
            proof, &statement, &CONSUMER_PROGRAM.to_bytes(), &ctx.accounts.submitter.key().to_bytes(),
            &receipts, &mut scratch(),
        ).map_err(verr)?;
        let mut result = [0; 34];
        result[..2].copy_from_slice(&CIRCUIT.to_le_bytes());
        result[2..].copy_from_slice(&digest);
        set_return_data(&result);
        Ok(())
    }

    /// CU measurement only (feature `cu-probe`, never in the deployed build):
    /// replay + DEEP precompute + `n` queries from `first_q`, batch inversion
    /// on or off. Writes nothing.
    #[cfg(feature = "cu-probe")]
    pub fn probe_queries<'info>(
        ctx: Context<'_, '_, 'info, 'info, Probe<'info>>,
        digest: [u8; 32],
        first_q: u8,
        n: u8,
        batch: bool,
    ) -> Result<()> {
        use p01_compact_v2::deep::DeepPrecomp;
        use p01_compact_v2::proof::ProofView;
        use p01_compact_v2::verify::{replay_transcript_into, verify_queries};
        let buffer = ctx.accounts.buffer.to_account_info();
        let d = buffer.try_borrow_data()?;
        let proof = &d[BUF_PROOF..BUF_PROOF + S::PROOF_BYTES];
        let mut s = scratch();
        let p = ProofView::<S>::new(proof).map_err(verr)?;
        replay_transcript_into::<S, SolSha>(&digest, &p, &mut s.ch).map_err(verr)?;
        p.ood_frame_into(&mut s.frame).map_err(verr)?;
        let pre = DeepPrecomp::new(s.ch.z, S::OMEGA_TRACE, &s.frame, &s.ch.deep).map_err(verr)?;
        p.final_poly_into(&mut s.final_poly).map_err(verr)?;
        let (a, b) = (first_q as usize, first_q as usize + n as usize);
        verify_queries::<S, SolSha>(&p, &s.ch, &pre, &s.final_poly, a, b, batch).map_err(verr)?;
        Ok(())
    }

    /// CU measurement only (feature `cu-probe`): phase 2 step by step, with
    /// `sol_log_compute_units` between the steps (digest, replay, OOD frame,
    /// AIR identity at z). No receipts, no consumer check.
    #[cfg(feature = "cu-probe")]
    pub fn probe_phase2<'info>(
        ctx: Context<'_, '_, 'info, 'info, Probe<'info>>,
        submitter: [u8; 32],
        public_inputs: [u64; PI_LIMBS],
    ) -> Result<()> {
        fn sol_log_compute_units() {
            #[cfg(target_os = "solana")]
            unsafe {
                extern "C" {
                    fn sol_log_compute_units_();
                }
                sol_log_compute_units_();
            }
        }
        use p01_compact_v2::proof::ProofView;
        use p01_compact_v2::verify::{replay_transcript_into, verify_phase2};
        let buffer = ctx.accounts.buffer.to_account_info();
        let d = buffer.try_borrow_data()?;
        let proof = &d[BUF_PROOF..BUF_PROOF + S::PROOF_BYTES];
        let st = PublicStatement::<S>::new(CIRCUIT_VJS, public_inputs);
        let mut s = scratch();
        sol_log_compute_units();
        let p = ProofView::<S>::new(proof).map_err(verr)?;
        let digest = p01_compact_v2::statement::digest::<S, SolSha>(&st, &CONSUMER_PROGRAM.to_bytes(), &submitter, p.salt())
            .map_err(verr)?;
        sol_log_compute_units();
        replay_transcript_into::<S, SolSha>(&digest, &p, &mut s.ch).map_err(verr)?;
        sol_log_compute_units();
        p.ood_frame_into(&mut s.frame).map_err(verr)?;
        let felts = st.to_felts().map_err(verr)?;
        sol_log_compute_units();
        verify_phase2::<Air>(&s.ch, &s.frame, &felts).map_err(verr)?;
        sol_log_compute_units();
        probe_phase2_pieces(&s, felts.as_ref(), sol_log_compute_units)
    }
}

/// CU measurement only (feature `cu-probe`): the pieces of the phase-2 split
/// after `probe_phase2`'s steps, one `log` after each: the transition context
/// (periodic columns, resets, 1/Z_T, three steps), the transition
/// constraints, the 48 event denominators, then each event row on its own
/// (lane ext4, to set the parts).
#[cfg(feature = "cu-probe")]
#[inline(never)]
fn probe_phase2_pieces(s: &Scratch<S>, felts: &[p01_compact_v2::Felt], log: fn()) -> Result<()> {
    use p01_vjs::air;
    use p01_vjs::layout::{NUM_EVENT_ROWS, W_C};
    let cur = <&[Ext; W_C]>::try_from(&s.frame.cur.as_ref()[..W_C]).map_err(|_| error!(VerifierError::Internal))?;
    let nxt = <&[Ext; W_C]>::try_from(&s.frame.next.as_ref()[..W_C]).map_err(|_| error!(VerifierError::Internal))?;
    let (z, g, alphas) = (s.ch.z, S::OMEGA_TRACE, s.ch.alphas.as_ref());
    let mut ctx = p01_vjs::constraints::Ctx::<Ext>::zero();
    air::periodic_into(z, g, &mut ctx.per).map_err(verr)?;
    log();
    air::reset_into(z, g, &mut ctx.reset);
    log();
    ctx.zt_inv = air::zt_inv_at(z, g).map_err(verr)?;
    log();
    let t = p01_vjs::constraints::composition_transitions(&ctx, cur, nxt, alphas);
    log();
    air::ev_inv_into(z, g, &mut ctx.ev_inv).map_err(verr)?;
    log();
    let mut q = t;
    for e in 0..NUM_EVENT_ROWS {
        q += probe_event_rows(&ctx, cur, nxt, alphas, felts, e);
        log();
    }
    core::hint::black_box(q);
    Ok(())
}

/// One event row of `composition_events`, the public inputs lifted in this frame.
#[cfg(feature = "cu-probe")]
#[inline(never)]
fn probe_event_rows(
    ctx: &p01_vjs::constraints::Ctx<Ext>,
    cur: &[Ext; p01_vjs::layout::W_C],
    nxt: &[Ext; p01_vjs::layout::W_C],
    alphas: &[Ext],
    felts: &[p01_compact_v2::Felt],
    e: usize,
) -> Ext {
    let p: [Ext; p01_vjs::native::pi::COUNT] = core::array::from_fn(|k| Ext::from_base(felts[k]));
    p01_vjs::constraints::composition_events(ctx, cur, nxt, &p, alphas, e, e + 1)
}

/// The statement digest (consumer program as deployment, header salt), the
/// transcript replay and the OOD frame into `s`; the public inputs as felts
/// (canonical, padding zero).
fn replay_statement(
    proof: &[u8],
    st: &PublicStatement<S>,
    submitter: &[u8; 32],
    s: &mut Scratch<S>,
) -> Result<([u8; 32], <S as Shape>::PiFelts)> {
    let felts = st.to_felts().map_err(verr)?;
    require!(
        felts.as_ref()[<Air as p01_compact_v2::air::AirV2>::NUM_PUBLIC_INPUTS..].iter().all(|v| v.is_zero()),
        VerifierError::PublicInputs
    );
    let p = ProofView::<S>::new(proof).map_err(verr)?;
    let digest = p01_compact_v2::statement::digest::<S, SolSha>(st, &CONSUMER_PROGRAM.to_bytes(), submitter, p.salt())
        .map_err(verr)?;
    replay_transcript_into::<S, SolSha>(&digest, &p, &mut s.ch).map_err(verr)?;
    p.ood_frame_into(&mut s.frame).map_err(verr)?;
    Ok((digest, felts))
}

/// Phase-2 part `part`: (the replay's final state, the part of q(z)).
fn part_at(proof: &[u8], st: &PublicStatement<S>, submitter: &[u8; 32], part: usize, s: &mut Scratch<S>) -> Result<([u8; 32], Ext)> {
    use p01_vjs::layout::W_C;
    let (_, felts) = replay_statement(proof, st, submitter, s)?;
    let cur = <&[Ext; W_C]>::try_from(&s.frame.cur.as_ref()[..W_C]).map_err(|_| error!(VerifierError::Internal))?;
    let nxt = <&[Ext; W_C]>::try_from(&s.frame.next.as_ref()[..W_C]).map_err(|_| error!(VerifierError::Internal))?;
    let v = p01_vjs::air::quotient_part_at_z(part, s.ch.z, S::OMEGA_TRACE, cur, nxt, s.ch.alphas.as_ref(), felts.as_ref())
        .map_err(verr)?;
    Ok((s.ch.final_state, v))
}

/// The pool transaction's phase 2 (SPEC §9 with the split and D12): digest
/// recomputed, transcript replayed, the aggregate's transcript state (the one
/// state every fragment and part receipt carried, `collect_receipts`) is this
/// replay's final state, and the parts' sum it holds is sum_i z^(i m) q_i(z)
/// from the OOD chunks (the AIR identity at z).
fn check_phase2(proof: &[u8], st: &PublicStatement<S>, submitter: &[u8; 32], ts: &[u8; 32], sum: Ext, s: &mut Scratch<S>) -> Result<[u8; 32]> {
    let (digest, _) = replay_statement(proof, st, submitter, s)?;
    require!(*ts == s.ch.final_state, VerifierError::Receipts);
    require!(recombine_quotient::<S>(s.ch.z, &s.frame.quot) == sum, VerifierError::Phase2Mismatch);
    Ok(digest)
}

/// A fresh buffer account of this program: exact size, all zero; signed by
/// its keypair (created in this transaction by SystemProgram::CreateAccount).
fn init_header(buffer: &AccountInfo, header: BufferHeader) -> Result<()> {
    require_keys_eq!(*buffer.owner, crate::ID, VerifierError::BadAccount);
    require!(buffer.is_signer, VerifierError::NotFresh);
    let mut d = buffer.try_borrow_mut_data()?;
    require!(d.len() == BUFFER_BYTES, VerifierError::BadAccount);
    require!(d[..BUF_PROOF].iter().all(|&b| b == 0), VerifierError::NotFresh);
    d[..BUF_PROOF].copy_from_slice(&header.to_bytes());
    Ok(())
}

/// Offset of output record `r` (0 or 1) in the buffer account.
pub const fn record_offset(r: usize) -> usize {
    buf_record::<S>(r)
}

#[derive(Accounts)]
pub struct InitBuffer<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    /// CHECK: owner, size, zero header and signer checked in `init_header`.
    #[account(mut)]
    pub buffer: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitPoolBuffer<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    /// CHECK: owner, size, zero header and signer checked in `init_header`.
    #[account(mut)]
    pub buffer: UncheckedAccount<'info>,
    /// CHECK: the PDA [LEASE_SEED, buffer], created here.
    #[account(mut)]
    pub lease_record: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct LeaseBuffer<'info> {
    #[account(mut)]
    pub lessee: Signer<'info>,
    /// CHECK: `read_buffer`.
    #[account(mut)]
    pub buffer: UncheckedAccount<'info>,
    /// CHECK: `read_lease`.
    #[account(mut)]
    pub lease_record: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct WriteChunk<'info> {
    pub signer: Signer<'info>,
    /// CHECK: `read_buffer`.
    #[account(mut)]
    pub buffer: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct VerifyFragment<'info> {
    pub payer: Signer<'info>,
    /// CHECK: `read_buffer`; read-only.
    pub buffer: UncheckedAccount<'info>,
    /// CHECK: `read_receipt`.
    #[account(mut)]
    pub receipt: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct AggregateReceipts<'info> {
    /// The buffer authority (per-flow) or the live lessee (leased): pays the
    /// aggregate's rent and gets the receipts' rent back.
    #[account(mut)]
    pub payer: Signer<'info>,
    /// CHECK: `read_buffer`; read-only.
    pub buffer: UncheckedAccount<'info>,
    /// CHECK: the aggregate PDA (`find_aggregate`), created here.
    #[account(mut)]
    pub aggregate: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Finalize<'info> {
    /// CHECK: `read_buffer`.
    #[account(mut)]
    pub buffer: UncheckedAccount<'info>,
    /// CHECK: must be the buffer authority (per-flow) or the lessee (leased).
    #[account(mut)]
    pub rent_to: UncheckedAccount<'info>,
    pub submitter: Signer<'info>,
    /// CHECK: `check_consumer` (zk_shielded's PDA [b"p01v2-consumer"], signer).
    pub consumer: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ExpireLease<'info> {
    /// CHECK: `read_buffer`.
    pub buffer: UncheckedAccount<'info>,
    /// CHECK: `read_lease`.
    #[account(mut)]
    pub lease_record: UncheckedAccount<'info>,
    /// CHECK: any account the pool names.
    #[account(mut)]
    pub fee_pot: UncheckedAccount<'info>,
    /// CHECK: `check_consumer`.
    pub consumer: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ReleaseLease<'info> {
    #[account(mut)]
    pub lessee: Signer<'info>,
    /// CHECK: `read_buffer`.
    #[account(mut)]
    pub buffer: UncheckedAccount<'info>,
    /// CHECK: `read_lease`.
    #[account(mut)]
    pub lease_record: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ClosePerFlow<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    /// CHECK: `read_buffer`.
    #[account(mut)]
    pub buffer: UncheckedAccount<'info>,
}

#[cfg(feature = "stock-assignment")]
#[derive(Accounts)]
pub struct InspectStock<'info> {
    pub submitter: Signer<'info>,
    /// CHECK: read_buffer checks the program owner, fixed layout and size.
    pub buffer: UncheckedAccount<'info>,
}

#[cfg(feature = "cu-probe")]
#[derive(Accounts)]
pub struct Probe<'info> {
    /// CHECK: probe.
    pub buffer: UncheckedAccount<'info>,
}

#[cfg(test)]
mod pda_tests {
    use super::*;

    /// is_pda accepts exactly the address create_program_address returns for the same seeds and bump, for both
    /// receipt families and the lease record, and refuses another bump, another seed, another key and an over-long seed.
    #[test]
    fn is_pda_matches_create_program_address() {
        for i in 0..64u8 {
            let buffer = Pubkey::new_from_array([i.wrapping_mul(37).wrapping_add(1); 32]);
            let n = 1_000u64 + i as u64;
            let f = i % NUM_RECEIPTS as u8;
            let lists: [Vec<Vec<u8>>; 3] = [
                vec![LEASE_SEED.to_vec(), buffer.to_bytes().to_vec()],
                vec![RECEIPT_SEED.to_vec(), buffer.to_bytes().to_vec(), vec![f]],
                vec![LEASED_RECEIPT_SEED.to_vec(), buffer.to_bytes().to_vec(), n.to_le_bytes().to_vec(), vec![f]],
            ];
            for seeds in lists.iter() {
                let refs: Vec<&[u8]> = seeds.iter().map(|s| s.as_slice()).collect();
                let (key, bump) = Pubkey::find_program_address(&refs, &crate::ID);
                let mut with = refs.clone();
                let b = [bump];
                with.push(&b);
                assert_eq!(Pubkey::create_program_address(&with, &crate::ID).unwrap(), key);
                assert!(is_pda(&key, &with), "the PDA is accepted");
                // another bump: a different address (refused against this key)
                let ob = [bump.wrapping_sub(1)];
                let mut other = refs.clone();
                other.push(&ob);
                assert!(!is_pda(&key, &other), "another bump is refused");
                // another seed value
                let mut alt = seeds.clone();
                alt[1][0] ^= 1;
                let mut altr: Vec<&[u8]> = alt.iter().map(|s| s.as_slice()).collect();
                altr.push(&b);
                assert!(!is_pda(&key, &altr), "another buffer is refused");
                // another key
                assert!(!is_pda(&Pubkey::new_from_array([0xab; 32]), &with), "another key is refused");
            }
        }
        let long = [0u8; 33];
        assert!(!is_pda(&Pubkey::default(), &[&long]), "a seed over 32 bytes is refused");
    }
}
