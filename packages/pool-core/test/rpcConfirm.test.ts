/**
 * WP10 devnet finding (run-live-3d, 2026-10-05): a flow stalled after its chunks because one confirmation never
 * came (dropped transaction or missed WebSocket notification) and confirmed() had no poll and no deadline. Here the
 * WebSocket never notifies; only the HTTP status reads answer.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { connectionRpc, newMeter } from '../src/relayer/rpc.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

type Status = { slot: number; confirmations: number | null; err: unknown; confirmationStatus: string };
function statusServer(answers: () => 'none' | 'confirmed' | Status) {
  let reads = 0;
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
    reads += req.method === 'getSignatureStatuses' ? 1 : 0;
    const a = req.method === 'getSignatureStatuses' ? answers() : 'none';
    const value = a === 'confirmed' ? [{ slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] : a === 'none' ? [null] : [a];
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { context: { slot: 1 }, value } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { reads: () => reads };
}

describe('relayer confirmations (connectionRpc)', () => {
  it('a confirmation the WebSocket never reports is found by the status polls', async () => {
    let n = 0;
    const srv = statusServer(() => (++n >= 3 ? 'confirmed' : 'none'));
    const rpc = connectionRpc('t', 'http://127.0.0.1:9', () => newMeter(), 'ws://127.0.0.1:9', { pollMs: 50, timeoutMs: 5_000 });
    await expect(rpc.confirmed('1111111111111111111111111111111111111111111111111111111111111111')).resolves.toBeUndefined();
    expect(srv.reads()).toBeGreaterThanOrEqual(3);
  }, 20_000);

  it('a transaction that never lands fails at the deadline instead of holding the flow forever', async () => {
    statusServer(() => 'none');
    const rpc = connectionRpc('t', 'http://127.0.0.1:9', () => newMeter(), 'ws://127.0.0.1:9', { pollMs: 50, timeoutMs: 600 });
    await expect(rpc.confirmed('1111111111111111111111111111111111111111111111111111111111111111')).rejects.toThrow(/not confirmed/);
  }, 20_000);

  // verify:wp10:r3 V18: a status read showing a FAILED transaction must fail the flow, not count as confirmed
  it('a polled confirmed status that carries an error fails the flow', async () => {
    statusServer(() => ({ slot: 1, confirmations: 1, err: { InstructionError: [0, { Custom: 1 }] }, confirmationStatus: 'confirmed' }));
    const rpc = connectionRpc('t', 'http://127.0.0.1:9', () => newMeter(), 'ws://127.0.0.1:9', { pollMs: 50, timeoutMs: 5_000 });
    await expect(rpc.confirmed('1111111111111111111111111111111111111111111111111111111111111111')).rejects.toThrow(/Custom/);
  }, 20_000);

  // verify:wp10:r3 V19: a 'processed' status is not a confirmation (it can still be dropped on a fork)
  it("a polled 'processed' status does not settle the flow: it fails at the deadline", async () => {
    statusServer(() => ({ slot: 1, confirmations: 0, err: null, confirmationStatus: 'processed' }));
    const rpc = connectionRpc('t', 'http://127.0.0.1:9', () => newMeter(), 'ws://127.0.0.1:9', { pollMs: 50, timeoutMs: 600 });
    await expect(rpc.confirmed('1111111111111111111111111111111111111111111111111111111111111111')).rejects.toThrow(/not confirmed/);
  }, 20_000);
});
