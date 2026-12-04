/**
 * Operator and crank instructions of the value pool (COORD wp8-interface v2,
 * items 1, 2, 4, 5): era opening, tree opening (the relayer opens the next tree
 * itself, SD 8 check 5), the permissionless flush and the checkpoint. Node only.
 */
import {
  ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, type AccountMeta,
} from '@solana/web3.js';
import { concat, readU64le, u32le, u64le } from '../felt';
import { C_NOTE, DOORS, F, V_EXIT, V_MIN } from '../constants';
import { ENVELOPE_FACE_CAP, ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '../fixedEnvelope';
import { disc, pdas, ZK_SHIELDED } from './ix';
export { assertPoolAuthority, configAuthority, expectedPoolAuthority, POOL_AUTHORITIES, PoolAuthorityError, type PoolNetwork } from './poolAuthority';

const w = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const r = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const s = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: true, isWritable: true });

export const QUEUE_BYTES = 41_024;
export const NFT_BYTES = 224_144;
export const cptableBytes = (rows: number) => 32 + 64 * rows;
export const FLUSH_CU = 1_400_000;

/** The params block P (32 x u64), launch values of wp8-interface ("vp::launch_params"); overrides by index name. */
export function launchParams(o: Partial<{ fixedEnvelopes: boolean; envelopePrepaid: bigint; E: bigint; windowCheckpoints: bigint; L_out: bigint; L_fee: bigint; tvl: bigint; delay: bigint; claims: bigint; migCap: bigint; deltaDep: bigint; deltaExit: bigint }> = {}): bigint[] {
  const E = o.E ?? 750n;
  const P = new Array<bigint>(32).fill(0n);
  const doors = o.fixedEnvelopes ? ENVELOPE_FUNDING_DOORS : DOORS;
  if (o.fixedEnvelopes && o.claims === 0n) throw new Error('Fixed envelopes require claim links');
  // D75: o.envelopePrepaid is the credit a deposit carries beyond its door, F (the default) or 3F; the cap names it
  if (o.envelopePrepaid !== undefined && (!o.fixedEnvelopes || (o.envelopePrepaid !== F && o.envelopePrepaid !== 3n * F))) throw new Error('An envelope deposit credits F or 3F beyond its door');
  const envelopeCap = o.envelopePrepaid === undefined ? ENVELOPE_NOTE_CAP : ENVELOPE_FACE_CAP + o.envelopePrepaid;
  P[0] = 0n; P[1] = F; P[2] = o.fixedEnvelopes ? envelopeCap : C_NOTE; P[3] = V_MIN; P[4] = V_EXIT; P[5] = 469n; P[6] = 10_000_000n; P[7] = 150n;
  P[8] = o.deltaDep ?? 0n; P[9] = o.deltaExit ?? 0n; P[10] = 0n; P[11] = E; P[12] = (o.windowCheckpoints ?? 3n) * E; // W = 3E (WP10c, founder point 51); 2 still valid
  P[13] = o.L_out ?? (o.fixedEnvelopes ? envelopeCap : 100_000_000_000n); P[14] = o.L_fee ?? 20_000n * F; P[15] = o.tvl ?? 1_000_000_000_000n; P[16] = o.delay ?? 1_209_600n;
  P[17] = 1_400_000n; P[18] = 0n; P[19] = o.migCap ?? 100_000_000_000n; P[20] = o.claims ?? (o.fixedEnvelopes ? 1n : 0n); P[21] = BigInt(doors.length);
  doors.forEach((d, k) => { P[22 + k] = d; });
  return P;
}

/** CreateAccount of a program-owned keypair account (queue, checkpoint table, nullifier tree). */
export function createOwned(payer: PublicKey, account: PublicKey, space: number, lamports: number): TransactionInstruction {
  return SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: account, lamports, space, programId: ZK_SHIELDED });
}

/** The upgradeable loader (loader v3) and a program's ProgramData account, the loader's PDA of the program id. */
export const LOADER_V3 = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
export const programDataAddress = (program: PublicKey = ZK_SHIELDED): PublicKey => PublicKey.findProgramAddressSync([program.toBytes()], LOADER_V3)[0];

/**
 * pauseCommitment: SHA-256(tag || pause head || brake head) of the era's two hash chains (D7, 2026-11-04; chain/brake.ts pauseCommit).
 * S1/N1 (2026-11-30): era 0 names the program's ProgramData account and `authority` must be the program's upgrade
 * authority; a later era names the previous era's config (`prevConfig`) and `authority` must be that era's authority.
 */
export function vpInitEra(authority: PublicKey, era: bigint, params: bigint[], pauseCommitment: Uint8Array, rows: number, queue: PublicKey, cptable: PublicKey, prevConfig?: PublicKey, depositFeeBps = 0n): TransactionInstruction {
  if (params.length !== 32 || pauseCommitment.length !== 32) throw new Error('params: 32 u64, pause commitment: 32 bytes');
  if ((era === 0n) !== (prevConfig === undefined)) throw new Error('era 0 names no previous config; a later era names the config of the era before it');
  const keys = [s(authority), w(pdas.config(era)), w(pdas.vault(era)), w(pdas.pot(era)), w(pdas.acc(era)), w(queue), w(cptable), r(SystemProgram.programId)];
  keys.push(prevConfig ? w(prevConfig) : r(programDataAddress()));
  return new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(concat(disc('vp_init_era'), u64le(era), ...params.map(u64le), pauseCommitment, u64le(BigInt(rows)), u64le(depositFeeBps))) });
}

/**
 * vp_open_tree(era, g) on a nullifier tree account created (NFT_BYTES, zero) before it. Send it with its creation in
 * one transaction (openTreeIxs): see there.
 */
export function vpOpenTree(payer: PublicKey, era: bigint, g: number, nfTree: PublicKey): TransactionInstruction {
  const keys = [s(payer), w(pdas.config(era)), w(pdas.tree(era, g)), w(nfTree), r(SystemProgram.programId)];
  return new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(concat(disc('vp_open_tree'), u64le(era), u32le(g))) });
}

/**
 * Audit 2026-12-04 (P-3): the nullifier tree account created and opened in ONE transaction (signed by the payer and the
 * account's own key). Created in a transaction of its own, the zeroed program-owned account waited for vp_open_tree,
 * and a program built with the Anchor IDL instructions let anyone take its rent first (IdlCreateBuffer, then
 * IdlCloseAccount) and fail the opening (VpError::OpenTree). In one transaction a failed opening also gives the rent
 * back instead of leaving an orphan account.
 */
export function openTreeIxs(payer: PublicKey, era: bigint, g: number, nfTree: PublicKey, rentLamports: number): TransactionInstruction[] {
  return [createOwned(payer, nfTree, NFT_BYTES, rentLamports), vpOpenTree(payer, era, g, nfTree)];
}

/**
 * Audit 2026-12-04 (P-3): the queue and the checkpoint table created and handed to vp_init_era in ONE transaction
 * (signed by the authority and the two accounts' keys), for the reason of openTreeIxs. `rents`: the rent-exempt
 * minimum of QUEUE_BYTES and of cptableBytes(rows).
 */
export function initEraIxs(
  authority: PublicKey, era: bigint, params: bigint[], pauseCommitment: Uint8Array, rows: number, queue: PublicKey, cptable: PublicKey,
  rents: { queue: number; cptable: number }, prevConfig?: PublicKey, depositFeeBps = 0n,
): TransactionInstruction[] {
  return [
    createOwned(authority, queue, QUEUE_BYTES, rents.queue),
    createOwned(authority, cptable, cptableBytes(rows), rents.cptable),
    vpInitEra(authority, era, params, pauseCommitment, rows, queue, cptable, prevConfig, depositFeeBps),
  ];
}

/** One vp_flush (at most 13 permutations); call until the queue head reaches its tail. */
export function vpFlush(payer: PublicKey, era: bigint, queue: PublicKey, headTree: number): TransactionInstruction[] {
  const keys = [s(payer), r(pdas.config(era)), w(pdas.pot(era)), w(queue), w(pdas.tree(era, headTree))];
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: FLUSH_CU }), new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(disc('vp_flush')) })];
}

export function vpCheckpoint(payer: PublicKey, era: bigint, cptable: PublicKey, currentTree: number, queue: PublicKey): TransactionInstruction[] {
  const keys = [s(payer), w(pdas.config(era)), w(cptable), r(pdas.tree(era, currentTree)), r(queue)];
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(disc('vp_checkpoint')) })];
}

/** Queue state: head, tail, boundary, boundary tree (wp8-interface queue layout). */
export function queueState(b: Uint8Array): { head: bigint; tail: bigint; boundary: bigint; boundaryTree: number } {
  return { head: readU64le(b, 16), tail: readU64le(b, 24), boundary: readU64le(b, 32), boundaryTree: Number(readU64le(b, 40)) };
}

/** The tree the next flush writes: boundary_tree while head < boundary, else the current tree. */
export function headTree(q: ReturnType<typeof queueState>, currentTree: number): number {
  return q.head < q.boundary ? q.boundaryTree : currentTree;
}

/** config: current_tree (664) and open_trees (672). */
export function treesOf(config: Uint8Array): { current: number; open: number } {
  return { current: Number(readU64le(config, 664)), open: Number(readU64le(config, 672)) };
}

/** vp_config_propose(params, treasury_share, deposit_fee_bps): the authority proposes; applied after P_DELAY slots */
export function vpConfigPropose(authority: PublicKey, era: bigint, params: bigint[], treasuryShare: bigint, depositFeeBps: bigint): TransactionInstruction {
  if (params.length !== 32) throw new Error('params: 32 values');
  return new TransactionInstruction({ programId: ZK_SHIELDED, keys: [s(authority), w(pdas.config(era))], data: Buffer.from(concat(disc('vp_config_propose'), ...params.map(u64le), u64le(treasuryShare), u64le(depositFeeBps))) });
}

/** vp_config_apply: anyone, once the proposal's delay has passed */
export function vpConfigApply(signer: PublicKey, era: bigint): TransactionInstruction {
  return new TransactionInstruction({ programId: ZK_SHIELDED, keys: [s(signer), w(pdas.config(era))], data: Buffer.from(disc('vp_config_apply')) });
}

/** Both parties sign the change of the era's configuration authority. */
export function vpTransferConfigAuthority(current: PublicKey, next: PublicKey, era: bigint): TransactionInstruction {
  const keys = [s(current), w(pdas.config(era)), { pubkey: next, isSigner: true, isWritable: false }];
  return new TransactionInstruction({ programId: ZK_SHIELDED, keys, data: Buffer.from(disc('vp_transfer_config_authority')) });
}

/** the live params block and the pending one, the treasury share and the deposit fee of a config account */
export function readConfigParams(cfg: Uint8Array): { params: bigint[]; pending: bigint[]; pendingSlot: bigint; treasuryShare: bigint; depositFeeBps: bigint } {
  const at = (o: number) => readU64le(cfg, o);
  return {
    params: Array.from({ length: 32 }, (_, i) => at(48 + 8 * i)), pending: Array.from({ length: 32 }, (_, i) => at(304 + 8 * i)),
    pendingSlot: at(560), treasuryShare: at(888), depositFeeBps: at(904),
  };
}
