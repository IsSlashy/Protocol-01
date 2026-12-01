// Ported on 2026-11-30 from the trial branch codex/devnet-enveloppes-20261129 (3f9db78c, packages/pool-core/test/syncRetry.test.ts):
// imports point at the envelope runtime, or at the shared ../../src modules it imports itself.
/**
 * Founder, production 2026-10-07 about 16:12 Paris: right after a landed send the balance card said "Syncing stopped:
 * the network did not answer in time". Vercel's production log has one 5xx in 13:55 to 14:25Z: GET /api/v2/mirror 500
 * at 14:11:14Z. A window read that fails inside the worker answers 503 (handlers.ts); a 500 is the worker's ?last=1, whose
 * finalized-slot read is not caught, and the wallet read ?last=1 once, with no retry. So one RPC hiccup of the worker
 * stopped the whole sync. Now the mirror client tries ?last=1 and every 5xx again, and the sync runner runs the sync
 * again by itself, with backoff, before it reports a network failure.
 */
import { describe, expect, it } from 'vitest';
import { httpMirror, type FetchLike } from '../src/transport/http';
import { syncRunner } from '../src/easy';

const reply = (status: number, body: unknown = {}): Awaited<ReturnType<FetchLike>> => ({
  ok: status >= 200 && status < 300,
  status,
  arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
  json: async () => body,
});

describe('the mirror client tries a server error again', () => {
  it('?last=1 answering 500 once is read again, not failed', async () => {
    let n = 0;
    const f: FetchLike = async () => (++n === 1 ? reply(500) : reply(200, { epoch: '1316' }));
    expect(await httpMirror('https://x.test', f, { retryMs: 1 }).lastCompletedEpoch()).toBe(1316n);
    expect(n).toBe(2);
  });

  it('a window answering 502 or 504 is read again; a 404 still is not', async () => {
    let n = 0;
    const f: FetchLike = async () => (++n === 1 ? reply(502) : n === 2 ? reply(504) : reply(200));
    expect(Array.from(await httpMirror('https://x.test', f, { retryMs: 1 }).window(7n))).toEqual([1, 2, 3]);
    expect(n).toBe(3);
    let k = 0;
    const g: FetchLike = async () => (k++, reply(404));
    await expect(httpMirror('https://x.test', g, { retryMs: 1 }).lastCompletedEpoch()).rejects.toThrow(/404/);
    expect(k).toBe(1);
  });
});

describe('the sync runner runs again by itself before it says the network stopped', () => {
  it('a network failure, then a good run: it ends synced and never shows failed', async () => {
    let calls = 0;
    const phases: string[] = [];
    const r = syncRunner({
      sync: async () => {
        if (++calls === 1) throw new Error('mirror: HTTP 500');
      },
      held: () => 0n,
      retryMs: [5, 5],
      onChange: () => phases.push(r.state().phase),
    });
    await r.run();
    expect(calls).toBe(2);
    expect(r.state()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    expect(phases).not.toContain('failed');
  });

  it('after its retries it reports the network failure (the Try again button is the fallback)', async () => {
    let calls = 0;
    const r = syncRunner({ sync: async () => { calls++; throw new Error('fetch failed'); }, held: () => 0n, retryMs: [5, 5], onChange: () => {} });
    await expect(r.run()).rejects.toThrow(/fetch failed/);
    expect(calls).toBe(3);
    expect(r.state()).toMatchObject({ phase: 'failed', error: 'network' });
  });

  it('a failed check against the chain is not run again by itself', async () => {
    let calls = 0;
    const check = Object.assign(new Error('accumulator mismatch'), { name: 'SyncError' });
    const r = syncRunner({ sync: async () => { calls++; throw check; }, held: () => 0n, retryMs: [5, 5], onChange: () => {} });
    await expect(r.run()).rejects.toThrow(/accumulator/);
    expect(calls).toBe(1);
    expect(r.state()).toMatchObject({ phase: 'failed', error: 'check' });
  });

  it('a stalled attempt is run again too', async () => {
    let calls = 0;
    const r = syncRunner({
      sync: () => (++calls === 1 ? new Promise<void>(() => {}) : Promise.resolve()),
      held: () => 0n,
      stallMs: 50,
      retryMs: [5],
      onChange: () => {},
    });
    await r.run();
    expect(calls).toBe(2);
    expect(r.state().phase).toBe('synced');
  }, 10_000);
});
