/**
 * C3 (plan review 2026-10-19, protocol 2.4): a payment to a request wrote its amount under pads[i], a raw 8-byte slice
 * of the request secret S, i being the payer's attempt index on that request. Two payers of one shared request both
 * use i = 0, so their record bodies began with the same 8 bytes (a fixed amount) or XORed to v_a XOR v_b: anyone
 * sorting the public bodies linked the payments to one payee (the commitments differ, cm_j includes nf_j). The pad is
 * now the first 8 bytes of HKDF-SHA256(ikm t_key, salt "P01/v2/req-pad", info nf_1 || u8(j) || u8(i)); the tag is
 * unchanged. The payee reads the new pad first, then the raw pad of the records paid before, and keeps an amount only
 * if it rebuilds the landed commitment.
 */
import { describe, expect, it } from 'vitest';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { buildRecord, KEM_BYTES, TAG_BYTES } from '../src/records.js';
import { freshNoteSecrets, freshRequestSecret, sliceRequest } from '../src/notes.js';
import { betaI, deriveKeys, newMasterSecret, reqI } from '../src/keys.js';
import { concat, toHex, u64le, utf8 } from '../src/felt.js';
import { platformCsprng, randomBytes, randomCanonicalLimbs } from '../src/rng.js';
import { scanEvents, type RecoverScan } from '../src/wallet/scan.js';
import type { SyncedEvent } from '../src/sync.js';
import { h, makeWallet } from './fixture.js';

const rng = platformCsprng;
const rb = (n: number) => randomBytes(rng, n);
const BODY = TAG_BYTES + KEM_BYTES;
const head = (rec: Uint8Array) => rec.slice(BODY, BODY + 8);
const xor8 = (a: Uint8Array, b: Uint8Array) => a.map((x, k) => x ^ b[k]);
const asU64 = (b: Uint8Array) => new DataView(b.slice().buffer).getBigUint64(0, true);
/** a nullifier as the chain logs it: 4 canonical limbs */
const nf = () => randomCanonicalLimbs(rng, 4);

/** the spec of the new pad, written here apart from the code under test */
const specPad = (S: Uint8Array, nf1: Uint8Array, j: number, i: number) =>
  hkdf(sha256, S.subarray(0, 32), utf8('P01/v2/req-pad'), concat(nf1, Uint8Array.of(j), Uint8Array.of(i)), 8);

/** a request record as 152598c2 wrote it: the amount under pads[i], the raw bytes 32 + 8i of S */
function legacyRecord(S: Uint8Array, nf1: Uint8Array, j: number, i: number, v: bigint): Uint8Array {
  const rec = buildRecord({ kind: 'request', S, nf1, j, i }, rng);
  const m = u64le(v);
  const pad = sliceRequest(S).pads[i];
  for (let k = 0; k < 8; k++) rec[BODY + k] = m[k] ^ pad[k];
  return rec;
}

/** a record whose head carries `v` under the spec pad (what a payer running the fixed code writes) */
function specRecord(S: Uint8Array, nf1: Uint8Array, j: number, i: number, v: bigint): Uint8Array {
  const rec = buildRecord({ kind: 'request', S, nf1, j, i }, rng);
  const m = u64le(v);
  const pad = specPad(S, nf1, j, i);
  for (let k = 0; k < 8; k++) rec[BODY + k] = m[k] ^ pad[k];
  return rec;
}

describe('C3: two payments to one request share no pad', () => {
  it('a fixed amount paid by many payers at attempt 0: no two bodies begin with the same 8 bytes, and no XOR of two heads is a small number', () => {
    const S = freshRequestSecret(rng);
    const v = 200_000_000n;
    for (const i of [0, 1, 2]) {
      const heads = Array.from({ length: 40 }, () => head(buildRecord({ kind: 'request', S, nf1: nf(), j: 0, i, openAmount: v }, rng)));
      expect(new Set(heads.map(toHex)).size, `attempt ${i}`).toBe(heads.length);
      // amounts are below 2^40 lamports (about 1,100 SOL): an XOR of two heads under one pad would be one
      for (let a = 0; a < heads.length; a++) for (let b = a + 1; b < heads.length; b++) expect(asU64(xor8(heads[a], heads[b])) >= 1n << 40n).toBe(true);
    }
  });

  it('two open amounts paid to one request: the XOR of the heads is not v_a XOR v_b', () => {
    const S = freshRequestSecret(rng);
    for (let n = 0; n < 50; n++) {
      const va = 1_000_000n + BigInt(n) * 7_777n;
      const vb = 300_000_000n + BigInt(n);
      const a = buildRecord({ kind: 'request', S, nf1: nf(), j: 0, i: 0, openAmount: va }, rng);
      const b = buildRecord({ kind: 'request', S, nf1: nf(), j: 0, i: 0, openAmount: vb }, rng);
      expect(toHex(xor8(head(a), head(b)))).not.toBe(toHex(xor8(u64le(va), u64le(vb))));
      expect(asU64(xor8(head(a), head(b))) >= 1n << 40n).toBe(true);
    }
  });

  it('the head is the amount under HKDF-SHA256(t_key, salt "P01/v2/req-pad", nf_1 || u8(j) || u8(i)), never under a slice of S', () => {
    const S = freshRequestSecret(rng);
    for (const [j, i] of [[0, 0], [0, 1], [0, 2], [1, 0], [1, 2]] as const) {
      const nf1 = nf();
      const v = 123_456_789n + BigInt(10 * j + i);
      const rec = buildRecord({ kind: 'request', S, nf1, j, i, openAmount: v }, rng);
      expect(toHex(xor8(head(rec), specPad(S, nf1, j, i)))).toBe(toHex(u64le(v)));
      // no window of S (the raw pads included) is the pad
      const p = toHex(xor8(head(rec), u64le(v)));
      for (let o = 0; o + 8 <= S.length; o++) expect(toHex(S.subarray(o, o + 8))).not.toBe(p);
    }
  });
});

/** the payee's side: one landed VJS whose output 0 pays request S, scanned against the vault or the words */
function landing(rec0: Uint8Array, cm0: Uint8Array, nf1: Uint8Array): SyncedEvent {
  return {
    kind: 'vjs',
    log: { kind: 'vjs', g: 0, nf1, nf2: nf(), cm1: cm0, cm2: nf(), outTree: 0, idx1: 4, idx2: 5, seq1: 0n, seq2: 0n, recordsHash: rb(32), nfNextIndexBefore: 0n },
    meta: { slot: 1_000n, unixTs: 1_760_000_000, feePayer: rb(32), recipient: new Uint8Array(32), vOut: 0n, records: [rec0, buildRecord({ kind: 'filler' }, rng)] },
  };
}

function payee() {
  const W = makeWallet('recoverable');
  const nk = h.nk(W.keys.sk);
  /** the commitment of a payment of v to request S whose owner blind is beta */
  const cmOf = (S: Uint8Array, beta: Uint8Array, v: bigint, nf1: Uint8Array) => {
    const q = sliceRequest(S);
    return h.leaf(v, 0n, 0n, nf1, h.noteX(h.owner(nk, 0n, beta), q.psi, q.r), q.r);
  };
  /** a request kept in the vault, as createRequest writes it */
  const vaultRequest = async (amount: bigint) => {
    const S = freshRequestSecret(rng);
    const { beta } = freshNoteSecrets(rng);
    const id = `req:${toHex(rb(8))}`;
    await W.vault.writePending([{ id, type: 'request', value: amount.toString(), clear: { kind: 'until-paid' }, data: { S: toHex(S), beta: toHex(beta), o: toHex(h.owner(nk, 0n, beta)), amount: amount.toString() } }]);
    await W.vault.confirm(id);
    return { id, S, beta };
  };
  const received = () => W.vault.all().filter((e) => e.type === 'note' && e.data.received === '1').map((e) => `${e.data.cm}:${e.data.v}`).sort();
  return { W, nk, cmOf, vaultRequest, received };
}

describe('C3: the payee finds payments made under either pad', () => {
  it('a request in the vault (open amount): a record of the fixed code and a record paid by 152598c2 both open, with their amounts', async () => {
    const P = payee();
    const fresh = await P.vaultRequest(0n);
    const old = await P.vaultRequest(0n);
    const nfA = nf();
    const nfB = nf();
    const cmA = P.cmOf(fresh.S, fresh.beta, 310_000_000n, nfA);
    const cmB = P.cmOf(old.S, old.beta, 270_000_000n, nfB);
    const hits = await scanEvents(h, P.nk, P.W.vault, [
      landing(specRecord(fresh.S, nfA, 0, 0, 310_000_000n), cmA, nfA),
      landing(legacyRecord(old.S, nfB, 0, 0, 270_000_000n), cmB, nfB),
    ], 0n);
    expect(hits.map((x) => x.v).sort()).toEqual([270_000_000n, 310_000_000n]);
    expect(P.received()).toEqual([`${toHex(cmA)}:310000000`, `${toHex(cmB)}:270000000`].sort());
    expect(P.W.vault.get(fresh.id)?.data.paid).toBe('1');
    expect(P.W.vault.get(old.id)?.data.paid).toBe('1');
  });

  it('the words alone (recoverable restore): a payment of the fixed code and one paid by 152598c2, at attempts 0 and 2, are both found', async () => {
    const P = payee();
    const ms = P.W.keys.ms;
    const reqs: RecoverScan['requests'] = [0n, 1n, 2n, 3n].map((i) => { const beta = betaI(ms, i); return { i, S: reqI(ms, i), beta, o: h.owner(P.nk, 0n, beta) }; });
    const nfA = nf();
    const nfB = nf();
    const cmA = P.cmOf(reqs[1].S, reqs[1].beta, 150_000_000n, nfA);
    const cmB = P.cmOf(reqs[3].S, reqs[3].beta, 200_000_000n, nfB);
    const hits = await scanEvents(h, P.nk, P.W.vault, [
      landing(specRecord(reqs[1].S, nfA, 0, 2, 150_000_000n), cmA, nfA),
      landing(legacyRecord(reqs[3].S, nfB, 0, 0, 200_000_000n), cmB, nfB),
    ], 0n, undefined, { deposits: new Map(), requests: reqs, self: deriveKeys(newMasterSecret(rng)).self });
    expect(hits.map((x) => [x.v, x.index])).toEqual([[150_000_000n, 1n], [200_000_000n, 3n]]);
    expect(P.received()).toEqual([`${toHex(cmA)}:150000000`, `${toHex(cmB)}:200000000`].sort());
  });

  it('a wrong amount is refused by the commitment check, under either pad, from the vault and from the words', async () => {
    const P = payee();
    const open = await P.vaultRequest(0n);
    const ms = P.W.keys.ms;
    const beta0 = betaI(ms, 0n);
    const words: RecoverScan = { deposits: new Map(), requests: [{ i: 0n, S: reqI(ms, 0n), beta: beta0, o: h.owner(P.nk, 0n, beta0) }] };
    const events: SyncedEvent[] = [];
    for (const [S, beta] of [[open.S, open.beta], [words.requests[0].S, beta0]] as const) {
      for (const build of [specRecord, legacyRecord]) {
        const nf1 = nf();
        // the body says 400,000,001 lamports, the landed note holds 400,000,000
        events.push(landing(build(S, nf1, 0, 0, 400_000_001n), P.cmOf(S, beta, 400_000_000n, nf1), nf1));
      }
    }
    // and a body whose amount is no field element at all (at or above the modulus): skipped, the scan goes on
    const nfX = nf();
    events.push(landing(specRecord(open.S, nfX, 0, 0, (1n << 64n) - 1n), P.cmOf(open.S, open.beta, 5_000_000n, nfX), nfX));
    const hits = await scanEvents(h, P.nk, P.W.vault, events, 0n, undefined, words);
    expect(hits).toEqual([]);
    expect(P.received()).toEqual([]);
    expect(P.W.vault.get(open.id)?.data.paid).toBeUndefined();
  });

  it('a fixed-amount request in the vault is credited its own amount, whichever pad the body used, and with no amount in the body (paid before decision 79)', async () => {
    const P = payee();
    const fixed = await P.vaultRequest(200_000_000n);
    const before79 = await P.vaultRequest(70_000_000n);
    const nf1 = nf();
    const nf2 = nf();
    const cm = P.cmOf(fixed.S, fixed.beta, 200_000_000n, nf1);
    const cm2 = P.cmOf(before79.S, before79.beta, 70_000_000n, nf2);
    const hits = await scanEvents(h, P.nk, P.W.vault, [
      landing(legacyRecord(fixed.S, nf1, 0, 1, 200_000_000n), cm, nf1),
      landing(buildRecord({ kind: 'request', S: before79.S, nf1: nf2, j: 0, i: 0 }, rng), cm2, nf2),
    ], 0n);
    expect(hits.map((x) => x.v)).toEqual([200_000_000n, 70_000_000n]);
  });
  it('a fixed-amount request whose record matches but whose landed note holds another amount credits nothing (verify 2026-10-19, mutant P01)', async () => {
    const P = payee();
    const fixed = await P.vaultRequest(200_000_000n);
    const nf1 = nf();
    // the tag names this request and the body says its 200,000,000 lamports; the note that landed holds 150,000,000
    const hits = await scanEvents(h, P.nk, P.W.vault, [landing(specRecord(fixed.S, nf1, 0, 0, 200_000_000n), P.cmOf(fixed.S, fixed.beta, 150_000_000n, nf1), nf1)], 0n);
    expect(hits).toEqual([]);
    expect(P.received()).toEqual([]);
    expect(P.W.vault.get(fixed.id)?.data.paid).toBeUndefined();
  });
});
