/**
 * WP10c (founder point 47b): an anonymous, stateless, body-bound, adaptive proof of work in front of every v2 relayer
 * POST. Browser-safe (the solver runs in a Web Worker; the gate runs on the Railway worker and on the Vercel routes).
 *
 * - No identity: the challenge of a time bucket is HMAC(server secret, bucket), the SAME for every client of that
 *   bucket; the GET that serves it carries nothing and answers the same bytes to everyone.
 * - Body-bound: the solution hashes the challenge, the SHA-256 of the exact request body and a nonce; it is valid for
 *   that body only. A solution seen once is refused again while its bucket is accepted (dedupe in memory).
 * - Checked before any expensive work (before the parse, the STARK verification and any RPC).
 * - Adaptive: the required leading zero bits grow with the global load (the queue and the request rate).
 * - Honest limit: proof of work makes spam costly, not impossible; heavy compute can slow honest users through the
 *   difficulty, never cost SOL.
 */
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { platformCsprng, type Csprng } from '../../src/rng';

export const POW_HEADER = 'x-styx-pow';
export const POW_PATH = '/api/v2/pow';

export interface PowChallenge { bucket: string; challenge: string; bits: number; bucketMs: number }

const te = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));

/** leading zero bits of a digest */
export function zeroBits(d: Uint8Array): number {
  let n = 0;
  for (const b of d) { if (b === 0) { n += 8; continue; } return n + Math.clz32(b) - 24; }
  return n;
}

/** the first 64-byte block: challenge || SHA-256(body); the nonce is the only per-attempt input */
function prefix(challenge: Uint8Array, body: Uint8Array) {
  return sha256.create().update(challenge).update(sha256(body));
}

export function powDigest(challenge: Uint8Array, body: Uint8Array, nonce: Uint8Array): Uint8Array {
  return prefix(challenge, body).update(nonce).digest();
}

/**
 * The next nonce: the 8 bytes read as one big-endian 64-bit counter, plus one, wrapping at 2^64 (the low half carries
 * into the high half). privacy-2026-11 fix 1.
 */
export function nextNonce(dv: DataView): void {
  const lo = (dv.getUint32(4) + 1) >>> 0;
  dv.setUint32(4, lo);
  if (lo === 0) dv.setUint32(0, (dv.getUint32(0) + 1) >>> 0);
}

/**
 * Solve: the header value "<bucket>.<nonce hex>" for this body. Synchronous; run it in a Web Worker in a browser.
 * privacy-2026-11 fix 1 (plan review N1): the nonce starts at 8 bytes from the CSPRNG and counts from there, wrapping,
 * so the solution sent is uniform whatever the number of tries; the count (`iters`) stays on this device. It counted
 * from 0, which told the site the try count and, with the GET-to-POST delay, the device's hash rate.
 */
export function solvePow(ch: PowChallenge, body: Uint8Array, o: { maxIters?: number; rng?: Csprng } = {}): { header: string; iters: number } {
  const base = prefix(unhex(ch.challenge), body);
  const nonce = new Uint8Array(8);
  (o.rng ?? platformCsprng).fill(nonce);
  const dv = new DataView(nonce.buffer);
  const max = o.maxIters ?? 2 ** 32;
  for (let i = 0; i < max; i++, nextNonce(dv)) {
    if (zeroBits(base.clone().update(nonce).digest()) >= ch.bits) return { header: `${ch.bucket}.${hex(nonce)}`, iters: i + 1 };
  }
  throw new Error('pow: no solution');
}

export interface PowGateConfig {
  /** at least 32 bytes; the same on the worker and on the Vercel routes */
  secret: Uint8Array;
  bucketMs?: number;
  baseBits?: number;
  maxBits?: number;
  /** global load in [0, +inf): 0 idle, 1 at capacity (the queue full or the request rate at its target) */
  load?: () => number;
  /** POSTs per minute that count as load 1 (default 120) */
  ratePerMinute?: number;
  now?: () => number;
}

export type PowRefusal = 'pow-missing' | 'pow-malformed' | 'pow-stale' | 'pow-weak' | 'pow-reused';

export interface PowGate {
  challenge(): PowChallenge;
  /** null = accepted (and recorded as seen); a reason = refused, with no other work done */
  check(header: string | null | undefined, body: Uint8Array): PowRefusal | null;
  bits(): number;
}

export function createPowGate(c: PowGateConfig): PowGate {
  if (c.secret.length < 32) throw new Error('pow secret: at least 32 bytes');
  const now = c.now ?? (() => Date.now());
  const bucketMs = c.bucketMs ?? 120_000;
  const base = c.baseBits ?? 16;
  const max = c.maxBits ?? 20;
  const target = c.ratePerMinute ?? 120;
  const seen = new Map<bigint, Set<string>>();
  const minute: number[] = [];
  const keyOf = (b: bigint) => hmac(sha256, c.secret, te.encode(`styx-pow-v1:${b}`));
  const cur = () => BigInt(Math.floor(now() / bucketMs));
  function rate(): number {
    const t = now();
    while (minute.length && minute[0] <= t - 60_000) minute.shift();
    return minute.length / target;
  }
  function bits(): number {
    const load = Math.max(c.load?.() ?? 0, rate());
    return Math.min(max, base + Math.floor(4 * Math.max(0, load)));
  }
  return {
    bits,
    challenge() { const b = cur(); return { bucket: b.toString(), challenge: hex(keyOf(b)), bits: bits(), bucketMs }; },
    check(h, body) {
      if (!h) return 'pow-missing';
      const m = /^(\d{1,15})\.([0-9a-f]{16})$/.exec(h);
      if (!m) return 'pow-malformed';
      const b = BigInt(m[1]); const k = cur();
      if (b !== k && b !== k - 1n) return 'pow-stale';
      const d = powDigest(keyOf(b), body, unhex(m[2]));
      if (zeroBits(d) < bits()) return 'pow-weak';
      for (const old of seen.keys()) if (old < k - 1n) seen.delete(old);
      const s = seen.get(b) ?? new Set<string>();
      const id = hex(d);
      if (s.has(id)) return 'pow-reused';
      s.add(id); seen.set(b, s);
      minute.push(now());
      return null;
    },
  };
}

/** the gate from the environment (P01_V2_POW_SECRET, 64 hex), or null when it is not configured */
export function powSecretFromHex(h: string | undefined): Uint8Array | null {
  const s = h?.trim();
  return s && /^[0-9a-f]{64,}$/i.test(s) ? unhex(s.toLowerCase()) : null;
}
