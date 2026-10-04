/**
 * Instructions of the value pool (zk_shielded vp_*, COORD wp8-interface v2) and
 * of the verifier v2 (COORD wp6-interface v1). Anchor: discriminator =
 * sha256("global:<name>")[..8], borsh args.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import {
  ComputeBudgetProgram, PublicKey, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, TransactionInstruction, type AccountMeta,
} from '@solana/web3.js';
import { concat, u32le, u64le, utf8 } from '../felt.js';
import { BUFFER_BYTES, CHUNK_BYTES, CHUNKS, FRAGMENTS, LAST_CHUNK_BYTES, PAYLOAD_BYTES } from '../constants.js';

export const ZK_SHIELDED = new PublicKey('GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c');
export const VERIFIER_V2 = new PublicKey('DpqfTShwGBKQVe21EDHpg6rxkWsMYVVmbMUuK33nnAJN');
export const VERIFY_CU = 1_400_000;
export const DEPOSIT_CU = 310_000;
/** wp6-interface 22:50: 8 fragment receipts + 3 phase-2 part receipts per buffer */
export const RECEIPTS = 11;
export const PHASE2_PARTS = 3;

export function disc(name: string): Uint8Array {
  return sha256(utf8(`global:${name}`)).slice(0, 8);
}

const w = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const s = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: true, isWritable: true });

/* ---------------- PDAs ---------------- */

const pda = (seeds: Uint8Array[], program = ZK_SHIELDED) => PublicKey.findProgramAddressSync(seeds, program)[0];
export const pdas = {
  config: (era: bigint) => pda([utf8('p01v2-config'), u64le(era)]),
  vault: (era: bigint) => pda([utf8('p01v2-vault'), u64le(era)]),
  pot: (era: bigint) => pda([utf8('p01v2-pot'), u64le(era)]),
  acc: (era: bigint) => pda([utf8('p01v2-acc'), u64le(era)]),
  tree: (era: bigint, g: number) => pda([utf8('p01v2-tree'), u64le(era), u32le(g)]),
  stage: (submitter: PublicKey) => pda([utf8('p01v2-stage'), submitter.toBytes()]),
  consumer: () => pda([utf8('p01v2-consumer')]),
  receipt: (buffer: PublicKey, f: number) => pda([utf8('p01v2-rcpt'), buffer.toBytes(), Uint8Array.of(f)], VERIFIER_V2),
  leasedReceipt: (buffer: PublicKey, nonce: bigint, f: number) => pda([utf8('p01v2-lrcpt'), buffer.toBytes(), u64le(nonce), Uint8Array.of(f)], VERIFIER_V2),
  lease: (buffer: PublicKey) => pda([utf8('p01v2-lease'), buffer.toBytes()], VERIFIER_V2),
};

/** Addresses a pool transaction names; the keypair accounts come from the config and tree states. */
export interface PoolAccounts {
  era: bigint;
  queue: PublicKey;
  cptable: PublicKey;
  /** nullifier tree of tree g, by g */
  nfTree: (g: number) => PublicKey;
  currentTree: number;
}

/* ---------------- value pool ---------------- */

export function vpDeposit(signer: PublicKey, pa: PoolAccounts, door: bigint, x: bigint[]): TransactionInstruction[] {
  if (x.length !== 4) throw new Error('X: 4 limbs');
  const data = concat(disc('vp_deposit'), u64le(door), ...x.map(u64le));
  const keys = [
    s(signer), w(pdas.config(pa.era)), w(pdas.vault(pa.era)), w(pdas.pot(pa.era)), w(pa.queue),
    w(pdas.tree(pa.era, pa.currentTree)), w(pdas.tree(pa.era, pa.currentTree + 1)), r(SYSVAR_INSTRUCTIONS_PUBKEY), r(SystemProgram.programId),
  ];
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: DEPOSIT_CU }), new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(data) })];
}

export function vpStageWrite(signer: PublicKey, offset: number, bytes: Uint8Array): TransactionInstruction {
  const data = concat(disc('vp_stage_write'), u32le(offset), u32le(bytes.length), bytes);
  return new TransactionInstruction({ programId: ZK_SHIELDED, keys: [s(signer), w(pdas.stage(signer)), r(SystemProgram.programId)], data: Buffer.from(data) });
}

export interface VjsAccounts {
  submitter: PublicKey;
  pa: PoolAccounts;
  g: number;
  /** recipient of an exit; any account (the submitter) when v_out = 0 */
  recipient: PublicKey;
  buffer: PublicKey;
  rentTo: PublicKey;
  receipts: PublicKey[];
  leaseRecord?: PublicKey;
}

export function vpVjs(a: VjsAccounts, cuLimit = VERIFY_CU): TransactionInstruction[] {
  if (a.receipts.length !== RECEIPTS) throw new Error('11 receipts');
  const era = a.pa.era;
  const keys: AccountMeta[] = [
    s(a.submitter), w(pdas.config(era)), w(pdas.vault(era)), w(pdas.pot(era)), w(a.pa.queue), r(a.pa.cptable), w(pdas.acc(era)),
    w(pdas.tree(era, a.g)), w(a.pa.nfTree(a.g)), w(pdas.tree(era, a.pa.currentTree)), w(pdas.tree(era, a.pa.currentTree + 1)),
    w(pdas.stage(a.submitter)), w(a.recipient), r(SYSVAR_INSTRUCTIONS_PUBKEY), r(VERIFIER_V2), w(a.buffer), w(a.rentTo), r(pdas.consumer()),
    ...a.receipts.map(w),
  ];
  if (a.leaseRecord) keys.push(w(a.leaseRecord));
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }), new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(disc('vp_vjs')) })];
}

/* ---------------- verifier v2 ---------------- */

/** Per-flow tx A: CreateAccount of the 176,416-byte buffer (top level) + init_buffer creating the 11 receipts. */
export function initPerFlowBuffer(authority: PublicKey, buffer: PublicKey, rentLamports: number): TransactionInstruction[] {
  const create = SystemProgram.createAccount({ fromPubkey: authority, newAccountPubkey: buffer, lamports: rentLamports, space: BUFFER_BYTES, programId: VERIFIER_V2 });
  const receipts = Array.from({ length: RECEIPTS }, (_, f) => w(pdas.receipt(buffer, f)));
  const init = new TransactionInstruction({
    programId: VERIFIER_V2,
    keys: [s(authority), { pubkey: buffer, isSigner: true, isWritable: true }, r(SystemProgram.programId), ...receipts],
    data: Buffer.from(disc('init_buffer')),
  });
  return [create, init];
}

export function chunkBytes(payload: Uint8Array, chunk: number): Uint8Array {
  if (payload.length !== PAYLOAD_BYTES) throw new Error(`payload ${payload.length} bytes, expected ${PAYLOAD_BYTES}`);
  const len = chunk === CHUNKS - 1 ? LAST_CHUNK_BYTES : CHUNK_BYTES;
  return payload.slice(CHUNK_BYTES * chunk, CHUNK_BYTES * chunk + len);
}

export function writeChunk(signer: PublicKey, buffer: PublicKey, chunk: number, data: Uint8Array, leaseRecord?: PublicKey): TransactionInstruction {
  const keys = [s(signer), w(buffer)];
  if (leaseRecord) keys.push(r(leaseRecord));
  return new TransactionInstruction({ programId: VERIFIER_V2, keys, data: Buffer.from(concat(disc('write_chunk'), Uint8Array.of(chunk), u32le(data.length), data)) });
}

export function verifyFragment(payer: PublicKey, buffer: PublicKey, receipt: PublicKey, digest: Uint8Array, fragment: number, leaseRecord?: PublicKey): TransactionInstruction[] {
  if (digest.length !== 32) throw new Error('digest: 32 bytes');
  const keys = [s(payer), r(buffer), w(receipt)];
  if (leaseRecord) keys.push(r(leaseRecord));
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: VERIFY_CU }),
    new TransactionInstruction({ programId: VERIFIER_V2, keys, data: Buffer.from(concat(disc('verify_fragment'), digest, Uint8Array.of(fragment))) }),
  ];
}

/** verify_phase2_part (wp6 22:50): payer MUST be the buffer authority or the live lessee; submitter = the pool tx signer. */
export function verifyPhase2Part(payer: PublicKey, buffer: PublicKey, publicInputs: readonly bigint[], submitter: PublicKey, part: number, leaseRecord?: PublicKey, nonce?: bigint): TransactionInstruction[] {
  if (publicInputs.length !== 40) throw new Error('40 public inputs');
  if (part < 0 || part >= PHASE2_PARTS) throw new Error('part < 3');
  const receipt = leaseRecord ? pdas.leasedReceipt(buffer, nonce ?? 0n, FRAGMENTS + part) : pdas.receipt(buffer, FRAGMENTS + part);
  const keys = [s(payer), r(buffer), w(receipt)];
  if (leaseRecord) keys.push(r(leaseRecord));
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: VERIFY_CU }),
    new TransactionInstruction({ programId: VERIFIER_V2, keys, data: Buffer.from(concat(disc('verify_phase2_part'), ...publicInputs.map(u64le), submitter.toBytes(), Uint8Array.of(part))) }),
  ];
}

/** The receipts a pool tx names, in order f = 0..10 (per-flow or leased of the live nonce). */
export function receiptsOf(buffer: PublicKey, nonce?: bigint): PublicKey[] {
  return Array.from({ length: RECEIPTS }, (_, f) => (nonce === undefined ? pdas.receipt(buffer, f) : pdas.leasedReceipt(buffer, nonce, f)));
}
