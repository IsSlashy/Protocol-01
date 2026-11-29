/**
 * Founder 2026-10-04 point 27: under Tor every chain read goes through our relayer's read path, which queries the
 * RPC for the user, logs no client data and is covered by the point-10 guards (cheap rejection first, limits
 * without identity, a bounded in-flight count that sheds load).
 */
import { describe, expect, it } from 'vitest';
import { createReadGuard, handleRead, READ_MAX_BYTES, READ_METHODS } from '../src/server/read';

const enc = (x: unknown) => new TextEncoder().encode(typeof x === 'string' ? x : JSON.stringify(x));
const call = (method: string, params: unknown[] = []) => ({ jsonrpc: '2.0', id: 1, method, params });

function upstream() {
  const seen: string[] = [];
  return {
    seen,
    fn: async (body: string) => {
      seen.push(body);
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: 7 }) };
    },
  };
}

describe('the relayer read path (Tor reads, founder point 27)', () => {
  it('forwards an allowed JSON-RPC read and answers with the RPC body, with nothing of the client added', async () => {
    const up = upstream();
    const r = await handleRead({ upstream: up.fn, guard: createReadGuard() }, { method: 'POST', body: enc(call('getSlot')) });
    expect(r.status).toBe(200);
    expect(JSON.parse(String(r.body)).result).toBe(7);
    expect(up.seen).toEqual([JSON.stringify(call('getSlot'))]);
  });

  it('covers the reads the app makes: sync, balances, guard crowd, lookups, slots, and the wallet deposit send', () => {
    for (const m of ['getAccountInfo', 'getMultipleAccounts', 'getProgramAccounts', 'getBalance', 'getSlot', 'getLatestBlockhash',
      'getSignatureStatuses', 'getSignaturesForAddress', 'getTransaction', 'getFirstAvailableBlock', 'getBlockTime', 'getGenesisHash', 'sendTransaction']) {
      expect(READ_METHODS.has(m), m).toBe(true);
    }
  });

  it('rejects garbage before any RPC call: method, size, JSON, shape, unknown methods, oversized batches', async () => {
    const up = upstream();
    const o = { upstream: up.fn, guard: createReadGuard() };
    const bad = [
      { method: 'GET', body: enc(call('getSlot')) },
      { method: 'POST', body: new Uint8Array(READ_MAX_BYTES + 1) },
      { method: 'POST', body: enc('{not json') },
      { method: 'POST', body: enc({ jsonrpc: '2.0', id: 1, method: 'getSlot', params: 'x' }) },
      { method: 'POST', body: enc(call('requestAirdrop', ['x', 1])) },
      { method: 'POST', body: enc(Array.from({ length: 21 }, () => call('getSlot'))) },
      { method: 'POST', body: enc([]) },
      { method: 'POST', body: undefined },
    ];
    for (const req of bad) expect((await handleRead(o, req)).status, JSON.stringify(req.method)).toBeGreaterThanOrEqual(400);
    expect(up.seen).toEqual([]);
    // a batch of allowed reads within the bound goes through as one upstream call
    expect((await handleRead(o, { method: 'POST', body: enc([call('getSlot'), call('getBalance', ['x'])]) })).status).toBe(200);
    expect(up.seen.length).toBe(1);
  });

  it('limits without identity: a global hourly cap and a bounded in-flight count that sheds load cleanly', async () => {
    let now = 0;
    const capped = createReadGuard({ perHour: 3, maxInFlight: 10, now: () => now });
    const up = upstream();
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await handleRead({ upstream: up.fn, guard: capped }, { method: 'POST', body: enc(call('getSlot')) })).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    now += 3_600_000;
    expect((await handleRead({ upstream: up.fn, guard: capped }, { method: 'POST', body: enc(call('getSlot')) })).status).toBe(200);

    const narrow = createReadGuard({ perHour: 1000, maxInFlight: 2 });
    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const slow = async () => { await gate; return { status: 200, body: '{}' }; };
    const a = handleRead({ upstream: slow, guard: narrow }, { method: 'POST', body: enc(call('getSlot')) });
    const b = handleRead({ upstream: slow, guard: narrow }, { method: 'POST', body: enc(call('getSlot')) });
    const c = await handleRead({ upstream: slow, guard: narrow }, { method: 'POST', body: enc(call('getSlot')) });
    expect(c.status).toBe(503);
    release();
    expect((await a).status).toBe(200);
    expect((await b).status).toBe(200);
    expect(narrow.inFlight()).toBe(0);
  });

  it('an upstream failure is a clean 502, and the in-flight slot is given back', async () => {
    const g = createReadGuard();
    const r = await handleRead({ upstream: async () => { throw new Error('rpc down at https://devnet.helius-rpc.com/?api-key=SECRET'); }, guard: g }, { method: 'POST', body: enc(call('getSlot')) });
    expect(r.status).toBe(502);
    expect(String(r.body)).not.toMatch(/api-key|SECRET|helius/);
    expect(g.inFlight()).toBe(0);
  });

  it('an oversized body that is valid JSON-RPC of an allowed method is refused with 413 before any RPC call (verify:integrate r1, mutant P8)', async () => {
    const up = upstream();
    const body = enc(call('getAccountInfo', ['x'.repeat(READ_MAX_BYTES)]));
    expect(body.length).toBeGreaterThan(READ_MAX_BYTES);
    expect(() => JSON.parse(new TextDecoder().decode(body))).not.toThrow();
    const r = await handleRead({ upstream: up.fn, guard: createReadGuard() }, { method: 'POST', body });
    expect(r.status).toBe(413);
    expect(up.seen).toEqual([]);
  });

  it('a non-200 upstream answer becomes 502 {error:"upstream"}: its body, which can name the RPC URL and key, is never echoed (verify:integrate r1, mutant P11)', async () => {
    for (const status of [401, 429, 500]) {
      const g = createReadGuard();
      const leak = JSON.stringify({ error: `rate limited at https://devnet.helius-rpc.com/?api-key=SECRET (${status})` });
      const r = await handleRead({ upstream: async () => ({ status, body: leak }), guard: g }, { method: 'POST', body: enc(call('getSlot')) });
      expect(r.status).toBe(502);
      expect(JSON.parse(String(r.body))).toEqual({ error: 'upstream' });
      expect(String(r.body)).not.toMatch(/api-key|SECRET|helius/);
      expect(g.inFlight()).toBe(0);
    }
  });
});
