/**
 * Notes, leaves, nullifiers (SPEC-DELTA 4.2, 4.4) and one-time requests (4.3).
 */
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, limbsCanonical, readU64le, u64le, utf8 } from '../../src/felt';
import type { NoteHashes } from './hashes';
import { randomBytes, randomCanonicalLimbs, randomFelts, type Csprng } from '../../src/rng';
import { feltsToBytes } from '../../src/felt';

export const ZERO32 = new Uint8Array(32);
export const ZERO64 = new Uint8Array(64);

export type NoteState = 'pending' | 'maturing' | 'ready' | 'spent';

/** A note the wallet owns (okind 0, Styx key). */
export interface OwnNote {
  id: string;
  v: bigint;
  a: bigint;
  /** 0: created by a VJS, 1: deposit */
  kind: 0 | 1;
  okind: 0 | 1 | 2;
  d: bigint;
  /** owner blind, 12 felts (96 bytes) */
  beta: Uint8Array;
  rho: Uint8Array;
  psi: Uint8Array;
  r: Uint8Array;
  /** s = r for a VJS note, 0^8 for a deposit note */
  s: Uint8Array;
  /** commitment (leaf) once known */
  cm?: Uint8Array;
  /** position in its tree, its tree g and the era, once flushed */
  idx?: number;
  g?: bigint;
  era?: bigint;
  /** unix seconds at landing (deposit or VJS) */
  landedAt?: number;
  state: NoteState;
  /** okind 2 (a monthly envelope): its terms; the spender proves o_S (take-back, rb 0) or o_M (draw, rb 1) with its own d and beta */
  env?: { oS: Uint8Array; oM: Uint8Array; tDue: bigint };
  /** okind 1 (an address-bound claim note, SD 4.5): pk_B (32 bytes), the payer's refund owner o_ref, t_exp (slot); the payee claims (rb 0, PK = pk_B, t_hi < t_exp), the payer refunds (rb 1, t_lo >= t_exp) with its own d_ref and beta_ref as d and beta */
  claim?: { pkB: Uint8Array; oRef: Uint8Array; tExp: bigint };
  /** deposit door address (one-time) when a deposit */
  depositAddress?: string;
}

export function freshNoteSecrets(rng: Csprng): { beta: Uint8Array; psi: Uint8Array; r: Uint8Array } {
  return {
    beta: feltsToBytes(randomFelts(rng, 12)),
    psi: feltsToBytes(randomFelts(rng, 8)),
    r: feltsToBytes(randomFelts(rng, 8)),
  };
}

/** Deposit X (4.4): X = S_261(o || psi || r), o = S_258(nk || d || beta). */
export function depositX(h: NoteHashes, nk: Uint8Array, d: bigint, beta: Uint8Array, psi: Uint8Array, r: Uint8Array): { o: Uint8Array; x: Uint8Array } {
  const o = h.owner(nk, d, beta);
  return { o, x: h.noteX(o, psi, r) };
}

/** Deposit leaf L = S_262(D || a || 1 || (seq,0,0,0) || X || 0^8). */
export function depositLeaf(h: NoteHashes, door: bigint, a: bigint, seq: bigint, x: Uint8Array): Uint8Array {
  const rho = concat(u64le(seq), new Uint8Array(24));
  return h.leaf(door, a, 1n, rho, x, ZERO64);
}

/** Leaf of an own note (recomputed for verification). */
export function noteLeaf(h: NoteHashes, nk: Uint8Array, n: OwnNote): Uint8Array {
  const o = h.owner(nk, n.d, n.beta);
  const x = h.noteX(o, n.psi, n.r);
  const tag = n.kind === 1 ? 1n : 2n * BigInt(n.okind);
  return h.leaf(n.v, n.a, tag, n.rho, x, n.s);
}

export function noteNullifier(h: NoteHashes, nk: Uint8Array, n: OwnNote): Uint8Array {
  if (n.idx === undefined || n.g === undefined || n.era === undefined) throw new Error('note not flushed yet');
  return h.nullifier(nk, n.beta, n.rho, n.psi, BigInt(n.idx), n.g, n.era);
}

/* ---------------- one-time requests (4.3) ---------------- */

export const REQUEST_SECRET_BYTES = 184;
export const REQUEST_RAW_BYTES = 233;
/** Envelope requests carry version 2 (review F7, 2026-11-30): the classic wallet reads version 1 only. Version 1, the
 *  byte both runtimes wrote before, is still read. */
export const REQUEST_VERSION = 2;
export const LEGACY_REQUEST_VERSION = 1;

export interface RequestSecret {
  /** S = t_key (32) || pad_0 (8) || pad_1 (8) || pad_2 (8) || psi (64) || r (64); the raw pads only reopen records paid before C3 (requestPad) */
  S: Uint8Array;
}

export function sliceRequest(S: Uint8Array) {
  if (S.length !== REQUEST_SECRET_BYTES) throw new Error('request secret: 184 bytes');
  return {
    tKey: S.subarray(0, 32),
    pads: [S.subarray(32, 40), S.subarray(40, 48), S.subarray(48, 56)],
    psi: S.subarray(56, 120),
    r: S.subarray(120, 184),
  };
}

/** A fresh request secret: 184 CSPRNG bytes, psi and r limbs redrawn until below p. No hash between S and the note secrets. */
export function freshRequestSecret(rng: Csprng): Uint8Array {
  return concat(randomBytes(rng, 56), randomCanonicalLimbs(rng, 16));
}

export interface RequestCode {
  version: number;
  o: Uint8Array;
  S: Uint8Array;
  /** 0 = open amount */
  amount: bigint;
  /** expiry, unix seconds */
  expiry: bigint;
}

export function encodeRequest(q: RequestCode): string {
  const raw = concat(Uint8Array.of(q.version), q.o, q.S, u64le(q.amount), u64le(q.expiry));
  if (raw.length !== REQUEST_RAW_BYTES) throw new Error('request: 233 bytes');
  return base64url(raw);
}

export function decodeRequest(text: string): RequestCode {
  const raw = fromBase64url(text.trim());
  if (raw.length !== REQUEST_RAW_BYTES) throw new Error('not a Styx request');
  if (raw[0] !== REQUEST_VERSION && raw[0] !== LEGACY_REQUEST_VERSION) throw new Error('request version');
  const S = raw.slice(33, 217);
  if (!limbsCanonical(S.subarray(56))) throw new Error('request secret not canonical');
  return { version: raw[0], o: raw.slice(1, 33), S, amount: readU64le(raw, 217), expiry: readU64le(raw, 225) };
}

/** Request tag of output j at attempt i: SHA-256("P01/v2/req-tag" || t_key || nf_1 || u8(j) || u8(i))[0..16]. */
export function requestTag(tKey: Uint8Array, nf1: Uint8Array, j: number, i: number): Uint8Array {
  return sha256(concat(utf8('P01/v2/req-tag'), tKey, nf1, Uint8Array.of(j), Uint8Array.of(i))).slice(0, 16);
}

/**
 * C3 (plan review 2026-10-19): the pad of the amount in a request record of output j at attempt i, the first 8 bytes
 * of HKDF-SHA256(ikm t_key, salt "P01/v2/req-pad", info nf_1 || u8(j) || u8(i)). It mixes nf_1 as the tag does: the raw
 * pad_i of S it replaces was the same for every payer of one request, so two payments at attempt 0 shared a body head
 * (a fixed amount) or XORed to v_a XOR v_b, a public link to one payee.
 */
export function requestPad(tKey: Uint8Array, nf1: Uint8Array, j: number, i: number): Uint8Array {
  return hkdf(sha256, tKey, utf8('P01/v2/req-pad'), concat(nf1, Uint8Array.of(j), Uint8Array.of(i)), 8);
}

export function base64url(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(t: string): Uint8Array {
  const s = t.replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
