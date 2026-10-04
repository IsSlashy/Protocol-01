/**
 * Goldilocks field elements as the wasm codec encodes them: one u64
 * little-endian limb per felt, a digest is 4 limbs (32 bytes). Decoders refuse
 * a non-canonical limb.
 */
import { expand } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const P = 0xffff_ffff_0000_0001n;

export type Felts = bigint[];

export function u64le(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt.asUintN(64, v), true);
  return out;
}

export function u32le(v: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, v >>> 0, true);
  return out;
}

export function readU64le(b: Uint8Array, off = 0): bigint {
  return new DataView(b.buffer, b.byteOffset, b.byteLength).getBigUint64(off, true);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

export function feltsToBytes(f: readonly bigint[]): Uint8Array {
  const out = new Uint8Array(8 * f.length);
  const dv = new DataView(out.buffer);
  f.forEach((x, i) => {
    if (x < 0n || x >= P) throw new Error(`felt ${i} not canonical`);
    dv.setBigUint64(8 * i, x, true);
  });
  return out;
}

export function bytesToFelts(b: Uint8Array): Felts {
  if (b.length % 8 !== 0) throw new Error(`felt bytes: length ${b.length} is not a multiple of 8`);
  const out: Felts = [];
  for (let i = 0; i < b.length; i += 8) {
    const x = readU64le(b, i);
    if (x >= P) throw new Error(`felt ${i / 8} not canonical`);
    out.push(x);
  }
  return out;
}

/** True when every 8-byte limb of b is below p. */
export function limbsCanonical(b: Uint8Array): boolean {
  if (b.length % 8 !== 0) return false;
  for (let i = 0; i < b.length; i += 8) if (readU64le(b, i) >= P) return false;
  return true;
}

/**
 * FeltsFrom (SPEC-DELTA 4.1): HKDF-Expand blocks read as 8-byte limbs,
 * rejection sampling below p. Recoverable mode only.
 */
export function feltsFrom(prk: Uint8Array, n: number, info: Uint8Array = new Uint8Array(0)): Felts {
  const out: Felts = [];
  let round = 0;
  while (out.length < n) {
    const need = 8 * (n - out.length) + 64;
    const block = expand(sha256, prk, concat(info, u32le(round)), need);
    for (let i = 0; i + 8 <= block.length && out.length < n; i += 8) {
      const x = readU64le(block, i);
      if (x < P) out.push(x);
    }
    round += 1;
  }
  return out;
}

export function eqBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

export function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export function fromHex(h: string): Uint8Array {
  if (h.length % 2) throw new Error('hex: odd length');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}
