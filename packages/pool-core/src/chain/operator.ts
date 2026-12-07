/**
 * WP10c (founder point 45): the operator buffer (a protocol-owned buffer only our relayer key leases, reused flow
 * after flow, with a clean abort that gives the bond and the receipts' rent back) and the on-chain nullifier
 * reservation (the first transaction of every flow reserves its two nullifiers for its submitter).
 */
import { PublicKey, SystemProgram, TransactionInstruction, type AccountMeta } from '@solana/web3.js';
import { concat, u64le, utf8 } from '../felt';
import { BUFFER_BYTES } from '../constants';
import { disc, heldOf, pdas, receiptsOf, VERIFIER_V2, ZK_SHIELDED } from './ix';
import { nfValue } from './nft';

const w = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const s = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: true, isWritable: true });

/** lease bond (v2/compact-v2 lease.rs LEASE_BOND_LAMPORTS), back to the operator on finish and on a clean abort */
export const LEASE_BOND = 10_000_000n;
/** longest operator lease (lease.rs OPERATOR_LEASE_MAX_SLOTS = the launch proof window W = 3E = 2,250 slots) */
export const OPERATOR_LEASE_MAX_SLOTS = 2_250n;
/** reservation bond (zk_shielded value_pool RES_BOND_LAMPORTS), forfeited to the fee pot only when it expires unused */
export const RES_BOND = 1_000_000n;
/** reservation account bytes (RES_SIZE) */
export const RES_BYTES = 72;
/** rent of one reservation account (mainnet and devnet rent: (128 + 72) x 6,960) */
export const RES_RENT = BigInt((128 + RES_BYTES) * 6_960);

/** PDA [p01v2-nfres, era u64le, nf value]: nf is the 32-byte statement encoding (4 limbs u64 LE) */
export function reservationPda(era: bigint, nf: Uint8Array): PublicKey {
  return PublicKey.findProgramAddressSync([utf8('p01v2-nfres'), u64le(era), nfValue(nf)], ZK_SHIELDED)[0];
}

/** CreateAccount of the buffer (top level) + init_operator_buffer (the signer is the operator, for good) */
export function initOperatorBuffer(operator: PublicKey, buffer: PublicKey, rentLamports: number): TransactionInstruction[] {
  const create = SystemProgram.createAccount({ fromPubkey: operator, newAccountPubkey: buffer, lamports: rentLamports, space: BUFFER_BYTES, programId: VERIFIER_V2 });
  const init = new TransactionInstruction({
    programId: VERIFIER_V2,
    keys: [s(operator), { pubkey: buffer, isSigner: true, isWritable: true }, w(pdas.lease(buffer)), r(SystemProgram.programId)],
    data: Buffer.from(disc('init_operator_buffer')),
  });
  return [create, init];
}

/** lease(bond, slots): `nonce` is the NEW nonce (the record's nonce + 1); its 20 receipts are created, rent from the lessee */
export function leaseBuffer(lessee: PublicKey, buffer: PublicKey, nonce: bigint, slots: bigint, bond = LEASE_BOND): TransactionInstruction {
  return new TransactionInstruction({
    programId: VERIFIER_V2,
    keys: [s(lessee), w(buffer), w(pdas.lease(buffer)), r(SystemProgram.programId), ...receiptsOf(buffer, nonce).map(w)],
    data: Buffer.from(concat(disc('lease'), u64le(bond), u64le(slots))),
  });
}

/**
 * release_lease: the operator's clean abort of the lease of `nonce` (bond and the rent of what the flow holds back:
 * its 20 receipts before the aggregation, its aggregate after it, D12; `aggregated` picks which)
 */
export function releaseLease(operator: PublicKey, buffer: PublicKey, nonce: bigint, aggregated = false): TransactionInstruction {
  return new TransactionInstruction({
    programId: VERIFIER_V2,
    keys: [s(operator), w(buffer), w(pdas.lease(buffer)), ...heldOf(buffer, nonce, aggregated).map(w)],
    data: Buffer.from(disc('release_lease')),
  });
}

/** close_operator_buffer: a FREE operator buffer and its lease record close, rent back to the operator */
export function closeOperatorBuffer(operator: PublicKey, buffer: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: VERIFIER_V2,
    keys: [s(operator), w(buffer), w(pdas.lease(buffer))],
    data: Buffer.from(disc('close_operator_buffer')),
  });
}

/** vp_reserve(era, nf1, nf2): prev = the payer of an expired reservation taken over (else the signer) */
export function vpReserve(signer: PublicKey, era: bigint, nf1: Uint8Array, nf2: Uint8Array, prev: [PublicKey?, PublicKey?] = []): TransactionInstruction {
  if (nf1.length !== 32 || nf2.length !== 32) throw new Error('nf: 32 bytes');
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [
      s(signer), r(pdas.config(era)), w(pdas.pot(era)), r(SystemProgram.programId),
      w(reservationPda(era, nf1)), w(reservationPda(era, nf2)), w(prev[0] ?? signer), w(prev[1] ?? signer),
    ],
    data: Buffer.from(concat(disc('vp_reserve'), u64le(era), nf1, nf2)),
  });
}

/** vp_expire_reservation (permissionless): bond to the fee pot, rent to its payer */
export function vpExpireReservation(signer: PublicKey, era: bigint, res: PublicKey, payer: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [s(signer), r(pdas.config(era)), w(pdas.pot(era)), w(res), w(payer)],
    data: Buffer.from(disc('vp_expire_reservation')),
  });
}

/**
 * P-2 (audit 2026-12-04, zk_shielded value_pool/reserve_bond.rs): the bond of a reservation doubles with each
 * reservation of its nullifier that ended unused (its strikes, one byte of the account), up to RES_STRIKE_CAP
 * doublings. The account keeps its strikes for RES_QUIET_WINDOWS proof windows after its expiry and cannot be closed
 * before; a takeover inside that time adds a strike, a takeover after it starts again from the base bond.
 */
export const RES_STRIKES_AT = 65;
export const RES_STRIKE_CAP = 10;
export const RES_QUIET_WINDOWS = 16n;
/** the largest bond the program can ask for one nullifier */
export const RES_BOND_MAX = RES_BOND << BigInt(RES_STRIKE_CAP);
/** reserve_bond.rs bond_for */
export function resBondFor(strikes: number): bigint {
  if (!Number.isInteger(strikes) || strikes < 0 || strikes > 255) throw new Error('strikes: one byte');
  return RES_BOND << BigInt(Math.min(strikes, RES_STRIKE_CAP));
}
/** reserve_bond.rs quiet_end: the last slot at which the account still keeps its strikes (w = the proof window) */
export function resQuietEnd(expiry: bigint, w: bigint): bigint {
  return expiry + RES_QUIET_WINDOWS * w;
}
/**
 * The bond the takeover of an expired reservation must post at slot `now`. Without the window `w` the answer is the
 * larger of the two cases (still inside the quiet time), so a caller that caps the bond never pays more than it read.
 */
export function takeoverBond(x: { expiry: bigint; strikes: number }, now: bigint, w?: bigint): bigint {
  if (now <= x.expiry) throw new Error('reservation still live');
  if (w !== undefined && now > resQuietEnd(x.expiry, w)) return RES_BOND;
  return resBondFor(Math.min(x.strikes + 1, 255));
}

export interface ReservationState { payer: PublicKey; expiry: bigint; bond: bigint; era: bigint; strikes: number }
/** decode a reservation account (null when it is not one) */
export function decodeReservation(data: Uint8Array): ReservationState | null {
  if (data.length !== RES_BYTES || new TextDecoder().decode(data.slice(0, 7)) !== 'P1V2RES' || data[7] !== 0) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { era: dv.getBigUint64(8, true), payer: new PublicKey(data.slice(16, 48)), expiry: dv.getBigUint64(48, true), bond: dv.getBigUint64(56, true), strikes: data[RES_STRIKES_AT] };
}

export interface LeaseState { leased: boolean; lessee: PublicKey; nonce: bigint; bond: bigint; expiry: bigint }
/** decode a lease record (v2/compact-v2 lease.rs layout, 104 bytes) */
export function decodeLease(data: Uint8Array): LeaseState | null {
  if (data.length !== 104 || new TextDecoder().decode(data.slice(0, 7)) !== 'P1V2LSE') return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { lessee: new PublicKey(data.slice(40, 72)), nonce: dv.getBigUint64(72, true), bond: dv.getBigUint64(80, true), expiry: dv.getBigUint64(88, true), leased: data[96] === 1 };
}
