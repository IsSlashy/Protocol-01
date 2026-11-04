/**
 * The spend brake of the value pool (vp_brake, branch feat/spend-brake; unix seconds since decision D5 of
 * 2026-11-04): the instruction, a port of the program's state machine, the pause-chain step and the status of a
 * config account. Pure functions only; the CLI is scripts/bench/ops/brake.mts.
 *
 * Program side (programs/zk_shielded/src/value_pool/mod.rs): C_PAUSED (offset 600) packs the brake's end time
 * and the deposit pause, `(end << 1) | deposits_paused`; the brake and vp_pause share one SHA-256 hash chain
 * (C_PAUSE_HEAD, offset 568), one link per call, and anyone holding the next link can make either call.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { concat, readU64le } from '../felt';
import { disc, pdas, ZK_SHIELDED } from './ix';

/** BRAKE_SECS of the program: 48 h of Clock::unix_timestamp (lead decision 2026-11-04) */
export const BRAKE_SECS = 172_800n;
export const C_PAUSE_HEAD = 568;
export const C_PAUSED = 600;
export const C_PEND_SLOT = 560;
export const DEPOSITS_PAUSED = 1n;
/** the Clock sysvar: slot u64 at 0, epoch_start_timestamp i64 at 8, epoch u64 at 16, leader_schedule_epoch u64 at 24, unix_timestamp i64 at 32 */
export const CLOCK_SLOT = 0;
export const CLOCK_UNIX_TIMESTAMP = 32;
/** program error codes (anchor 6000 + index, value_pool VpError) */
export const ERR_PAUSE_PREIMAGE = 9136;
export const ERR_SPEND_BRAKE = 9149;
export const ERR_BRAKE_STATE = 9150;

const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

/** vp_brake(preimage [u8; 32], engage bool): accounts [signer (s, w), config (w)], data = disc ++ preimage ++ engage (borsh bool, one byte 0 or 1) */
export function vpBrake(signer: PublicKey, era: bigint, preimage: Uint8Array, engage: boolean): TransactionInstruction {
  if (preimage.length !== 32) throw new Error('preimage: 32 bytes');
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [{ pubkey: signer, isSigner: true, isWritable: true }, { pubkey: pdas.config(era), isSigner: false, isWritable: true }],
    data: Buffer.from(concat(disc('vp_brake'), preimage, Uint8Array.of(engage ? 1 : 0))),
  });
}

/* ---------------- the state machine, a port of mod.rs (Option<..> = null) ---------------- */

export const brakeEnd = (word: bigint): bigint => word >> 1n;

/** u64::try_from(unix_timestamp): a negative clock is refused */
export function brakeNow(unixTimestamp: bigint): bigint | null {
  if (unixTimestamp < I64_MIN || unixTimestamp > I64_MAX) throw new Error('unix_timestamp is an i64');
  return unixTimestamp >= 0n ? unixTimestamp : null;
}

export function brakeActive(word: bigint, unixTimestamp: bigint): boolean | null {
  const now = brakeNow(unixTimestamp);
  return now === null ? null : now < brakeEnd(word);
}

/** the next C_PAUSED word, or null where the program answers BrakeState */
export function brakeNext(word: bigint, unixTimestamp: bigint, engage: boolean): bigint | null {
  if (word < 0n || word > U64_MAX) throw new Error('C_PAUSED is a u64');
  const now = brakeNow(unixTimestamp);
  if (now === null) return null;
  const end = brakeEnd(word);
  const dep = word & DEPOSITS_PAUSED;
  if (engage) {
    if (end !== 0n) {
      if (end + BRAKE_SECS > U64_MAX) return null;
      if (now < end + BRAKE_SECS) return null;
    }
    const newEnd = now + BRAKE_SECS;
    if (newEnd > U64_MAX || newEnd >= 1n << 63n) return null;
    return (newEnd << 1n) | dep;
  }
  if (!brakeActive(word, unixTimestamp)) return null;
  return ((now << 1n) & U64_MAX) | dep;
}

/* ---------------- the pause chain ---------------- */

const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const fromHex = (h: string): Uint8Array => {
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error('a link is 32 bytes of hex');
  return Uint8Array.from(Buffer.from(h, 'hex'));
};

/** the chain file of scripts/bench/wp10/pause.mts: links[i + 1] = sha256(links[i]), head = links[last], `used` links revealed */
export interface PauseChain { links: string[]; used: number }

/** the next link to reveal, as pause.mts picks it: links[len - 2 - used] */
export function chainNext(chain: PauseChain): { index: number; preimage: Uint8Array } {
  if (!Array.isArray(chain.links) || !Number.isInteger(chain.used) || chain.used < 0) throw new Error('chain: {links: hex[], used: n}');
  const index = chain.links.length - 2 - chain.used;
  if (index < 0) throw new Error('pause chain exhausted');
  return { index, preimage: fromHex(chain.links[index]) };
}

/** links[i + 1] = sha256(links[i]) for the whole file (a file with a broken link is refused before any use) */
export function chainValid(chain: PauseChain): boolean {
  const l = chain.links.map(fromHex);
  for (let i = 0; i + 1 < l.length; i++) if (!eq(sha256(l[i]), l[i + 1])) return false;
  return true;
}

export const linkOpens = (preimage: Uint8Array, head: Uint8Array): boolean => eq(sha256(preimage), head);

/**
 * From a link held deeper in the chain (a delegated link k opens every link after it), hash forward to the link
 * whose hash is the on-chain head. null when the link is the head itself (already revealed) or no such link is
 * found within maxSteps.
 */
export function stepToHead(link: Uint8Array, head: Uint8Array, maxSteps = 100_000): { preimage: Uint8Array; steps: number } | null {
  if (link.length !== 32 || head.length !== 32) throw new Error('32-byte link and head');
  if (eq(link, head)) return null;
  let y = link;
  for (let steps = 0; steps <= maxSteps; steps++) {
    const h = sha256(y);
    if (eq(h, head)) return { preimage: y, steps };
    y = h;
  }
  return null;
}

/* ---------------- status and plan ---------------- */

export interface BrakeStatus {
  word: bigint;
  depositsPaused: boolean;
  /** the end time (unix seconds); 0 = never engaged, or released at time 0 */
  end: bigint;
  /** null under a negative clock (every VJS is refused with BrakeState then) */
  active: boolean | null;
  /** engage is allowed from this time on: end + BRAKE_SECS, or 0 when never engaged */
  engageFrom: bigint;
  canEngage: boolean;
  canRelease: boolean;
  head: Uint8Array;
  /** C_PEND_SLOT: 0 when no config change is pending */
  pendingAt: bigint;
}

export function brakeStatus(config: Uint8Array, unixTimestamp: bigint): BrakeStatus {
  if (config.length < 920) throw new Error('config: 920 bytes');
  const word = readU64le(config, C_PAUSED);
  const end = brakeEnd(word);
  return {
    word, end, depositsPaused: (word & DEPOSITS_PAUSED) === 1n, active: brakeActive(word, unixTimestamp),
    engageFrom: end === 0n ? 0n : end + BRAKE_SECS,
    canEngage: brakeNext(word, unixTimestamp, true) !== null, canRelease: brakeNext(word, unixTimestamp, false) !== null,
    head: config.slice(C_PAUSE_HEAD, C_PAUSE_HEAD + 32), pendingAt: readU64le(config, C_PEND_SLOT),
  };
}

export function clockOf(sysvar: Uint8Array): { slot: bigint; unixTimestamp: bigint } {
  if (sysvar.length < 40) throw new Error('clock sysvar: 40 bytes');
  const ts = readU64le(sysvar, CLOCK_UNIX_TIMESTAMP);
  return { slot: readU64le(sysvar, CLOCK_SLOT), unixTimestamp: ts >= 1n << 63n ? ts - (1n << 64n) : ts };
}

/** the units of the deployed program, from its log strings (2026-11-04: 36d7cf0d says "end slot", the seconds build "end time") */
export type BrakeUnits = 'none' | 'slots' | 'seconds';
export function brakeUnitsOf(elf: Uint8Array): BrakeUnits {
  const b = Buffer.from(elf.buffer, elf.byteOffset, elf.byteLength);
  if (b.indexOf('Instruction: VpBrake') < 0) return 'none';
  if (b.indexOf('emergency brake until its end time') >= 0) return 'seconds';
  if (b.indexOf('emergency brake until its end slot') >= 0) return 'slots';
  return 'none';
}

export interface BrakePlan {
  ok: boolean;
  /** why a call would be refused or is unsafe to send; empty when ok */
  reasons: string[];
  /** the C_PAUSED word the program would write */
  next: bigint | null;
}

/**
 * Whether one vp_brake call would succeed, judged on the state read now. A refused call still lands in the ledger
 * with its link in the clear, and that link then opens vp_pause or vp_brake for anyone: the tool sends only a
 * call this plan accepts. `marginSecs`: a release closer than this to the brake's own end is not sent (it could
 * land after the end and be refused).
 */
export function planBrake(st: BrakeStatus, unixTimestamp: bigint, engage: boolean, preimage: Uint8Array, marginSecs = 60n): BrakePlan {
  const reasons: string[] = [];
  if (!linkOpens(preimage, st.head)) reasons.push('the link does not open the on-chain head (PausePreimage 9136)');
  const next = brakeNext(st.word, unixTimestamp, engage);
  if (unixTimestamp < 0n) reasons.push('negative clock: BrakeState 9150');
  else if (next === null && engage) {
    reasons.push(st.active ? 'the brake is engaged: BrakeState 9150' : `cooldown until unix ${st.engageFrom}: BrakeState 9150`);
  } else if (next === null) reasons.push('the brake is not engaged: BrakeState 9150');
  else if (!engage && st.end - unixTimestamp <= marginSecs) reasons.push(`the brake ends by itself within ${marginSecs} s (unix ${st.end})`);
  return { ok: reasons.length === 0, reasons, next };
}
