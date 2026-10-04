// Subscription secrets (SPEC-DELTA-SUBSCRIPTIONS 1.1 and 1.10): fresh CSPRNG secrets in
// everlasting mode, or the recoverable derivation bound to the merchant (m_M) and to the
// creation counter c.
import { hkdf } from '@noble/hashes/hkdf.js';
import { concat, randomBytes, sha256, u32le, u64le, utf8ToBytes } from './codec';
import { P2_P } from './p2constants';
import type { D4, Felt } from './p2';

const hk = (ms: Uint8Array, info: Uint8Array, len: number): Uint8Array => hkdf(sha256, ms, new Uint8Array(0), info, len);

/** FeltsFrom (SPEC-DELTA 4.1): HKDF-Expand blocks as 8-byte LE limbs, rejection below p */
export function feltsFrom(prk: Uint8Array, n: number): Felt[] {
  const out: Felt[] = [];
  for (let round = 0; out.length < n; round++) {
    const block = hkdf(sha256, prk, new Uint8Array(0), u32le(round), 8 * (n - out.length) + 64);
    const dv = new DataView(block.buffer, block.byteOffset, block.byteLength);
    for (let i = 0; i + 8 <= block.length && out.length < n; i += 8) {
      const x = dv.getBigUint64(i, true);
      if (x < P2_P) out.push(x);
    }
  }
  return out;
}

/** a uniform felt from the CSPRNG (rejection below p) */
export function randomFelts(n: number): Felt[] {
  const out: Felt[] = [];
  while (out.length < n) {
    const b = randomBytes(8);
    const x = new DataView(b.buffer).getBigUint64(0, true);
    if (x < P2_P) out.push(x);
  }
  return out;
}

export interface SubSecrets {
  sid: Uint8Array;
  K: Uint8Array;
  a_r: Uint8Array;
  s_c: Uint8Array;
  g_c: number;
}

export interface EnvSecrets {
  d_S: Felt;
  beta_S: Felt[];
  psi: Felt[];
  r: Felt[];
}

export const merchantInput = (receiptPk: Uint8Array, merchantId: string): Uint8Array =>
  sha256(concat(receiptPk, utf8ToBytes(merchantId)));

export function freshSubSecrets(): SubSecrets {
  return { sid: randomBytes(32), K: randomBytes(16), a_r: randomBytes(32), s_c: randomBytes(32), g_c: 0 };
}

export function freshEnvSecrets(): EnvSecrets {
  const b = randomBytes(4);
  const d_S = BigInt(new DataView(b.buffer).getUint32(0, true));
  const f = randomFelts(28);
  return { d_S, beta_S: f.slice(0, 12), psi: f.slice(12, 20), r: f.slice(20, 28) };
}

/** recoverable mode: sid_(M,i), K, a_r, s_c from ms and m_M */
export function recoverableSubSecrets(ms: Uint8Array, mM: Uint8Array, i: bigint, rK = 0, rAr = 0, gc = 0): SubSecrets {
  const sid = hk(ms, concat(utf8ToBytes('P01/v2/sub'), mM, u64le(i)), 32);
  return {
    sid,
    K: hk(ms, concat(utf8ToBytes('P01/v2/license'), sid, u32le(rK)), 32).slice(0, 16),
    a_r: hk(ms, concat(utf8ToBytes('P01/v2/sub-api'), sid, u32le(rAr)), 32),
    s_c: hk(ms, concat(utf8ToBytes('P01/v2/sub-ctl'), sid, u32le(gc)), 32),
    g_c: gc,
  };
}

/** recoverable mode: an envelope's d_S (4 bytes) and 28 felts, c = envelopes created before for (run, m) */
export function recoverableEnvSecrets(ms: Uint8Array, sid: Uint8Array, run: number, m: number, c: number): EnvSecrets {
  const block = hk(ms, concat(utf8ToBytes('P01/v2/env'), sid, u32le(run), u32le(m), u32le(c)), 36);
  const d_S = BigInt(new DataView(block.buffer, block.byteOffset).getUint32(0, true));
  const f = feltsFrom(block.slice(4), 28);
  return { d_S, beta_S: f.slice(0, 12), psi: f.slice(12, 20), r: f.slice(20, 28) };
}

export const feltKey = (x: D4 | Felt[]): string => x.map((v) => v.toString(16)).join('.');
