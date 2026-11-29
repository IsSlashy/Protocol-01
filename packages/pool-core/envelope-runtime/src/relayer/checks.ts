/**
 * The relayer's pre-upload checks (SD 8, items 1 to 6), pure: nothing is leased
 * or uploaded unless every check passes (M18).
 */
import { toHex } from '../../../src/felt';
import { F } from '../constants';
import { computeExt, decodeStatement, type Statement } from '../vjs';
import type { Submission } from './submission';

export interface RelayerPoolView {
  era: bigint;
  /** hex nullifiers present in the relayer's copy of the nullifier trees, and those in flight */
  nullifiers: Set<string>;
  epoch: { payouts: bigint; fees: bigint; L_out: bigint; L_fee: bigint };
  inFlight: { vOut: bigint; fee: bigint }[];
  queueFree: number;
  currentTreeRoom: number;
  nextTreeOpen: boolean;
  /** the relayer can open the next tree itself (about 1.5616 SOL of rent) */
  canOpenNextTree: boolean;
  slot: bigint;
  /** slots the three stages take (upload, fragments + parts, pool tx) */
  stageSlots: bigint;
  marginSlots: bigint;
  /** the pool account (32 bytes) ext binds */
  pool: Uint8Array;
  /** WP10c: the pool constants of the chain config (C_note, V_min, V_exit, W) for the cheap checks */
  bounds?: { cNote: bigint; vMin: bigint; vExit: bigint; windowSlots: bigint };
  /** Present on fixed-envelope pools: a necessary count derived solely from public deposits. */
  envelopeCrowd?: (st: Statement) => boolean;
  /** The operator requires a fixed-envelope instance but the live pool no longer matches it. */
  envelopeProfileMismatch?: boolean;
  /**
   * run2 relayer review (2026-11-09): what one pool transaction pays as priority fee under the config's P_CULIM and
   * P_CUPRICE as this view read them (chain/ix.ts vjsPriorityFee); absent: 0 (the launch config)
   */
  poolPriorityFeeLamports?: bigint;
}

export type CheckFailure = 'proof' | 'nullifier' | 'era' | 'limiter' | 'queue' | 'tree-room' | 'thi-margin' | 'ext' | 'fee' | 'claim-sig' | 'envelope-crowd' | 'envelope-profile';

export interface CheckResult { ok: boolean; failures: CheckFailure[]; statement: Statement; openNextTree: boolean }

export function preUploadChecks(sub: Submission, view: RelayerPoolView, verifyProof: (s: Submission) => boolean, claimOk: (s: Submission) => boolean = (s) => !s.claimSig && decodeStatement(s.statement).pk.every((b) => b === 0)): CheckResult {
  const st = decodeStatement(sub.statement);
  if (view.envelopeProfileMismatch) return { ok: false, failures: ['envelope-profile'], statement: st, openNextTree: false };
  if (view.envelopeCrowd && !view.envelopeCrowd(st)) return { ok: false, failures: ['envelope-crowd'], statement: st, openNextTree: false };
  const failures: CheckFailure[] = [];
  // ext binds the recipient and both records: a swapped record or recipient never uploads
  const ext = computeExt(view.pool, sub.recipient, sub.records[0], sub.records[1], st.era, st.g);
  if (toHex(ext) !== toHex(st.ext)) failures.push('ext');
  if (st.fee !== F) failures.push('fee');
  if (!verifyProof(sub)) failures.push('proof');
  // a claim (PK not zero) uploads only with pk_B's valid signature over the statement digest
  if (!claimOk(sub)) failures.push('claim-sig');
  if (view.nullifiers.has(toHex(st.nf1)) || view.nullifiers.has(toHex(st.nf2)) || toHex(st.nf1) === toHex(st.nf2)) failures.push('nullifier');
  if (st.era !== view.era) failures.push('era');
  const flyOut = view.inFlight.reduce((s, x) => s + x.vOut, 0n);
  const flyFee = view.inFlight.reduce((s, x) => s + x.fee, 0n);
  if (view.epoch.payouts + flyOut + st.vOut > view.epoch.L_out || view.epoch.fees + flyFee + st.fee > view.epoch.L_fee) failures.push('limiter');
  const need = 2 * (view.inFlight.length + 1);
  if (view.queueFree < need) failures.push('queue');
  const openNextTree = view.currentTreeRoom < need && !view.nextTreeOpen;
  if (openNextTree && !view.canOpenNextTree) failures.push('tree-room');
  if (st.tHi - view.slot < view.stageSlots + view.marginSlots) failures.push('thi-margin');
  return { ok: failures.length === 0, failures, statement: st, openNextTree };
}
