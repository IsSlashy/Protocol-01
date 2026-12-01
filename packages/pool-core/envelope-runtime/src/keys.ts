/**
 * Key hierarchy (SPEC-DELTA 4.1). ms is 32 bytes from the platform CSPRNG,
 * shown as 24 words (BIP-39 English, the 256-bit entropy is ms itself) plus a
 * birthday month. Never derived from a wallet signature.
 */
import { generateMnemonic, mnemonicToEntropy, entropyToMnemonic, validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, feltsFrom, feltsToBytes, u32le, u64le, utf8 } from '../../src/felt';
import { randomBytes, type Csprng } from '../../src/rng';

export type WalletMode = 'everlasting' | 'recoverable';

/** HKDF-SHA256(ms, info), empty salt. */
export function hk(ms: Uint8Array, info: Uint8Array, len: number): Uint8Array {
  return hkdf(sha256, ms, new Uint8Array(0), info, len);
}

export interface MasterKeys {
  ms: Uint8Array;
  /** spend secret, 4 felts (32 bytes) */
  sk: Uint8Array;
  /** backup key (AEAD of the backups) */
  bk: Uint8Array;
  /** recoverable-mode seed of change-note secrets */
  self: Uint8Array;
}

export function newMasterSecret(rng: Csprng): Uint8Array {
  return randomBytes(rng, 32);
}

export function wordsOf(ms: Uint8Array): string[] {
  return entropyToMnemonic(ms, wordlist).split(' ');
}

export function msFromWords(words: string[]): Uint8Array {
  const m = words.join(' ').trim().toLowerCase();
  if (!validateMnemonic(m, wordlist)) throw new Error('the 24 words are not valid');
  const ms = mnemonicToEntropy(m, wordlist);
  if (ms.length !== 32) throw new Error('24 words expected');
  return ms;
}

/** an integrator id of the SDK v2 (apps/web lib/embed/integrators.mjs) */
const INTEGRATOR_ID = /^(?!v\d+$|pair$)[a-z][a-z0-9-]{1,31}$/;

/**
 * sdkv2-2026-10-17: the private balance a partner site's frame keeps (one per integrator, in browser storage of that
 * site's own), made from the user's own private balance: HKDF of its 24-word secret, a label of its own and the
 * integrator id. styx.cash/app derives it and hands it to the frame (never through the partner's page); the user's 24
 * words bring every one of them back, and the frame never shows words. One way: a partner balance's secret gives
 * neither the user's own nor another partner's.
 */
export function partnerBalanceWords(words: string[], integratorId: string): string[] {
  if (!INTEGRATOR_ID.test(integratorId)) throw new Error('not an integrator id');
  return wordsOf(hk(msFromWords(words), utf8(`P01/v2/partner-balance/${integratorId}`), 32));
}

/**
 * Option d (founder pick 2026-10-15, wallet-2026-11-04): the Ed25519 seed of one-time deposit key i,
 * HKDF-SHA256(ms, "P01/v2/deposit-key" || u64le(i)). Each key funds exactly one deposit and is never used again; it is
 * derived from the words so that a session that dies between the funding and the deposit loses nothing. One way: the
 * key says nothing of ms, of the other keys or of the balance's Styx address.
 */
export function depositKeySeed(ms: Uint8Array, i: bigint): Uint8Array {
  if (i < 0n || i >= 1n << 64n) throw new Error('deposit key index: a u64');
  return hk(ms, concat(utf8('P01/v2/deposit-key'), u64le(i)), 32);
}

/**
 * Words mode (founder pick 2026-10-15, "use without a wallet"): the local key that seals the device copy of a balance
 * opened by its 24 words alone. Derived from the words, so nothing kept on the device opens the balance without them.
 */
export function wordsLocalKey(ms: Uint8Array): Uint8Array {
  if (ms.length !== 32) throw new Error('ms: 32 bytes');
  return hk(ms, utf8('P01/v2/words-local-key'), 32);
}

/** Words mode: the name tag of that balance's store on the device (opaque: it names nothing on chain). */
export function wordsStoreTag(ms: Uint8Array): Uint8Array {
  if (ms.length !== 32) throw new Error('ms: 32 bytes');
  return hk(ms, utf8('P01/v2/words-store'), 8);
}

/** D76: the label of the envelope pool's own secret (poolSecret) */
export const POOL_SECRET_LABEL = 'P01/env/pool-secret';

/**
 * D76 (founder 2026-11-30): this pool's own secret, HKDF-SHA256(ms, "P01/env/pool-secret" || program id || config),
 * so the same 24 words give unrelated public values in each pool. Everything a payer, a payee or the chain sees comes
 * from it: the static addresses (xwingSeed, betaStatic), the requests (betaI, reqI), the deposits (betaI, depI) and the
 * one-time deposit keys (depositKeySeed). deriveKeys stays on ms: sk, bk and self never appear on their own, every
 * public value mixes them with a blind or a nullifier of this pool, and the notes and backups made before still open.
 */
export function poolSecret(ms: Uint8Array, pool: { deployment: Uint8Array; config: Uint8Array }): Uint8Array {
  if (ms.length !== 32) throw new Error('ms: 32 bytes');
  if (pool.deployment.length !== 32 || pool.config.length !== 32) throw new Error('pool: 32-byte program id and config');
  return hk(ms, concat(utf8(POOL_SECRET_LABEL), pool.deployment, pool.config), 32);
}

// keep the generator reachable for tests of the wordlist only
export const _generateMnemonic = generateMnemonic;

export function deriveKeys(ms: Uint8Array): MasterKeys {
  if (ms.length !== 32) throw new Error('ms: 32 bytes');
  const sk = feltsToBytes(feltsFrom(hk(ms, utf8('P01/v2/sk'), 32), 4));
  return {
    ms,
    sk,
    bk: hk(ms, utf8('P01/v2/backup'), 32),
    self: hk(ms, utf8('P01/v2/self'), 32),
  };
}

/** X-Wing seed of static address d (both modes). */
export function xwingSeed(ms: Uint8Array, d: number): Uint8Array {
  return hk(ms, concat(utf8('P01/v2/xwing'), u32le(d)), 32);
}

/** Recoverable mode: owner blind of request or own note i (12 felts, 96 bytes). */
export function betaI(ms: Uint8Array, i: bigint): Uint8Array {
  return feltsToBytes(feltsFrom(hk(ms, concat(utf8('P01/v2/beta'), u64le(i)), 32), 12));
}
/** Recoverable mode: blind of static address d. */
export function betaStatic(ms: Uint8Array, d: number): Uint8Array {
  return feltsToBytes(feltsFrom(hk(ms, concat(utf8('P01/v2/beta-static'), u32le(d)), 32), 12));
}
/** Recoverable mode: request secret S_i, 184 bytes (psi and r limbs are redrawn by FeltsFrom rejection). */
export function reqI(ms: Uint8Array, i: bigint): Uint8Array {
  const raw = hk(ms, concat(utf8('P01/v2/req'), u64le(i)), 184);
  const tail = feltsToBytes(feltsFrom(raw.subarray(56), 16));
  return concat(raw.subarray(0, 56), tail);
}
/** Recoverable mode: deposit note secrets psi, r (16 felts). */
export function depI(ms: Uint8Array, i: bigint): { psi: Uint8Array; r: Uint8Array } {
  const f = feltsFrom(hk(ms, concat(utf8('P01/v2/dep'), u64le(i)), 128), 16);
  return { psi: feltsToBytes(f.slice(0, 8)), r: feltsToBytes(f.slice(8, 16)) };
}
/**
 * Recoverable mode: change-output secrets of output j at attempt i over nf_1
 * (R2: i is the per-note attempt counter): beta (12), psi (8), r (8).
 */
export function changeSecrets(self: Uint8Array, nf1: Uint8Array, j: number, i: number): { beta: Uint8Array; psi: Uint8Array; r: Uint8Array } {
  if (i < 0 || i > 255) throw new Error('attempt index is a u8');
  const prk = hkdf(sha256, self, new Uint8Array(0), concat(utf8('P01/v2/chg'), nf1, Uint8Array.of(j), Uint8Array.of(i)), 32);
  const f = feltsFrom(prk, 28);
  return { beta: feltsToBytes(f.slice(0, 12)), psi: feltsToBytes(f.slice(12, 20)), r: feltsToBytes(f.slice(20, 28)) };
}
/**
 * Recoverable self pad (founder decision 79, 2026-10-07): the one-time pad of the change value in the body of the self
 * record of output j at attempt i, HKDF-SHA256(self, "P01/v2/self-pad" || nf_1 || u8(j) || u8(i)), 8 bytes, so the
 * words alone reopen a change note (its value is nowhere else on chain).
 */
export function selfPad(self: Uint8Array, nf1: Uint8Array, j: number, i: number): Uint8Array {
  if (i < 0 || i > 255) throw new Error('attempt index is a u8');
  return hkdf(sha256, self, new Uint8Array(0), concat(utf8('P01/v2/self-pad'), nf1, Uint8Array.of(j), Uint8Array.of(i)), 8);
}

/**
 * Recoverable mode, a link payment (restore-record 2026-10-15): its secrets from a 16-byte seed drawn from the CSPRNG,
 * HKDF-SHA256(self, "P01/v2/claim" || seed): beta_ref (12 felts), psi and r (8 each), and the one-time link key
 * (32 bytes). The seed travels in the claim record under the claim pad, so the words alone find the link payment
 * again and rebuild what its take-back needs.
 */
export function claimSecrets(self: Uint8Array, seed: Uint8Array): { betaRef: Uint8Array; psi: Uint8Array; r: Uint8Array; linkKey: Uint8Array } {
  const prk = hkdf(sha256, self, new Uint8Array(0), concat(utf8('P01/v2/claim'), seed), 64);
  const f = feltsFrom(prk.slice(0, 32), 28);
  return { betaRef: feltsToBytes(f.slice(0, 12)), psi: feltsToBytes(f.slice(12, 20)), r: feltsToBytes(f.slice(20, 28)), linkKey: prk.slice(32, 64) };
}
/** The claim record's tag at attempt i: SHA-256("P01/v2/claim-tag" || self || nf_1 || u8(i))[0..16]. */
export function claimTag(self: Uint8Array, nf1: Uint8Array, i: number): Uint8Array {
  if (i < 0 || i > 255) throw new Error('attempt index is a u8');
  return sha256(concat(utf8('P01/v2/claim-tag'), self, nf1, Uint8Array.of(i))).slice(0, 16);
}
/** The pad of the claim record's body (seed 16, v 8, t_exp 8): HKDF-SHA256(self, "P01/v2/claim-pad" || nf_1 || u8(i)). */
export function claimPad(self: Uint8Array, nf1: Uint8Array, i: number): Uint8Array {
  if (i < 0 || i > 255) throw new Error('attempt index is a u8');
  return hkdf(sha256, self, new Uint8Array(0), concat(utf8('P01/v2/claim-pad'), nf1, Uint8Array.of(i)), 32);
}

/** Recoverable self tag: SHA-256("P01/v2/self-tag" || self || nf_1 || u8(j) || u8(i))[0..16]. */
export function selfTag(self: Uint8Array, nf1: Uint8Array, j: number, i: number): Uint8Array {
  return sha256(concat(utf8('P01/v2/self-tag'), self, nf1, Uint8Array.of(j), Uint8Array.of(i))).slice(0, 16);
}
