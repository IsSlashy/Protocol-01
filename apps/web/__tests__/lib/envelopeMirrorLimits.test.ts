/**
 * Audit 2026-12-04, finding R-6, plan step A5: the envelope mirror route rebuilt windows from the RPC on every uncached
 * request, under a cache key the caller controlled, with no limit and an empty record store each time, on the RPC key
 * of the classic routes. Now: only the canonical query is answered, an hourly RPC budget per endpoint and a bound on
 * builds at once limit what one instance spends, the records stay between requests, and STYX_ENVELOPE_RPC_URL gives
 * the envelope mirror its own RPC.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { PublicKey } from '@solana/web3.js';
import { NextRequest } from 'next/server';

vi.unmock('@solana/web3.js');
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.doUnmock('@protocol-01/pool-core/envelope/mirror-rpc');
  vi.resetModules();
});

const SLOT = 527429030 + 35 * 750;

/** fresh module state (the limiter, budgets, archives and record stores live in module scope) */
async function fresh() {
  vi.resetModules();
  const chain = await import('@protocol-01/pool-core/envelope/chain');
  vi.spyOn(chain.pdas, 'config').mockReturnValue(new PublicKey('2yA5BvjDvAotYxG2MtbhNW19GwgktGyBLBztHpyCtux5'));
  const route = await import('@/app/envelope-service/api/v2/[resource]/route');
  const lib = await import('@/lib/v2/envelopeMirror');
  const get = (query: string) => route.GET(new NextRequest('https://styx.cash/envelope-service/api/v2/mirror?' + query), { params: Promise.resolve({ resource: 'mirror' }) });
  return { get, lib, owner: chain.ZK_SHIELDED.toBase58() };
}

/** a devnet RPC that knows the envelope pool and no transaction; every request is recorded as "host method" */
function rpc(owner: string, o: { hold?: Promise<void>; fail?: () => boolean } = {}) {
  const config = Buffer.alloc(960);
  config.write('P1V2CFG');
  config.writeBigUInt64LE(750n, 136);
  const seen: string[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const host = new URL(String(url)).host;
    const { method } = JSON.parse(String(init.body));
    seen.push(host + ' ' + method);
    if (o.hold) await o.hold;
    if (o.fail?.()) throw new Error('rpc down');
    const replies: Record<string, unknown> = {
      getGenesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
      getAccountInfo: { value: { owner, data: [config.toString('base64'), 'base64'] } },
      getSlot: SLOT,
      getSignaturesForAddress: [],
    };
    if (!(method in replies)) throw new Error('Unexpected RPC method');
    return Response.json({ result: replies[method] });
  });
  vi.stubGlobal('fetch', fetch);
  return seen;
}

describe('A5: the envelope mirror answers the canonical query only', () => {
  it('a query that parses to a window but is not its canonical form gets 400 before any RPC request', async () => {
    vi.stubEnv('STYX_ENVELOPE_RPC_URL', 'https://own1.example');
    vi.stubEnv('STYX_ENVELOPE_CHECK_RPC_URL', '');
    const { get, owner } = await fresh();
    const seen = rpc(owner);
    for (const qs of ['range=0-15&', 'range=0-15&&', '&range=0-15', 'range=%30-15', 'range=0-1%35', 'epoch=%33', 'epoch=3&', 'last=1&', 'last=%31', '&&last=1']) {
      const r = await get(qs);
      expect(r.status, qs).toBe(400);
      expect(r.headers.get('cache-control'), qs).toBe('no-store');
    }
    expect(seen).toEqual([]);
    // the forms the wallet sends still answer
    expect((await get('last=1')).status).toBe(200);
    expect((await get('range=0-15')).status).toBe(200);
    expect((await get('epoch=3')).status).toBe(200);
  });
});

describe('A5: the global limiter of the envelope mirror', () => {
  it('every RPC request comes out of its endpoint hourly budget; once spent, 503 with retry-after and no request until the next hour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-04T10:00:00Z'));
    vi.stubEnv('STYX_ENVELOPE_RPC_URL', 'https://own2.example');
    vi.stubEnv('STYX_ENVELOPE_CHECK_RPC_URL', '');
    vi.stubEnv('STYX_ENVELOPE_MIRROR_RPC_PER_HOUR', '5');
    const { get, lib, owner } = await fresh();
    const seen = rpc(owner);
    expect((await get('last=1')).status).toBe(200);
    expect(seen).toEqual(['own2.example getGenesisHash', 'own2.example getAccountInfo', 'own2.example getSlot']);
    expect((await get('last=1')).status).toBe(200);
    expect((await get('last=1')).status).toBe(200);
    expect(seen.length).toBe(5);
    const spent = await get('last=1');
    expect(spent.status).toBe(503);
    expect(spent.headers.get('retry-after')).toBe('60');
    expect(spent.headers.get('cache-control')).toBe('no-store');
    expect(seen.length).toBe(5);
    // another endpoint has its own budget
    expect(lib.enterMirror('https://check2.example')).toBe('ok');
    lib.leaveMirror();
    expect(lib.enterMirror('https://own2.example')).toBe('spent');
    vi.setSystemTime(new Date('2026-12-04T11:00:00Z'));
    expect((await get('last=1')).status).toBe(200);
    expect(seen.length).toBe(6);
  });

  it('a build that reaches the end of the budget stops there: no request past the budget, the answer is 503 no-store', async () => {
    vi.stubEnv('STYX_ENVELOPE_RPC_URL', 'https://own3.example');
    vi.stubEnv('STYX_ENVELOPE_CHECK_RPC_URL', '');
    vi.stubEnv('STYX_ENVELOPE_MIRROR_RPC_PER_HOUR', '3');
    const { get, owner } = await fresh();
    const seen = rpc(owner);
    // genesis, config and slot use the three; the signature page of the window would be the fourth
    const r = await get('range=0-15');
    expect(r.status).toBe(503);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(seen).toEqual(['own3.example getGenesisHash', 'own3.example getAccountInfo', 'own3.example getSlot']);
  });

  it('at most STYX_ENVELOPE_MIRROR_MAX_IN_FLIGHT builds at once: the next gets 503 retry-after 1; a failed build frees its place', async () => {
    vi.stubEnv('STYX_ENVELOPE_RPC_URL', 'https://own4.example');
    vi.stubEnv('STYX_ENVELOPE_CHECK_RPC_URL', '');
    vi.stubEnv('STYX_ENVELOPE_MIRROR_MAX_IN_FLIGHT', '1');
    const { get, owner } = await fresh();
    let release!: () => void;
    const hold = new Promise<void>(r => { release = r; });
    let failing = false;
    rpc(owner, { hold, fail: () => failing });
    const first = get('last=1');
    await new Promise(r => setTimeout(r, 20));
    const busy = await get('last=1');
    expect(busy.status).toBe(503);
    expect(busy.headers.get('retry-after')).toBe('1');
    release();
    expect((await first).status).toBe(200);
    failing = true;
    expect((await get('last=1')).status).toBe(503);
    failing = false;
    expect((await get('last=1')).status).toBe(200);
    // the count came back to zero, not below it: the bound still holds after builds ended, failed or not
    let release2!: () => void;
    const hold2 = new Promise<void>(r => { release2 = r; });
    rpc(owner, { hold: hold2 });
    const again = get('last=1');
    await new Promise(r => setTimeout(r, 20));
    expect((await get('last=1')).status).toBe(503);
    release2();
    expect((await again).status).toBe(200);
  });

  it('createRpcBudget: a count per clock hour that never goes past its cap', () => {
    return (async () => {
      const { lib } = await fresh();
      let t = 7_200_000;
      const b = lib.createRpcBudget(2, () => t);
      expect([b.take(), b.take(), b.take(), b.left()]).toEqual([true, true, false, 0]);
      t += 3_599_999;
      expect(b.take()).toBe(false);
      t += 1;
      expect([b.left(), b.take(), b.left()]).toEqual([2, true, 1]);
      expect(lib.MIRROR_RPC_PER_HOUR_DEFAULT).toBe(100_000);
      expect(lib.MIRROR_MAX_IN_FLIGHT_DEFAULT).toBe(4);
    })();
  });
});

describe('A5: the records stay between requests', () => {
  it('one store per endpoint, the same object from one request to the next, keyed as memoryRecordStore keys it', async () => {
    vi.resetModules();
    const stores: unknown[] = [];
    vi.doMock('@protocol-01/pool-core/envelope/mirror-rpc', async (orig) => {
      const real = await orig<typeof import('@protocol-01/pool-core/envelope/mirror-rpc')>();
      return { ...real, rpcEpochSource: ((r, o) => { stores.push(o.records); return real.rpcEpochSource(r, o); }) as typeof real.rpcEpochSource };
    });
    const { lib, owner } = await fresh();
    rpc(owner);
    await lib.envelopeMirror('https://own5.example');
    await lib.envelopeMirror('https://own5.example');
    await lib.envelopeMirror('https://check5.example');
    expect(stores.length).toBe(3);
    expect(stores[0]).toBe(stores[1]);
    expect(stores[2]).not.toBe(stores[0]);
    expect(stores[0]).toBe(lib.recordsOf('https://own5.example'));

    const real = await vi.importActual<typeof import('@protocol-01/pool-core/envelope/mirror-rpc')>('@protocol-01/pool-core/envelope/mirror-rpc');
    const rec: [Uint8Array, Uint8Array] = [new Uint8Array(1344).fill(1), new Uint8Array(1344).fill(2)];
    const h = createHash('sha256').update(rec[0]).update(rec[1]).digest('hex');
    const mem = real.memoryRecordStore();
    mem.put(rec);
    lib.recordsOf('https://own5.example').put(rec);
    expect(mem.get(h)).toBe(rec);
    expect(lib.recordsOf('https://own5.example').get(h)).toBe(rec);
  });

  it('boundedRecordStore keeps the most recently used records up to its cap', async () => {
    const { lib } = await fresh();
    const s = lib.boundedRecordStore(2);
    const rec = (n: number): [Uint8Array, Uint8Array] => [new Uint8Array(4).fill(n), new Uint8Array(4).fill(n + 100)];
    const key = (r: [Uint8Array, Uint8Array]) => createHash('sha256').update(r[0]).update(r[1]).digest('hex');
    const [a, b, c] = [rec(1), rec(2), rec(3)];
    s.put(a);
    s.put(b);
    expect(s.get(key(a))).toBe(a);
    s.put(c);
    expect(s.size()).toBe(2);
    expect(s.get(key(b))).toBeUndefined();
    expect(s.get(key(a))).toBe(a);
    expect(s.get(key(c))).toBe(c);
    expect(lib.MIRROR_RECORDS_MAX).toBe(2_048);
  });
});

describe('A5: the envelope mirror has its own RPC variable', () => {
  it('STYX_ENVELOPE_RPC_URL comes before P01_V2_RPC_URLS and P01_FUNDER_RPC, and the route reads from it only', async () => {
    const { lib } = await fresh();
    expect(lib.envelopeEndpoints({ STYX_ENVELOPE_RPC_URL: ' https://own.example ', P01_V2_RPC_URLS: 'https://a.example', P01_FUNDER_RPC: 'https://f.example' })).toEqual({ primary: 'https://own.example', check: undefined });
    expect(lib.envelopeEndpoints({ STYX_ENVELOPE_RPC_URL: '  ', P01_V2_RPC_URLS: 'https://a.example' }).primary).toBe('https://a.example');
    expect(lib.envelopeEndpoints({ STYX_ENVELOPE_RPC_URL: 'https://own.example', STYX_ENVELOPE_CHECK_RPC_URL: 'https://own.example' }).check).toBeUndefined();

    vi.stubEnv('STYX_ENVELOPE_RPC_URL', 'https://own6.example');
    vi.stubEnv('P01_V2_RPC_URLS', 'https://classic6.example');
    vi.stubEnv('STYX_ENVELOPE_CHECK_RPC_URL', '');
    const again = await fresh();
    const seen = rpc(again.owner);
    expect((await again.get('last=1')).status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(s => s.startsWith('own6.example '))).toBe(true);
  });
});
