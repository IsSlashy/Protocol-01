/**
 * Review F7 (2026-11-30): what the envelope wallet hands out names its pool in its first byte. Styx addresses and
 * requests carry version 2, claim links format 3; the classic wallet (../../src) reads only the old bytes (version 1,
 * format 2), so it refuses an envelope payment instead of opening it on the wrong pool. The old bytes, which the
 * envelope wallet wrote until 2026-11-30, still open in the envelope wallet: links already shared keep working.
 * Fails on master 472113ff, where both wallets wrote the same bytes.
 */
import { describe, expect, it } from 'vitest';
import { platformCsprng } from '../../src/rng';
import { decodeStatic as classicDecodeStatic } from '../../src/staticAddr';
import { decodeRequest as classicDecodeRequest } from '../../src/notes';
import { decodeClaimLink as classicDecodeClaimLink } from '../../src/claim';
import { decodeStatic, encodeStatic, LEGACY_STATIC_VERSION, STATIC_PK_BYTES, STATIC_VERSION } from '../src/staticAddr';
import { decodeRequest, encodeRequest, freshRequestSecret, LEGACY_REQUEST_VERSION, REQUEST_VERSION } from '../src/notes';
import { decodeClaimLink, encodeClaimLink, LEGACY_LINK_FORMAT, LINK_FORMAT } from '../src/claim';
import { world } from './world';

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const raw = (text: string) => new Uint8Array(Buffer.from(text, 'base64url'));
/** The same text with another first byte. */
const withByte = (text: string, byte: number) => { const b = raw(text); b[0] = byte; return b64(b); };
const fill = (n: number, v: number) => new Uint8Array(n).fill(v);

describe('the pool byte of what the envelope wallet hands out (F7)', () => {
  it('a Styx address: written as version 2, read as 2 or 1 here, refused by the classic wallet', () => {
    expect([STATIC_VERSION, LEGACY_STATIC_VERSION]).toEqual([2, 1]);
    const text = encodeStatic({ d: 7, o: fill(32, 3), pk: fill(STATIC_PK_BYTES, 5) });
    expect(raw(text)[0]).toBe(2);
    expect(decodeStatic(text).d).toBe(7);
    expect(() => classicDecodeStatic(text)).toThrow(/static address/);
    const legacy = withByte(text, 1);
    expect(decodeStatic(legacy).d).toBe(7);
    expect(classicDecodeStatic(legacy).d).toBe(7);
    for (const bad of [0, 3, 255]) expect(() => decodeStatic(withByte(text, bad))).toThrow(/static address/);
  });

  it('a request: written as version 2, read as 2 or 1 here, refused by the classic wallet', () => {
    expect([REQUEST_VERSION, LEGACY_REQUEST_VERSION]).toEqual([2, 1]);
    const q = { version: REQUEST_VERSION, o: fill(32, 9), S: freshRequestSecret(platformCsprng), amount: 1_000_650_000n, expiry: 0n };
    const text = encodeRequest(q);
    expect(raw(text)[0]).toBe(2);
    expect(decodeRequest(text)).toMatchObject({ version: 2, amount: q.amount });
    expect(() => classicDecodeRequest(text)).toThrow(/request version/);
    const legacy = withByte(text, 1);
    expect(decodeRequest(legacy)).toMatchObject({ version: 1, amount: q.amount });
    expect(classicDecodeRequest(legacy).amount).toBe(q.amount);
    for (const bad of [0, 3]) expect(() => decodeRequest(withByte(text, bad))).toThrow(/request version/);
  });

  it('a claim link: written as format 3, read as 3 or 2 here, refused by the classic wallet', () => {
    expect([LINK_FORMAT, LEGACY_LINK_FORMAT]).toEqual([3, 2]);
    const link = { v: 1_000_650_000n, psi: fill(64, 1), r: fill(64, 2), oRef: fill(32, 3), tExp: 9_000n, key: fill(32, 4), cm: fill(32, 5), rho: fill(32, 6) };
    const text = encodeClaimLink(link);
    const body = (t: string) => t.slice('styx-claim:'.length);
    const relink = (byte: number) => `styx-claim:${withByte(body(text), byte)}`;
    expect(raw(body(text))[0]).toBe(3);
    expect(decodeClaimLink(text)).toMatchObject({ v: link.v, tExp: link.tExp });
    expect(() => classicDecodeClaimLink(text)).toThrow(/claim link/);
    expect(decodeClaimLink(relink(2))).toMatchObject({ v: link.v, tExp: link.tExp });
    expect(classicDecodeClaimLink(relink(2)).v).toBe(link.v);
    expect(() => decodeClaimLink(relink(1))).toThrow(/older link format/);
    expect(() => decodeClaimLink(relink(4))).toThrow(/claim link/);
  });

  it('the wallet itself: its Styx address and its requests carry version 2', async () => {
    const w = world();
    const wal = w.mk().wal;
    await wal.create();
    const addr = (await wal.staticAddress()).text;
    expect(raw(addr)[0]).toBe(2);
    expect(() => classicDecodeStatic(addr)).toThrow();
    const req = (await wal.createRequest({ amountLamports: 1_000_650_000n })).text;
    expect(raw(req)[0]).toBe(2);
    expect(() => classicDecodeRequest(req)).toThrow(/request version/);
  });
});
