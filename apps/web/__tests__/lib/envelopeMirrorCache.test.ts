import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { NextRequest } from 'next/server';
import { encodeRange, encodeWindow, RANGE_MAX_BYTES, type Mirror } from '@protocol-01/pool-core/mirror';
import { pdas, ZK_SHIELDED as envelopes } from '@protocol-01/pool-core/envelope/chain';
import { GET } from '@/app/envelope-service/api/v2/[resource]/route';
import { envelopeEndpoints } from '@/lib/v2/envelopeMirror';
import { CHECK_TIMEOUT_MS, CHECKED_CACHE, envelopeMirrorReply, FINALITY_MARGIN, NO_STORE, shapeError, SINGLE_CACHE, type EnvelopeQuery } from '@/lib/v2/envelopeMirrorCache';
import { LAST_CACHE, mirrorQuery, WINDOW_CACHE } from '@/lib/v2/mirrorCache';

vi.unmock('@solana/web3.js');
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const q = (s: string): EnvelopeQuery => mirrorQuery(new URLSearchParams(s))!;
const event = (e: bigint, salt = 0) => new Uint8Array([Number(e % 251n), 7, salt]);

function fakeMirror(last: bigint, o: { salt?: number; window?: (e: bigint) => Uint8Array; range?: Mirror['range']; failLast?: boolean } = {}): Mirror {
  return {
    lastCompletedEpoch: async () => { if (o.failLast) throw new Error('rpc down'); return last; },
    window: async (e: bigint) => {
      if (e > last) throw new Error('epoch not completed');
      return o.window ? o.window(e) : encodeWindow(e, [event(e, o.salt ?? 0)]);
    },
    ...(o.range ? { range: o.range } : {}),
  } as Mirror;
}

describe('envelope mirror cache (F5)', () => {
  it('keeps the classic cache rules unchanged', () => {
    expect(WINDOW_CACHE).toBe('public, max-age=31536000, s-maxage=31536000, immutable');
    expect(LAST_CACHE).toBe('public, max-age=10, s-maxage=10');
    expect(CHECKED_CACHE).not.toMatch(/immutable|31536000/);
    expect(SINGLE_CACHE).not.toMatch(/immutable|31536000/);
  });

  it('?last answers with the short cache, an error with no-store', async () => {
    const ok = await envelopeMirrorReply(q('last=1'), { primary: async () => fakeMirror(40n) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe(LAST_CACHE);
    expect(await ok.json()).toEqual({ epoch: '40' });
    const down = await envelopeMirrorReply(q('last=1'), { primary: async () => fakeMirror(40n, { failLast: true }) });
    expect(down.status).toBe(503);
    expect(down.headers.get('cache-control')).toBe(NO_STORE);
  });

  it('a window inside the finality margin is served with no-store; one just past it is cached', async () => {
    const last = 40n;
    const inside = await envelopeMirrorReply(q(`epoch=${last - FINALITY_MARGIN + 1n}`), { primary: async () => fakeMirror(last) });
    expect(inside.status).toBe(200);
    expect(inside.headers.get('cache-control')).toBe(NO_STORE);
    const edge = await envelopeMirrorReply(q(`epoch=${last - FINALITY_MARGIN}`), { primary: async () => fakeMirror(last) });
    expect(edge.headers.get('cache-control')).toBe(SINGLE_CACHE);
    const newest = await envelopeMirrorReply(q(`epoch=${last}`), { primary: async () => fakeMirror(last) });
    expect(newest.headers.get('cache-control')).toBe(NO_STORE);
  });

  it('a range is cached only when its newest epoch is past the margin', async () => {
    const at = (last: bigint) => envelopeMirrorReply(q('range=0-15'), { primary: async () => fakeMirror(last) });
    expect((await at(16n)).headers.get('cache-control')).toBe(NO_STORE);
    expect((await at(17n)).headers.get('cache-control')).toBe(SINGLE_CACHE);
    const r = await at(17n);
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('application/octet-stream');
  });

  it('a not completed epoch is 404 with no-store', async () => {
    const r = await envelopeMirrorReply(q('epoch=41'), { primary: async () => fakeMirror(40n) });
    expect(r.status).toBe(404);
    expect(r.headers.get('cache-control')).toBe(NO_STORE);
  });

  it('a window of another epoch or of a broken size is refused 422 and never cached', async () => {
    const other = await envelopeMirrorReply(q('epoch=3'), { primary: async () => fakeMirror(40n, { window: () => encodeWindow(4n, []) }) });
    expect(other.status).toBe(422);
    expect(other.headers.get('cache-control')).toBe(NO_STORE);
    const short = await envelopeMirrorReply(q('epoch=3'), { primary: async () => fakeMirror(40n, { window: () => new Uint8Array(10) }) });
    expect(short.status).toBe(422);
    expect(short.headers.get('cache-control')).toBe(NO_STORE);
  });

  it('a range that does not decode is refused 422, one over the cap 413', async () => {
    const forged = await envelopeMirrorReply(q('range=0-15'), { primary: async () => fakeMirror(40n, { range: async () => encodeRange(16n, []) }) });
    expect(forged.status).toBe(422);
    expect(forged.headers.get('cache-control')).toBe(NO_STORE);
    expect(shapeError(q('range=0-15'), new Uint8Array(RANGE_MAX_BYTES + 1))).toEqual({ status: 413, error: 'mirror range too large' });
    expect(shapeError(q('epoch=3'), encodeWindow(3n, []))).toBeNull();
  });

  it('with a second RPC: same bytes are cached a day, different bytes or a failed check are not', async () => {
    const warn = vi.fn();
    const same = await envelopeMirrorReply(q('epoch=5'), { primary: async () => fakeMirror(40n), check: async () => fakeMirror(40n), warn });
    expect(same.status).toBe(200);
    expect(same.headers.get('cache-control')).toBe(CHECKED_CACHE);
    const sameRange = await envelopeMirrorReply(q('range=0-15'), { primary: async () => fakeMirror(40n), check: async () => fakeMirror(38n) });
    expect(sameRange.headers.get('cache-control')).toBe(CHECKED_CACHE);

    const differ = await envelopeMirrorReply(q('epoch=5'), { primary: async () => fakeMirror(40n), check: async () => fakeMirror(40n, { salt: 1 }), warn });
    expect(differ.status).toBe(200);
    expect(differ.headers.get('cache-control')).toBe(NO_STORE);
    expect(new Uint8Array(await differ.arrayBuffer())).toEqual(encodeWindow(5n, [event(5n)]));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe('envelope mirror: the second RPC disagrees on epoch=5');

    const quiet = vi.fn();
    const throws = await envelopeMirrorReply(q('epoch=5'), { primary: async () => fakeMirror(40n), check: async () => { throw new Error('down'); }, warn: quiet });
    expect(throws.status).toBe(200);
    expect(throws.headers.get('cache-control')).toBe(NO_STORE);
    const behind = await envelopeMirrorReply(q('epoch=5'), { primary: async () => fakeMirror(40n), check: async () => fakeMirror(4n), warn: quiet });
    expect(behind.status).toBe(200);
    expect(behind.headers.get('cache-control')).toBe(NO_STORE);
    // a second RPC that has not reached the epoch is not a disagreement
    expect(quiet).not.toHaveBeenCalled();
  });

  it('a second RPC slower than the check timeout gives no-store, not a hung answer', async () => {
    const started = Date.now();
    const slow = await envelopeMirrorReply(q('epoch=5'), { primary: async () => fakeMirror(40n), check: () => new Promise<Mirror>(() => {}), checkTimeoutMs: 20 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(slow.status).toBe(200);
    expect(slow.headers.get('cache-control')).toBe(NO_STORE);
    const quick = await envelopeMirrorReply(q('epoch=5'), { primary: async () => fakeMirror(40n), check: async () => fakeMirror(40n), checkTimeoutMs: 1_000 });
    expect(quick.headers.get('cache-control')).toBe(CHECKED_CACHE);
    expect(CHECK_TIMEOUT_MS).toBeLessThan(90_000 / 2);
  });

  it('the second RPC is not asked for an answer that is not cached anyway', async () => {
    const check = vi.fn(async () => fakeMirror(40n));
    await envelopeMirrorReply(q('epoch=40'), { primary: async () => fakeMirror(40n), check });
    await envelopeMirrorReply(q('epoch=41'), { primary: async () => fakeMirror(40n), check });
    await envelopeMirrorReply(q('last=1'), { primary: async () => fakeMirror(40n), check });
    expect(check).not.toHaveBeenCalled();
  });
});

describe('envelope endpoints (F5)', () => {
  it('the first archive RPC, then the funder RPC; the check is off when absent, blank or the same', () => {
    expect(envelopeEndpoints({ P01_V2_RPC_URLS: ' https://a.example , https://b.example', P01_FUNDER_RPC: 'https://f.example' })).toEqual({ primary: 'https://a.example', check: undefined });
    expect(envelopeEndpoints({ P01_V2_RPC_URLS: '', P01_FUNDER_RPC: 'https://f.example' })).toEqual({ primary: 'https://f.example', check: undefined });
    expect(envelopeEndpoints({})).toEqual({ primary: undefined, check: undefined });
    expect(envelopeEndpoints({ P01_V2_RPC_URLS: 'https://a.example', STYX_ENVELOPE_CHECK_RPC_URL: '  ' }).check).toBeUndefined();
    expect(envelopeEndpoints({ P01_V2_RPC_URLS: 'https://a.example', STYX_ENVELOPE_CHECK_RPC_URL: 'https://a.example' }).check).toBeUndefined();
    expect(envelopeEndpoints({ P01_V2_RPC_URLS: 'https://a.example', STYX_ENVELOPE_CHECK_RPC_URL: 'https://api.devnet.solana.com' }).check).toBe('https://api.devnet.solana.com');
  });
});

describe('envelope mirror route (F5)', () => {
  function chain(slots: Record<string, number>, genesis: Record<string, string> = {}) {
    vi.spyOn(pdas, 'config').mockReturnValue(new PublicKey('2yA5BvjDvAotYxG2MtbhNW19GwgktGyBLBztHpyCtux5'));
    const config = Buffer.alloc(960);
    config.write('P1V2CFG');
    config.writeBigUInt64LE(750n, 136);
    const seen: string[] = [];
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      const host = new URL(String(url)).host;
      const { method } = JSON.parse(String(init.body));
      seen.push(host + ' ' + method);
      const replies: Record<string, unknown> = {
        getGenesisHash: genesis[host] ?? 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
        getAccountInfo: { value: { owner: envelopes.toBase58(), data: [config.toString('base64'), 'base64'] } },
        getSlot: slots[host],
        getSignaturesForAddress: [],
      };
      if (!(method in replies)) throw new Error('Unexpected RPC method');
      return Response.json({ result: replies[method] });
    });
    vi.stubGlobal('fetch', fetch);
    return seen;
  }
  const get = (query: string) => GET(new NextRequest('https://styx.cash/envelope-service/api/v2/mirror?' + query), { params: Promise.resolve({ resource: 'mirror' }) });

  it('without a second RPC a finalized range is cached an hour', async () => {
    vi.stubEnv('P01_V2_RPC_URLS', 'https://archive1.example');
    vi.stubEnv('STYX_ENVELOPE_CHECK_RPC_URL', '');
    chain({ 'archive1.example': 527429030 + 35 * 750 });
    const r = await get('range=0-15');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe(SINGLE_CACHE);
  });

  it('with a second RPC that agrees the range is cached a day; one that lags or is another cluster gives no-store', async () => {
    vi.stubEnv('P01_V2_RPC_URLS', 'https://archive2.example');
    vi.stubEnv('STYX_ENVELOPE_CHECK_RPC_URL', 'https://check2.example');
    const seen = chain({ 'archive2.example': 527429030 + 35 * 750, 'check2.example': 527429030 + 30 * 750 });
    const r = await get('range=0-15');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe(CHECKED_CACHE);
    expect(seen.some(s => s.startsWith('check2.example getSignaturesForAddress'))).toBe(true);

    vi.stubEnv('STYX_ENVELOPE_CHECK_RPC_URL', 'https://check3.example');
    chain({ 'archive2.example': 527429030 + 35 * 750, 'check3.example': 527429030 + 10 * 750 });
    const lag = await get('range=0-15');
    expect(lag.status).toBe(200);
    expect(lag.headers.get('cache-control')).toBe(NO_STORE);

    vi.stubEnv('STYX_ENVELOPE_CHECK_RPC_URL', 'https://check4.example');
    chain({ 'archive2.example': 527429030 + 35 * 750, 'check4.example': 527429030 + 35 * 750 }, { 'check4.example': '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY' });
    const other = await get('range=0-15');
    expect(other.status).toBe(200);
    expect(other.headers.get('cache-control')).toBe(NO_STORE);
  });

  it('no archive RPC still answers 503 with no-store', async () => {
    vi.stubEnv('P01_V2_RPC_URLS', '');
    vi.stubEnv('P01_FUNDER_RPC', '');
    const r = await get('epoch=1');
    expect(r.status).toBe(503);
    expect(r.headers.get('cache-control')).toBe('no-store');
  });
});
