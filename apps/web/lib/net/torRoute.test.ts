/**
 * Founder 2026-10-04 points 26 and 27: under Tor (a .onion origin, or the Tor Browser signal confirmed by reaching
 * our .onion relayer) the submissions AND every chain read go to the relayer's .onion endpoint; the browser makes
 * no request to any RPC host directly. Outside Tor nothing changes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Connection, PublicKey } from '@solana/web3.js';
import { httpMirror, httpRelayer, type FetchLike } from '@protocol-01/pool-core';
import { detectTorBase, PROBE_TIMEOUT_MS, probeKeys, probeRead, routesFor, torSignal } from './torRoute';

const ONION = 'http://' + 'a'.repeat(56) + '.onion';
const CSV = `https://styx.cash,${ONION}`;
const HELIUS = 'https://devnet.helius-rpc.com/?api-key=K';
const TOR_UA = 'Mozilla/5.0 (Windows NT 10.0; rv:128.0) Gecko/20100101 Firefox/128.0';

describe('Tor detection', () => {
  it('reads a .onion origin, or the Tor Browser fingerprint, and nothing else', () => {
    expect(torSignal({ hostname: 'a'.repeat(56) + '.onion', userAgent: 'x', timeZone: 'Europe/Paris' })).toBe(true);
    expect(torSignal({ hostname: 'styx.cash', userAgent: TOR_UA, timeZone: 'UTC' })).toBe(true);
    expect(torSignal({ hostname: 'styx.cash', userAgent: TOR_UA, timeZone: 'Europe/Paris' })).toBe(false);
    expect(torSignal({ hostname: 'styx.cash', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36', timeZone: 'UTC' })).toBe(false);
  });

  it('routes through the .onion relayer only when it answers; no .onion configured means no Tor route', async () => {
    const env = { hostname: 'styx.cash', userAgent: TOR_UA, timeZone: 'UTC', origin: 'https://styx.cash' };
    expect(await detectTorBase({ ...env, endpointsCsv: CSV, probe: async () => true })).toBe(ONION);
    expect(await detectTorBase({ ...env, endpointsCsv: CSV, probe: async () => false })).toBeNull();
    expect(await detectTorBase({ ...env, endpointsCsv: 'https://styx.cash', probe: async () => true })).toBeNull();
    // a page served from the .onion itself needs no probe
    const onionPage = { hostname: 'a'.repeat(56) + '.onion', userAgent: 'x', timeZone: 'UTC', origin: ONION };
    expect(await detectTorBase({ ...onionPage, endpointsCsv: CSV, probe: async () => { throw new Error('no probe'); } })).toBe(ONION);
    // a normal browser never probes
    const normal = { hostname: 'styx.cash', userAgent: 'Chrome', timeZone: 'Europe/Paris', origin: 'https://styx.cash' };
    const probed: string[] = [];
    expect(await detectTorBase({ ...normal, endpointsCsv: CSV, probe: async (u) => { probed.push(u); return true; } })).toBeNull();
    expect(probed).toEqual([]);
  });

  it('outside Tor: the RPC, the relayer and the mirror stay as they were', () => {
    const r = routesFor(null, { defaultRpc: HELIUS, origin: 'https://styx.cash', endpointsCsv: CSV });
    expect(r.rpc).toBe(HELIUS);
    expect(r.relayerEndpoints[0]).toBe('https://styx.cash');
    expect(r.mirrorBase).toBe('https://styx.cash');
    expect(r.relayerEndpoints).not.toContain(ONION);
    // the list naming the .onion alone: every domain and preview keeps its own origin outside Tor
    const alone = routesFor(null, { defaultRpc: HELIUS, origin: 'https://protocol-01.dev', endpointsCsv: ONION });
    expect(alone.relayerEndpoints).toEqual(['https://protocol-01.dev']);
    expect(alone.mirrorBase).toBe('https://protocol-01.dev');
    expect(routesFor(ONION, { defaultRpc: HELIUS, origin: 'https://protocol-01.dev', endpointsCsv: ONION }).relayerEndpoints).toEqual([ONION]);
  });

  it('under a simulated Tor origin the browser makes no request to any RPC host directly: reads, sends and the mirror all go to the .onion relayer', async () => {
    const r = routesFor(ONION, { defaultRpc: HELIUS, origin: 'https://styx.cash', endpointsCsv: CSV });
    const hosts: string[] = [];
    const recording = async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      hosts.push(u.host);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const method = (Array.isArray(body) ? body[0] : body).method;
      const result = method === 'getSlot' ? 42
        : method === 'getLatestBlockhash' ? { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 9 } }
          : { context: { slot: 1 }, value: null };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: (Array.isArray(body) ? body[0] : body).id, result }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const conn = new Connection(r.rpc, { commitment: 'confirmed', fetch: recording as typeof fetch, disableRetryOnRateLimit: true });
    expect(await conn.getSlot()).toBe(42);
    await conn.getAccountInfo(new PublicKey(new Uint8Array(32).fill(3)));
    await conn.getLatestBlockhash();
    const fetchFn: FetchLike = async (url) => {
      hosts.push(new URL(url).host);
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) };
    };
    await httpMirror(r.mirrorBase, fetchFn).lastCompletedEpoch().catch(() => undefined);
    await httpRelayer(r.relayerEndpoints[0], fetchFn).submitter().catch(() => undefined);
    expect(hosts.length).toBeGreaterThanOrEqual(5);
    expect(new Set(hosts)).toEqual(new Set([new URL(ONION).host]));
    expect(r.rpc).toBe(`${ONION}/api/v2/read`);
  });
});

describe('the .onion probe (founder 2026-10-10: 15 s, no plain JSON-RPC on the onion)', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  // a fetch answering 200 after `ms`, or never; aborted by the probe's signal
  const slowFetch = (calls: { url: string; init?: RequestInit }[], ms: number | null) => (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Promise<Response>((ok, no) => {
      init?.signal?.addEventListener('abort', () => no(new Error('aborted')));
      if (ms !== null) setTimeout(() => ok(new Response('k', { status: 200 })), ms);
    });
  };

  it('waits 15 s for a slow rendezvous (measured up to 8.8 s), then gives up', async () => {
    expect(PROBE_TIMEOUT_MS).toBe(15_000);
    vi.useFakeTimers();
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal('fetch', slowFetch(calls, 9_000));
    const keys = probeKeys(ONION);
    const read = probeRead(`${ONION}/api/v2/read`);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(await keys).toBe(true);
    expect(await read).toBe(true);
    // the build with OHTTP probes with a GET of the public key config: no body, nothing of the user, no preflight
    expect(calls[0].url).toBe(`${ONION}/api/v2/ohttp-keys`);
    expect(calls[0].init?.method).toBeUndefined();
    expect(calls[0].init?.body).toBeUndefined();
    expect(calls[0].init?.headers).toBeUndefined();
    vi.stubGlobal('fetch', slowFetch(calls, null));
    let settled = false;
    const never = probeKeys(ONION).then((v) => { settled = true; return v; });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await never).toBe(false);
  });

  it('detectTorBase hands the probe the .onion base', async () => {
    const asked: string[] = [];
    const env = { hostname: 'styx.cash', userAgent: TOR_UA, timeZone: 'UTC', origin: 'https://styx.cash' };
    expect(await detectTorBase({ ...env, endpointsCsv: ONION, probe: async (b) => { asked.push(b); return true; } })).toBe(ONION);
    expect(asked).toEqual([ONION]);
  });
});

