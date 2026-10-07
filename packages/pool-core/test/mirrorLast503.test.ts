/**
 * 2026-10-07: the worker answered a bare 500 when the chain read behind ?last=1 failed (production log 14:11:14Z), so a
 * wallet stopped its sync on one transient RPC error. It must answer 503 like a failed window build, which the wallet retries.
 */
import { describe, expect, it } from 'vitest';
import { handleMirror } from '../src/server/handlers';

describe('worker mirror ?last=1', () => {
  it('answers 503, not a thrown 500, when the chain read fails', async () => {
    const mirror = {
      lastCompletedEpoch: async () => { throw new Error('rpc: fetch failed'); },
      window: async () => { throw new Error('not used'); },
    };
    const r = await handleMirror(mirror as never, new URLSearchParams('last=1'));
    expect(r.status).toBe(503);
  });

  it('still answers the epoch when the read works', async () => {
    const mirror = { lastCompletedEpoch: async () => 1234n, window: async () => new Uint8Array(0) };
    const r = await handleMirror(mirror as never, new URLSearchParams('last=1'));
    expect(r.status).toBe(200);
    expect(JSON.parse(String(r.body))).toEqual({ epoch: '1234' });
  });
});
