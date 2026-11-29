/**
 * Output records (SPEC-DELTA 4.3): 1,344 bytes each, two per VJS, fresh at
 * every attempt. tag 16 | ML-KEM-768 ct 1,088 | X25519 eph 32 | body 208.
 * The KEM part of request, self and filler records is a real X-Wing
 * encapsulation to a throwaway key (random bytes are distinguishable from
 * ML-KEM ciphertexts, balance lane B6).
 */
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { concat, u64le } from '../../src/felt';
import { randomBytes, type Csprng } from '../../src/rng';
import { requestPad, requestTag, sliceRequest } from './notes';
import { claimPad, claimTag, selfPad, selfTag } from './keys';
import { RECORD_BYTES } from './constants';

export const TAG_BYTES = 16;
export const KEM_BYTES = 1_120;
export const BODY_BYTES = 208;

/** A real X-Wing encapsulation to a throwaway key (its key and secret are dropped). */
export function throwawayKem(rng: Csprng): Uint8Array {
  const seed = randomBytes(rng, 32);
  const { publicKey } = ml_kem768_x25519.keygen(seed);
  const { cipherText } = ml_kem768_x25519.encapsulate(publicKey, randomBytes(rng, 64));
  if (cipherText.length !== KEM_BYTES) throw new Error(`X-Wing ciphertext ${cipherText.length} bytes`);
  return cipherText;
}

export type RecordSpec =
  | { kind: 'filler' }
  | { kind: 'self-everlasting' }
  // decision 79: `v`, the change value, travels in the body under the self pad
  | { kind: 'self-recoverable'; self: Uint8Array; nf1: Uint8Array; j: number; i: number; v?: bigint }
  // `openAmount`: the amount under the request's pad; the payer writes it for every request, fixed amounts too (79)
  | { kind: 'request'; S: Uint8Array; nf1: Uint8Array; j: number; i: number; openAmount?: bigint }
  // restore-record 2026-10-15: a link payment in recoverable mode, its seed, value and expiry under the claim pad
  | { kind: 'claim-recoverable'; self: Uint8Array; nf1: Uint8Array; i: number; seed: Uint8Array; v: bigint; tExp: bigint };

export function buildRecord(spec: RecordSpec, rng: Csprng): Uint8Array {
  let tag: Uint8Array;
  let body = randomBytes(rng, BODY_BYTES);
  switch (spec.kind) {
    case 'filler':
    case 'self-everlasting':
      tag = randomBytes(rng, TAG_BYTES);
      break;
    case 'self-recoverable': {
      tag = selfTag(spec.self, spec.nf1, spec.j, spec.i);
      if (spec.v !== undefined) {
        const m = u64le(spec.v);
        const pad = selfPad(spec.self, spec.nf1, spec.j, spec.i);
        for (let k = 0; k < 8; k++) body[k] = m[k] ^ pad[k];
      }
      break;
    }
    case 'claim-recoverable': {
      if (spec.seed.length !== 16) throw new Error('claim seed size');
      tag = claimTag(spec.self, spec.nf1, spec.i);
      const m = concat(spec.seed, u64le(spec.v), u64le(spec.tExp));
      const pad = claimPad(spec.self, spec.nf1, spec.i);
      for (let k = 0; k < 32; k++) body[k] = m[k] ^ pad[k];
      break;
    }
    case 'request': {
      if (spec.i < 0 || spec.i > 2) throw new Error('a request serves at most three attempts');
      const q = sliceRequest(spec.S);
      tag = requestTag(q.tKey, spec.nf1, spec.j, spec.i);
      if (spec.openAmount !== undefined) {
        const m = u64le(spec.openAmount);
        // C3 2026-10-19: a pad of this payment's own (it mixes nf_1), never the raw pad_i of S that every payer shared
        const pad = requestPad(q.tKey, spec.nf1, spec.j, spec.i);
        for (let k = 0; k < 8; k++) body[k] = m[k] ^ pad[k];
      }
      break;
    }
  }
  const rec = concat(tag, throwawayKem(rng), body);
  if (rec.length !== RECORD_BYTES) throw new Error('record size');
  return rec;
}

/** Payee side: does record r (output j) belong to request S at some attempt i in {0,1,2}? Returns i. */
export function matchRequestRecord(rec: Uint8Array, S: Uint8Array, nf1: Uint8Array, j: number): number | null {
  const q = sliceRequest(S);
  for (let i = 0; i < 3; i++) {
    const t = requestTag(q.tKey, nf1, j, i);
    let eq = true;
    for (let k = 0; k < TAG_BYTES; k++) if (t[k] !== rec[k]) eq = false;
    if (eq) return i;
  }
  return null;
}

/** The change value carried by a self record (decision 79): its first 8 body bytes under the self pad. */
export function selfValueOf(rec: Uint8Array, self: Uint8Array, nf1: Uint8Array, j: number, i: number): bigint {
  const b = rec.slice(TAG_BYTES + KEM_BYTES, TAG_BYTES + KEM_BYTES + 8);
  const pad = selfPad(self, nf1, j, i);
  for (let k = 0; k < 8; k++) b[k] ^= pad[k];
  return new DataView(b.buffer).getBigUint64(0, true);
}

/** A claim record of this wallet at attempt i (restore-record): its seed, value and expiry, or null when the tag differs. */
export function claimOf(rec: Uint8Array, self: Uint8Array, nf1: Uint8Array, i: number): { seed: Uint8Array; v: bigint; tExp: bigint } | null {
  const t = claimTag(self, nf1, i);
  for (let k = 0; k < TAG_BYTES; k++) if (t[k] !== rec[k]) return null;
  const b = rec.slice(TAG_BYTES + KEM_BYTES, TAG_BYTES + KEM_BYTES + 32);
  const pad = claimPad(self, nf1, i);
  for (let k = 0; k < 32; k++) b[k] ^= pad[k];
  const dv = new DataView(b.buffer);
  return { seed: b.slice(0, 16), v: dv.getBigUint64(16, true), tExp: dv.getBigUint64(24, true) };
}

function amountUnder(rec: Uint8Array, pad: Uint8Array): bigint {
  const b = rec.slice(TAG_BYTES + KEM_BYTES, TAG_BYTES + KEM_BYTES + 8);
  for (let k = 0; k < 8; k++) b[k] ^= pad[k];
  return new DataView(b.buffer).getBigUint64(0, true);
}

/** Amount carried by a matched request record of output j at attempt i, under its own pad (C3, requestPad). */
export function openAmountOf(rec: Uint8Array, S: Uint8Array, nf1: Uint8Array, j: number, i: number): bigint {
  return amountUnder(rec, requestPad(sliceRequest(S).tKey, nf1, j, i));
}

/** The same amount as a payer before C3 (2026-10-19) wrote it: under the raw pad_i of S. */
export function legacyAmountOf(rec: Uint8Array, S: Uint8Array, i: number): bigint {
  return amountUnder(rec, sliceRequest(S).pads[i]);
}

/**
 * The amounts a matched request record may carry, its own pad first, then the raw pad of the records paid before C3.
 * The body alone cannot tell which: the payee keeps a candidate only if it rebuilds the landed commitment.
 */
export function requestAmounts(rec: Uint8Array, S: Uint8Array, nf1: Uint8Array, j: number, i: number): bigint[] {
  return [openAmountOf(rec, S, nf1, j, i), legacyAmountOf(rec, S, i)];
}
