/**
 * speed2-2026-10-15 (founder picks), the web helpers:
 * item 4: the read route's job status is sealed or nothing (never the plain proxy, where the site would see the IP with
 *   the job), and the OHTTP relayer takes it while the plain one keeps its own;
 * item 1: the sync timed on the mirror's grid (gridSync);
 * item 6: a scheduled send whose wait the core shows as over (0 s) naps the recheck, it does not ask again at once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.unmock('@solana/web3.js');
import { createGateway, keyConfigPin } from '../../../../packages/pool-core/src/ohttp/index';
import { handleMirror, handleOhttpRead } from '../../../../packages/pool-core/src/server/handlers';
import { createMirror } from '../../../../packages/pool-core/src/mirror/index';
import { httpMirror } from '../../../../packages/pool-core/src/transport/http';
import { createReadGuard } from '../../../../packages/pool-core/src/server/read';
import { relayerRoute } from '../../../../packages/pool-core/src/transport/ohttp';
import { createReadRoute } from '@/lib/net/readRoute';
import { withSealedStatus } from '@/lib/v2/live/ohttpRoute';
import { GRID_EARLY_MS, GRID_LATE_MS, GRID_PROBE_MS, gridSync, watchLast } from '@/lib/v2/live/gridSync';
import { scheduleSend } from '@/lib/pay-v2/scheduled';
import type { StyxWalletView } from '@/lib/pay-v2/core';

const ORIGIN = 'https://styx.test';
const rb = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));
const JOB = 'a'.repeat(32);

async function network(o: { relay?: 'ok' | 'missing' } = {}) {
  const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
  const urls: string[] = [];
  const asked: string[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    const body = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
    if (url === `${ORIGIN}/api/v2/ohttp-read`) {
      if (o.relay === 'missing') return new Response('', { status: 404 });
      const r = await handleOhttpRead(gw, {
        upstream: async (text) => ({ status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(text).id, result: 1 }) }),
        guard: createReadGuard(),
        status: (id) => { asked.push(id); return { state: 'failed', reason: 'chain' }; },
      }, body);
      return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } });
    }
    if (url === `${ORIGIN}/api/v2/read`) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 1 }), { status: 200 });
    throw new Error(`unexpected request to ${url}`);
  });
  const ohttp = { relayUrl: `${ORIGIN}/api/v2/ohttp-read`, keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' };
  return { ohttp, fetchFn, urls, asked };
}

describe('the job status on the read route (item 4)', () => {
  it('sealed: the worker\'s answer, through the read relay only', async () => {
    const n = await network();
    const route = createReadRoute({ origin: ORIGIN, ohttp: n.ohttp, fetchFn: n.fetchFn as unknown as typeof fetch });
    expect(await route.status(JOB)).toEqual({ state: 'failed', reason: 'chain' });
    expect(n.asked).toEqual([JOB]);
    expect(n.urls).toEqual([`${ORIGIN}/api/v2/ohttp-read`]);
  });

  it('no sealed route (no OHTTP key in the build, or the relay is missing): null, and nothing goes to the plain proxy', async () => {
    const n = await network({ relay: 'missing' });
    const none = createReadRoute({ origin: ORIGIN, ohttp: null, fetchFn: n.fetchFn as unknown as typeof fetch });
    expect(await none.status(JOB)).toBeNull();
    const missing = createReadRoute({ origin: ORIGIN, ohttp: n.ohttp, fetchFn: n.fetchFn as unknown as typeof fetch });
    expect(await missing.status(JOB)).toBeNull();
    // after a read fell back to the plain proxy, still null: the status never goes there
    await missing.fetch(`${ORIGIN}/api/v2/read`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }) });
    expect(missing.kind()).toBe('site');
    const plainBefore = n.urls.filter((u) => u.endsWith('/api/v2/read')).length;
    expect(await missing.status(JOB)).toBeNull();
    expect(n.urls.filter((u) => u.endsWith('/api/v2/read')).length).toBe(plainBefore);
    expect(n.urls.filter((u) => u.endsWith('/api/v2/read')).every((u) => !u.includes(JOB))).toBe(true);
  });

  it('withSealedStatus: the OHTTP relayer takes the sealed status (no answer is an error the core reads as none); the plain relayer keeps its own', async () => {
    const n = await network();
    const reads = createReadRoute({ origin: ORIGIN, ohttp: n.ohttp, fetchFn: n.fetchFn as unknown as typeof fetch });
    const sealedRelayer = relayerRoute({ endpoints: [ORIGIN], ohttp: { ...n.ohttp, relayUrl: `${ORIGIN}/api/v2/ohttp` } }, async () => { throw new Error('no relayer call expected'); });
    expect(sealedRelayer.status).toBeUndefined();
    const withStatus = withSealedStatus(sealedRelayer, reads);
    expect(await withStatus.status!(JOB)).toEqual({ state: 'failed', reason: 'chain' });
    await expect(withSealedStatus(sealedRelayer, { status: async () => null }).status!(JOB)).rejects.toThrow();
    const plain = relayerRoute({ endpoints: [ORIGIN] }, async () => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({ state: 'queued', position: 1 }) }));
    const spy = vi.fn(async () => null);
    const kept = withSealedStatus(plain, { status: spy });
    expect(await kept.status!(JOB)).toEqual({ state: 'queued', position: 1 });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('the sync timed on the mirror grid (item 1)', () => {
  afterEach(() => vi.useRealTimers());

  function setup(o: { period?: number | null } = {}) {
    vi.useFakeTimers();
    let epoch = 10n;
    const probes: number[] = [];
    let syncs = 0;
    const g = gridSync({
      probe: async () => { probes.push(Date.now()); return epoch; },
      periodMs: () => (o.period === undefined ? 180_000 : o.period),
      sync: () => void syncs++,
    });
    return { g, probes, syncs: () => syncs, set: (e: bigint) => { epoch = e; } };
  }

  it('a move seen 2 s precisely: probing starts GRID_EARLY_MS before the next one is due, every GRID_PROBE_MS, and syncs on the move', async () => {
    const t = setup();
    const t0 = Date.now();
    t.g.saw(10n);
    vi.advanceTimersByTime(2_000);
    t.g.saw(11n); // moved between t0 and t0 + 2 s
    t.set(11n);
    await vi.advanceTimersByTimeAsync(180_000 - GRID_EARLY_MS - 2_000 - 1);
    expect(t.probes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.probes).toEqual([t0 + 180_000 - GRID_EARLY_MS]);
    await vi.advanceTimersByTimeAsync(GRID_PROBE_MS);
    expect(t.probes.length).toBe(2);
    t.set(12n);
    await vi.advanceTimersByTimeAsync(GRID_PROBE_MS);
    expect(t.probes.length).toBe(3);
    expect(t.syncs()).toBe(1);
    // the next move is planned from this one (one epoch later), nothing in between
    await vi.advanceTimersByTimeAsync(170_000);
    expect(t.probes.length).toBe(3);
    t.g.stop();
  });

  it('it stops GRID_LATE_MS past the predicted move when nothing moves (the tick goes on alone)', async () => {
    const t = setup();
    const t0 = Date.now();
    t.g.saw(10n);
    vi.advanceTimersByTime(1_000);
    t.g.saw(11n);
    t.set(11n);
    await vi.advanceTimersByTimeAsync(400_000);
    const last = t.probes[t.probes.length - 1];
    expect(last).toBeLessThanOrEqual(t0 + 1_000 + 180_000 + GRID_LATE_MS);
    expect(last).toBeGreaterThan(t0 + 180_000 + GRID_LATE_MS - GRID_PROBE_MS - 1);
    expect(t.syncs()).toBe(0);
  });

  it('nothing is probed without a period, after a move seen over more than GRID_MAX_BRACKET_MS, or after a jump of two epochs', async () => {
    const a = setup({ period: null });
    a.g.saw(10n); vi.advanceTimersByTime(1_000); a.g.saw(11n);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(a.probes).toEqual([]);
    vi.useRealTimers();
    const b = setup();
    b.g.saw(10n); vi.advanceTimersByTime(30_000); b.g.saw(11n);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(b.probes).toEqual([]);
    vi.useRealTimers();
    const c = setup();
    c.g.saw(10n); vi.advanceTimersByTime(1_000); c.g.saw(12n);
    await vi.advanceTimersByTimeAsync(400_000);
    expect(c.probes).toEqual([]);
  });

  it('watchLast: the core\'s ?last answers are told, the windows pass as they are', async () => {
    const seen: bigint[] = [];
    const w = new Uint8Array([1, 2]);
    const m = watchLast({ lastCompletedEpoch: async () => 42n, window: async () => w }, (e) => seen.push(e));
    expect(await m.lastCompletedEpoch()).toBe(42n);
    expect(await m.window(3n)).toBe(w);
    expect(seen).toEqual([42n]);
  });

  it('watchLast: dropRanges reaches the mirror under it, so the balance reads single windows after a refused window (verify7)', async () => {
    // easy.ts openPrivateBalance turns the ranges off through the mirror it was given, which in the app is watchLast's
    const mirror = createMirror({ lastCompletedEpoch: async () => 299n, events: async () => [] });
    const asked: string[] = [];
    const m = watchLast(httpMirror('https://styx.test', async (url) => {
      const u = new URL(url);
      asked.push(u.search);
      const r = await handleMirror(mirror, u.searchParams);
      const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
      return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
    }, { retryMs: 1 }), () => {});
    await m.lastCompletedEpoch();
    await m.window(3n);
    expect(asked).toContain('?range=0-255');
    asked.length = 0;
    m.dropRanges?.();
    await m.window(20n);
    expect(asked).toEqual(['?epoch=20']);
  });
});

describe('a scheduled send whose maturity shows 0 s left (item 6)', () => {
  it('naps the recheck (the sync wakes it), it does not ask the core again at once', async () => {
    let plans = 0;
    const wallet = {
      poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n, doors: [] }),
      planPayment: () => { plans++; throw Object.assign(new Error('insufficient'), { code: 'insufficient' }); },
      balance: () => ({ totalLamports: 0n, v1: { notes: [], lamports: 0n }, v2: { ready: 0n, maturing: [{ id: 'n', v: 1n, secondsLeft: 0, crowd: 0 }], lamports: 1n }, backup: {} }),
      on: () => () => {},
    } as unknown as StyxWalletView;
    const run = scheduleSend({ wallet, signer: { address: '', sendDeposit: async () => '' }, to: { kind: 'address', address: 'x' }, amountLamports: 1n, pieces: [], onState: () => {} });
    await new Promise((r) => setTimeout(r, 100));
    run.cancel();
    expect(plans).toBe(1);
  });
});
