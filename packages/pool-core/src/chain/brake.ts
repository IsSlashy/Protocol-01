/**
 * The spend brake and the deposit pause of the value pool, client side (branch feat/spend-brake): unix seconds
 * since decision D5 and two hash chains since decision D7 (both 2026-11-04). The instructions, a port of the
 * program's state machine, the commitment, the chain searches and the send plans. Pure functions only; the CLIs
 * are scripts/bench/ops/brake.mts and scripts/bench/wp10/pause.mts, their shared I/O scripts/bench/ops/chains.mts.
 *
 * Program side (programs/zk_shielded/src/value_pool):
 * - C_PAUSED (offset 600) packs the brake's end time and the deposit pause, `(end << 1) | deposits_paused`.
 * - C_PAUSE_HEAD (offset 568) holds SHA-256("p01v2-pause-commit" || pause_head || brake_head), the commitment to
 *   the heads of two hash chains. vp_pause(link, brake_head) opens it with the next link of the pause chain,
 *   vp_brake(link, pause_head) with the next link of the brake chain; each call consumes its link (its link becomes
 *   its chain's head) and keeps the other head.
 * - vp_brake carries no flag: free, it engages for 48 h; engaged, it releases now; in the cooldown (the 48 h after
 *   the end), it changes nothing. A valid link is never refused for a state reason, so a copied, front-run or leaked
 *   link can only cause the effect the state gives it when it lands.
 * - vp_pause_convert(link, brake_head), devnet build only, signed by the config authority: the one-time move of a
 *   config written before D7 (a plain head h, sha256(link) = h) to pause_commit(link, brake_head).
 * - C_PEND_AT (offset 560, formerly C_PEND_SLOT): the unix time a pending config change is due; 0 when none.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { concat, readU64le } from '../felt';
import { disc, pdas, ZK_SHIELDED } from './ix';

/** BRAKE_SECS of the program: 48 h of Clock::unix_timestamp (lead decision 2026-11-04) */
export const BRAKE_SECS = 172_800n;
export const C_PEND_AT = 560;
export const C_PAUSE_HEAD = 568;
export const C_PAUSED = 600;
/** C_P: the 32 u64 params; P_DELAY is index 16 */
export const C_P = 48;
export const P_DELAY = 16;
/** 2026-01-01T00:00:00Z: a pending time below it is a slot written before D5, never applied */
export const PEND_AT_MIN = 1_767_225_600n;
/** the largest P_DELAY the program accepts: 30 days in seconds */
export const P_DELAY_MAX = 2_592_000n;
export const DEPOSITS_PAUSED = 1n;
/** the commitment's domain tag (mod.rs PAUSE_TAG), 18 bytes */
export const PAUSE_TAG = new TextEncoder().encode('p01v2-pause-commit');
/** the Clock sysvar: slot u64 at 0, epoch_start_timestamp i64 at 8, epoch u64 at 16, leader_schedule_epoch u64 at 24, unix_timestamp i64 at 32 */
export const CLOCK_SLOT = 0;
export const CLOCK_UNIX_TIMESTAMP = 32;
/** program error codes (value_pool VpError, offset 9100) */
export const ERR_PAUSE_PREIMAGE = 9136;
export const ERR_CONFIG_DELAY = 9137;
export const ERR_AUTHORITY = 9139;
export const ERR_SPEND_BRAKE = 9149;
export const ERR_BRAKE_STATE = 9150;

const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const b32 = (x: Uint8Array, what: string) => {
  if (x.length !== 32) throw new Error(`${what}: 32 bytes`);
  return x;
};
export const fromHex32 = (h: string): Uint8Array => {
  if (!/^[0-9a-fA-F]{64}$/.test(h)) throw new Error('a link or head is 32 bytes of hex');
  return Uint8Array.from(Buffer.from(h, 'hex'));
};
export const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/* ---------------- the commitment and the instructions ---------------- */

/** SHA-256(PAUSE_TAG || pause_head || brake_head), mod.rs pause_commit */
export function pauseCommit(pauseHead: Uint8Array, brakeHead: Uint8Array): Uint8Array {
  return sha256(concat(PAUSE_TAG, b32(pauseHead, 'pause head'), b32(brakeHead, 'brake head')));
}

/** which chain a link belongs to: the pause chain (vp_pause) or the brake chain (vp_brake) */
export type Chain = 'pause' | 'brake';
export const otherChain = (c: Chain): Chain => (c === 'pause' ? 'brake' : 'pause');

/** the commitment once `head` heads `chain` and `otherHead` the other chain */
export function commitWith(chain: Chain, head: Uint8Array, otherHead: Uint8Array): Uint8Array {
  return chain === 'pause' ? pauseCommit(head, otherHead) : pauseCommit(otherHead, head);
}

/** the program's check: sha256(link) heads `chain`, `otherHead` the other chain */
export const opens = (chain: Chain, link: Uint8Array, otherHead: Uint8Array, commitment: Uint8Array): boolean =>
  eq(commitWith(chain, sha256(b32(link, 'link')), otherHead), commitment);

/** `link` is already its chain's head (consumed, by this call or a copy of it) */
export const heads = (chain: Chain, link: Uint8Array, otherHead: Uint8Array, commitment: Uint8Array): boolean =>
  eq(commitWith(chain, link, otherHead), commitment);

function vpIx(name: string, signer: PublicKey, era: bigint, link: Uint8Array, other: Uint8Array): TransactionInstruction {
  return new TransactionInstruction({
    programId: ZK_SHIELDED,
    keys: [{ pubkey: signer, isSigner: true, isWritable: true }, { pubkey: pdas.config(era), isSigner: false, isWritable: true }],
    data: Buffer.from(concat(disc(name), b32(link, 'link'), b32(other, 'head'))),
  });
}
/** vp_pause(preimage [u8; 32], brake_head [u8; 32]): accounts [signer (s, w), config (w)] */
export const vpPause = (signer: PublicKey, era: bigint, link: Uint8Array, brakeHead: Uint8Array) => vpIx('vp_pause', signer, era, link, brakeHead);
/** vp_brake(preimage [u8; 32], pause_head [u8; 32]): accounts [signer (s, w), config (w)]; no flag (D7) */
export const vpBrake = (signer: PublicKey, era: bigint, link: Uint8Array, pauseHead: Uint8Array) => vpIx('vp_brake', signer, era, link, pauseHead);
/** vp_pause_convert(preimage [u8; 32], brake_head [u8; 32]): devnet build only, signer = the config authority */
export const vpPauseConvert = (authority: PublicKey, era: bigint, link: Uint8Array, brakeHead: Uint8Array) => vpIx('vp_pause_convert', authority, era, link, brakeHead);

/**
 * The two heads after a call, read from its instruction data (the program wrote the commitment of exactly these):
 * vp_pause and vp_pause_convert (link, brake head), vp_brake (link, pause head). null for any other instruction or
 * layout (the pre-D7 vp_pause had 32 bytes of arguments, vp_brake 33).
 */
export function headsAfter(data: Uint8Array): { kind: 'vp_pause' | 'vp_brake' | 'vp_pause_convert'; pauseHead: Uint8Array; brakeHead: Uint8Array } | null {
  if (data.length !== 72) return null;
  const d = data.subarray(0, 8);
  const x = data.slice(8, 40);
  const y = data.slice(40, 72);
  if (eq(d, disc('vp_pause'))) return { kind: 'vp_pause', pauseHead: x, brakeHead: y };
  if (eq(d, disc('vp_pause_convert'))) return { kind: 'vp_pause_convert', pauseHead: x, brakeHead: y };
  if (eq(d, disc('vp_brake'))) return { kind: 'vp_brake', pauseHead: y, brakeHead: x };
  return null;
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

export type BrakeStep = 'engage' | 'release' | 'cooldown';

/** mod.rs brake_step: the C_PAUSED word after one vp_brake and what the call did; null where the program answers BrakeState */
export function brakeStep(word: bigint, unixTimestamp: bigint): { next: bigint; step: BrakeStep } | null {
  if (word < 0n || word > U64_MAX) throw new Error('C_PAUSED is a u64');
  const now = brakeNow(unixTimestamp);
  if (now === null) return null;
  const end = brakeEnd(word);
  const dep = word & DEPOSITS_PAUSED;
  if (now < end) return { next: (now << 1n) | dep, step: 'release' };
  if (end !== 0n) {
    if (end + BRAKE_SECS > U64_MAX) return null;
    if (now < end + BRAKE_SECS) return { next: word, step: 'cooldown' };
  }
  const newEnd = now + BRAKE_SECS;
  if (newEnd >= 1n << 63n) return null;
  return { next: (newEnd << 1n) | dep, step: 'engage' };
}

/* ---------------- the chain files ---------------- */

/** a chain file: links[i + 1] = sha256(links[i]), head = links[last]; `used` = links revealed (a hint only, the commitment decides) */
export interface ChainFile { links: string[]; used: number }
/** the pre-D7 name */
export type PauseChain = ChainFile;

/** links[i + 1] = sha256(links[i]) for the whole file (a file with a broken link is refused before any use) */
export function chainValid(chain: ChainFile): boolean {
  const l = chain.links.map(fromHex32);
  for (let i = 0; i + 1 < l.length; i++) if (!eq(sha256(l[i]), l[i + 1])) return false;
  return true;
}

/** the next link by the file's counter alone, as the pre-D7 pause.mts picked it: links[len - 2 - used] */
export function chainNext(chain: ChainFile): { index: number; preimage: Uint8Array } {
  if (!Array.isArray(chain.links) || !Number.isInteger(chain.used) || chain.used < 0) throw new Error('chain: {links: hex[], used: n}');
  const index = chain.links.length - 2 - chain.used;
  if (index < 0) throw new Error('chain exhausted');
  return { index, preimage: fromHex32(chain.links[index]) };
}

/** the counter after links[index] was revealed */
export const usedAfter = (chain: ChainFile, index: number) => chain.links.length - 1 - index;

/** the plain-head check of the pre-D7 program and of vp_pause_convert's legacy check */
export const linkOpens = (preimage: Uint8Array, head: Uint8Array): boolean => eq(sha256(preimage), head);

/**
 * From a link held deeper in a chain (a delegated link k opens every link after it), hash forward to the link that
 * satisfies `ok`. null when none does within maxSteps.
 */
export function stepTo(link: Uint8Array, ok: (x: Uint8Array) => boolean, maxSteps = 100_000): { preimage: Uint8Array; steps: number } | null {
  let y = b32(link, 'link');
  for (let steps = 0; steps <= maxSteps; steps++) {
    if (ok(y)) return { preimage: y, steps };
    y = sha256(y);
  }
  return null;
}

/** hash forward to the link whose hash is a plain head (pre-D7 configs; the conversion). null when the link is the head itself */
export function stepToHead(link: Uint8Array, head: Uint8Array, maxSteps = 100_000): { preimage: Uint8Array; steps: number } | null {
  b32(link, 'link');
  b32(head, 'head');
  if (eq(link, head)) return null;
  return stepTo(link, (y) => linkOpens(y, head), maxSteps);
}

/** the next link of `chain` (a file's links) that opens the commitment with `otherHead`, or null */
export function nextLinkIn(chain: Chain, links: Uint8Array[], otherHead: Uint8Array, commitment: Uint8Array): { index: number; link: Uint8Array } | null {
  for (let j = links.length - 1; j >= 1; j--) if (heads(chain, links[j], otherHead, commitment)) return { index: j - 1, link: links[j - 1] };
  return null;
}

/**
 * The current heads when both chain files are at hand: the pair (pause link i, brake link j) whose commitment is the
 * on-chain one. Tries the files' counters first, then every pair (|pause| x |brake| hashes).
 */
export function headsInFiles(pause: Uint8Array[], brake: Uint8Array[], commitment: Uint8Array, hint?: { pause: number; brake: number }): { pause: number; brake: number } | null {
  if (hint && pause[hint.pause] && brake[hint.brake] && eq(pauseCommit(pause[hint.pause], brake[hint.brake]), commitment)) return hint;
  for (let i = pause.length - 1; i >= 0; i--) for (let j = brake.length - 1; j >= 0; j--) if (eq(pauseCommit(pause[i], brake[j]), commitment)) return { pause: i, brake: j };
  return null;
}

/* ---------------- status and plans ---------------- */

export interface GuardStatus {
  word: bigint;
  depositsPaused: boolean;
  /** the brake's end time (unix seconds); 0 = never engaged, or released at time 0 */
  end: bigint;
  /** null under a negative clock (every VJS is refused with BrakeState then) */
  active: boolean | null;
  /** the end of the cooldown: a vp_brake from this time on engages; 0 when never engaged */
  engageFrom: bigint;
  /** what one vp_brake would do now; null under a clock the program refuses */
  step: BrakeStep | null;
  commitment: Uint8Array;
  /** C_PEND_AT: 0 when no config change is pending */
  pendingAt: bigint;
  /** a pending time below PEND_AT_MIN: a slot written before D5, never applied, only replaced */
  pendingLegacy: boolean;
  pDelay: bigint;
}

export function guardStatus(config: Uint8Array, unixTimestamp: bigint): GuardStatus {
  if (config.length < 920) throw new Error('config: 920 bytes');
  const word = readU64le(config, C_PAUSED);
  const end = brakeEnd(word);
  const pendingAt = readU64le(config, C_PEND_AT);
  return {
    word, end, depositsPaused: (word & DEPOSITS_PAUSED) === 1n, active: brakeActive(word, unixTimestamp),
    engageFrom: end === 0n ? 0n : end + BRAKE_SECS, step: brakeStep(word, unixTimestamp)?.step ?? null,
    commitment: config.slice(C_PAUSE_HEAD, C_PAUSE_HEAD + 32), pendingAt,
    pendingLegacy: pendingAt !== 0n && pendingAt < PEND_AT_MIN, pDelay: readU64le(config, C_P + 8 * P_DELAY),
  };
}

export function clockOf(sysvar: Uint8Array): { slot: bigint; unixTimestamp: bigint } {
  if (sysvar.length < 40) throw new Error('clock sysvar: 40 bytes');
  const ts = readU64le(sysvar, CLOCK_UNIX_TIMESTAMP);
  return { slot: readU64le(sysvar, CLOCK_SLOT), unixTimestamp: ts >= 1n << 63n ? ts - (1n << 64n) : ts };
}

/**
 * The deployed program's build, from its log strings: 'd7' (two chains, no flag: "vp_brake: cooldown until"),
 * 'seconds' (812dbeb0, the brake in seconds with a flag), 'slots' (36d7cf0d), 'none' (no brake).
 */
export type BrakeBuild = 'none' | 'slots' | 'seconds' | 'd7';
export function brakeBuildOf(elf: Uint8Array): BrakeBuild {
  const b = Buffer.from(elf.buffer, elf.byteOffset, elf.byteLength);
  if (b.indexOf('Instruction: VpBrake') < 0) return 'none';
  if (b.indexOf('vp_brake: cooldown until') >= 0) return 'd7';
  if (b.indexOf('emergency brake until its end time') >= 0) return 'seconds';
  if (b.indexOf('emergency brake until its end slot') >= 0) return 'slots';
  return 'none';
}
/** whether the build carries vp_pause_convert (the devnet build of D7) */
export const hasConvert = (elf: Uint8Array) => Buffer.from(elf.buffer, elf.byteOffset, elf.byteLength).indexOf('Instruction: VpPauseConvert') >= 0;

export interface Plan {
  ok: boolean;
  /** why the call is not sent; empty when ok */
  reasons: string[];
  /** facts about the call (what changes if it lands later) */
  notes: string[];
  /** the C_PAUSED word the program would write now */
  next: bigint | null;
  step: BrakeStep | 'pause' | 'resume' | 'convert' | null;
}

/** what the operator asks of vp_brake: 'any' accepts whatever the state gives (to land a link already public) */
export type BrakeIntent = 'engage' | 'release' | 'any';

/**
 * Whether to send one vp_brake, judged on the state read now. Refused: a link and pause head that do not open the
 * commitment, a clock the program refuses, and a call whose effect now is not the one asked (two holders who both
 * mean to engage would otherwise engage and release). A release that lands after the brake's own end changes
 * nothing (the cooldown has begun): a note, not a refusal.
 */
export function planBrake(st: GuardStatus, unixTimestamp: bigint, intent: BrakeIntent, link: Uint8Array, pauseHead: Uint8Array): Plan {
  const reasons: string[] = [];
  const notes: string[] = [];
  if (!opens('brake', link, pauseHead, st.commitment)) reasons.push('the link and the pause head do not open the commitment (PausePreimage 9136)');
  const s = brakeStep(st.word, unixTimestamp);
  if (s === null) reasons.push(unixTimestamp < 0n ? 'negative clock: BrakeState 9150' : 'a clock past the brake range: BrakeState 9150');
  else if (intent !== 'any' && s.step !== intent) {
    if (s.step === 'cooldown') reasons.push(`cooldown until unix ${st.engageFrom}: the call would change nothing and use a link`);
    else if (s.step === 'release') reasons.push(`the brake is engaged until unix ${st.end}: this call would release it`);
    else reasons.push('the brake is not engaged: this call would engage it for 48 h');
  }
  if (s?.step === 'release') notes.push(`landing at or after unix ${st.end} (the brake's own end), the call changes nothing`);
  if (s?.step === 'engage') notes.push(`engages until about unix ${unixTimestamp + BRAKE_SECS} (48 h from the landing second)`);
  return { ok: reasons.length === 0, reasons, notes, next: s?.next ?? null, step: s?.step ?? null };
}

export type PauseIntent = 'pause' | 'resume';

/** Whether to send one vp_pause: the link and brake head open the commitment, and the toggle goes the way asked. */
export function planPause(st: GuardStatus, intent: PauseIntent, link: Uint8Array, brakeHead: Uint8Array): Plan {
  const reasons: string[] = [];
  if (!opens('pause', link, brakeHead, st.commitment)) reasons.push('the link and the brake head do not open the commitment (PausePreimage 9136)');
  if (intent === 'pause' && st.depositsPaused) reasons.push('deposits are already paused: this call would resume them');
  if (intent === 'resume' && !st.depositsPaused) reasons.push('deposits are open: this call would pause them');
  return { ok: reasons.length === 0, reasons, notes: [], next: st.word ^ DEPOSITS_PAUSED, step: st.depositsPaused ? 'resume' : 'pause' };
}

/**
 * Whether to send vp_pause_convert: a devnet build that has it, a config whose C_PAUSE_HEAD is a plain head the
 * link opens (sha256(link) = head), and a brake head that is not the link's chain. The signer must be the config
 * authority (checked by the program; the tool never holds that key itself).
 */
export function planConvert(st: GuardStatus, link: Uint8Array, brakeHead: Uint8Array, build: { convert: boolean; mainnet: boolean }): Plan {
  const reasons: string[] = [];
  if (build.mainnet) reasons.push('mainnet: the mainnet build has no vp_pause_convert, a mainnet era starts with the commitment');
  else if (!build.convert) reasons.push('the deployed program has no vp_pause_convert');
  if (!linkOpens(link, st.commitment)) reasons.push('the link does not open a plain head (already converted, or another chain)');
  if (eq(brakeHead, link) || eq(brakeHead, sha256(link)) || eq(sha256(brakeHead), link)) reasons.push('the brake head is a link of the pause chain');
  return { ok: reasons.length === 0, reasons, notes: [`the commitment becomes ${toHex(pauseCommit(link, brakeHead)).slice(0, 16)}...`], next: st.word, step: 'convert' };
}
