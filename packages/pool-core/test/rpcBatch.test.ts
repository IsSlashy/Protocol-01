/**
 * WP10b (founder point 42.2, latency): the relayer's confirmations of a stage (46 chunks, 11 verify transactions at V48) are
 * found by ONE batched status read per poll for every pending signature, polled often enough that a landed stage is
 * seen within about half a second when the WebSocket stays silent (devnet run-lat-spare: the chunk stage took a
 * median 3.1 s while its transactions landed within 2 slots, the 2 s per-signature poll being the floor).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { connectionRpc, newMeter } from '../src/relayer/rpc.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function batchServer(confirmFromRead: number) {
  let reads = 0;
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params: [string[]] };
    if (req.method !== 'getSignatureStatuses') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: null }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    reads++;
    const value = req.params[0].map(() => (reads >= confirmFromRead ? { slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' } : null));
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { context: { slot: 1 }, value } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { reads: () => reads };
}
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const sig = (i: number) => `${'1'.repeat(63)}${B58[i + 1]}`; // 64 bytes, distinct

describe('relayer confirmations: one batched status read per poll (WP10b)', () => {
  it('46 pending signatures are confirmed by a handful of batched reads, not one read per signature', async () => {
    const srv = batchServer(2);
    const rpc = connectionRpc('t', 'http://127.0.0.1:9', () => newMeter(), 'ws://127.0.0.1:9', { pollMs: 50, timeoutMs: 5_000 });
    await Promise.all(Array.from({ length: 46 }, (_, i) => rpc.confirmed(sig(i))));
    expect(srv.reads()).toBeLessThanOrEqual(4);
  }, 20_000);

  it('by default a landed transaction is seen within about half a second when the WebSocket is silent', async () => {
    batchServer(2);
    const rpc = connectionRpc('t', 'http://127.0.0.1:9', () => newMeter(), 'ws://127.0.0.1:9', { timeoutMs: 5_000 });
    const t0 = Date.now();
    await rpc.confirmed(sig(1));
    expect(Date.now() - t0).toBeLessThan(1_000);
  }, 20_000);
});
