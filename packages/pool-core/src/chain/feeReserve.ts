import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { concat, readU64le, u64le, utf8 } from '../felt';
import { disc, pdas, TREASURY_AUTHORITY, ZK_SHIELDED } from './ix';

const MAGIC = utf8('P1V2FEE\0');
/**
 * D79 (founder 2026-12-01, "cap + sweep"): the reserve layout of the program since D79, 80 bytes: magic, era, relayer,
 * target, then the refill period (seconds), the unix time its current period started (0: none yet) and the lamports
 * refilled in it. A reserve installed before D79 has the first four fields only (56 bytes): deposits still pay into
 * it, the authority may sweep it, and the refill waits until vp_set_refill_period migrates it (value_pool/fee_reserve.rs).
 */
export const FEE_RESERVE_BYTES = 80;
export const FEE_RESERVE_V1_BYTES = 56;
export const FEE_RESERVE_CONFIG_EXTENSION_BYTES = MAGIC.length;
/** the period a new reserve gets (one day), and the bounds vp_set_refill_period accepts (one hour to 30 days) */
export const REFILL_PERIOD_DEFAULT_SECS = 86_400n;
export const REFILL_PERIOD_MIN_SECS = 3_600n;
export const REFILL_PERIOD_MAX_SECS = 2_592_000n;
const U64_MAX = 0xffff_ffff_ffff_ffffn;

function hasMagic(bytes: Uint8Array, offset: number): boolean {
  return MAGIC.every((value, index) => bytes[offset + index] === value);
}

/** Call on a validated pool config. A later, unknown extension requires an SDK update. */
export function feeReserveActive(config: Uint8Array): boolean {
  if (config.length <= 920) return false;
  if (config.length !== 920 + MAGIC.length || !hasMagic(config, 920)) throw new Error('Unknown pool fee configuration');
  return true;
}

export interface FeeReserve {
  era: bigint;
  relayer: PublicKey;
  targetLamports: bigint;
  /** 1: installed before D79, refill refused until migrated; 2: the D79 layout */
  layout: 1 | 2;
  /** the refill period in seconds (0n on layout 1) */
  periodSecs: bigint;
  /** the unix time the current period started (0n: none yet) */
  periodStart: bigint;
  /** the lamports refilled in that period */
  refilledLamports: bigint;
}

export function decodeFeeReserve(data: Uint8Array): FeeReserve {
  if ((data.length !== FEE_RESERVE_BYTES && data.length !== FEE_RESERVE_V1_BYTES) || !hasMagic(data, 0)) throw new Error('Invalid pool fee reserve');
  const v2 = data.length === FEE_RESERVE_BYTES;
  return {
    era: readU64le(data, 8), relayer: new PublicKey(data.subarray(16, 48)), targetLamports: readU64le(data, 48), layout: v2 ? 2 : 1,
    periodSecs: v2 ? readU64le(data, 56) : 0n, periodStart: v2 ? readU64le(data, 64) : 0n, refilledLamports: v2 ? readU64le(data, 72) : 0n,
  };
}

/**
 * What vp_refill_relayer moves at unix time `now` (value_pool/mod.rs refill_step): the relayer's shortfall to its
 * target, within what the reserve holds above its rent and what the period has left (one target per period). 0n on a
 * reserve of layout 1, which the program refuses. An estimate off chain: the cluster clock decides on chain.
 */
export function refillPreview(r: FeeReserve, o: { relayerLamports: bigint; reserveLamports: bigint; reserveRent: bigint; now: bigint }): bigint {
  if (r.layout !== 2) return 0n;
  const sub = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  const end = r.periodStart + r.periodSecs > U64_MAX ? U64_MAX : r.periodStart + r.periodSecs;
  const used = o.now >= end ? 0n : r.refilledLamports;
  const amounts = [sub(r.targetLamports, o.relayerLamports), sub(o.reserveLamports, o.reserveRent), sub(r.targetLamports, used)];
  return amounts.reduce((a, b) => (a < b ? a : b));
}

export function vpInitFeeReserve(authority: PublicKey, era: bigint, relayer: PublicKey, targetLamports: bigint): TransactionInstruction {
  if (targetLamports <= 0n || targetLamports > U64_MAX) throw new RangeError('Invalid relayer funding target');
  if (relayer.equals(SystemProgram.programId) || !PublicKey.isOnCurve(relayer)) throw new Error('Expected a relayer signing key');
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: pdas.config(era), isSigner: false, isWritable: true },
      { pubkey: pdas.feeReserve(era), isSigner: false, isWritable: true },
      { pubkey: relayer, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(concat(disc('vp_init_fee_reserve'), u64le(targetLamports))),
  });
}

export function vpRefillRelayer(caller: PublicKey, era: bigint, relayer: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [
      { pubkey: caller, isSigner: true, isWritable: true },
      { pubkey: pdas.config(era), isSigner: false, isWritable: false },
      { pubkey: pdas.feeReserve(era), isSigner: false, isWritable: true },
      { pubkey: relayer, isSigner: false, isWritable: true },
    ],
    data: Buffer.from(disc('vp_refill_relayer')),
  });
}

/** D79: the authority sets the refill period; a reserve of layout 1 is migrated (the authority pays the new rent). */
export function vpSetRefillPeriod(authority: PublicKey, era: bigint, periodSecs: bigint): TransactionInstruction {
  if (periodSecs < REFILL_PERIOD_MIN_SECS || periodSecs > REFILL_PERIOD_MAX_SECS) throw new RangeError('Invalid refill period');
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: pdas.config(era), isSigner: false, isWritable: false },
      { pubkey: pdas.feeReserve(era), isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from(concat(disc('vp_set_refill_period'), u64le(periodSecs))),
  });
}

/** D79: the authority moves the reserve above its rent plus one target to the build's treasury (TREASURY_AUTHORITY). */
export function vpSweepFeeReserve(authority: PublicKey, era: bigint): TransactionInstruction {
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: pdas.config(era), isSigner: false, isWritable: false },
      { pubkey: pdas.feeReserve(era), isSigner: false, isWritable: true },
      { pubkey: TREASURY_AUTHORITY, isSigner: false, isWritable: true },
    ],
    data: Buffer.from(disc('vp_sweep_fee_reserve')),
  });
}
