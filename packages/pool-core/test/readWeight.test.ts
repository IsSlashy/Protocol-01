/**
 * Audit 2026-12-04 (W-5, founder decision of 2026-12-04): the read path's hourly cap counted one request as one,
 * whatever it held, so a request of 20 getProgramAccounts (the scan an RPC charges most for) cost the cap what one
 * getSlot did. A batch now counts each of its calls, getProgramAccounts counts 10, and the default cap is 200,000
 * weighted calls an hour (the 20,000 requests it was, times 10).
 */
import { describe, expect, it } from 'vitest';
import { createReadGuard, handleRead, READ_CALL_WEIGHT, READ_PER_HOUR_DEFAULT, readWeight } from '../src/server/read';

const enc = (x: unknown) => new TextEncoder().encode(JSON.stringify(x));
const call = (method: string, params: unknown[] = []) => ({ jsonrpc: '2.0', id: 1, method, params });
const up = async () => ({ status: 200, body: '{"jsonrpc":"2.0","id":1,"result":7}' });
const batch = (method: string, n: number) => enc(Array.from({ length: n }, () => call(method)));

describe('W-5: the read cap counts calls, not requests', () => {
  it('a batch of 20 counts 20: with a cap of 25 the second batch of 20 is refused, a single call still passes', async () => {
    const guard = createReadGuard({ perHour: 25, maxInFlight: 10, now: () => 0 });
    expect((await handleRead({ upstream: up, guard }, { method: 'POST', body: batch('getSlot', 20) })).status).toBe(200);
    expect((await handleRead({ upstream: up, guard }, { method: 'POST', body: batch('getSlot', 20) })).status).toBe(429);
    for (let i = 0; i < 5; i++) expect((await handleRead({ upstream: up, guard }, { method: 'POST', body: enc(call('getSlot')) })).status).toBe(200);
    expect((await handleRead({ upstream: up, guard }, { method: 'POST', body: enc(call('getSlot')) })).status).toBe(429);
  });

  it('getProgramAccounts counts 10: two of them in a batch fill a cap of 20; the next hour the count starts again', async () => {
    let now = 0;
    const guard = createReadGuard({ perHour: 20, maxInFlight: 10, now: () => now });
    expect((await handleRead({ upstream: up, guard }, { method: 'POST', body: batch('getProgramAccounts', 2) })).status).toBe(200);
    expect((await handleRead({ upstream: up, guard }, { method: 'POST', body: enc(call('getSlot')) })).status).toBe(429);
    now += 3_600_000;
    expect((await handleRead({ upstream: up, guard }, { method: 'POST', body: batch('getProgramAccounts', 2) })).status).toBe(200);
  });

  it('the weights: 1 per call, 10 per getProgramAccounts, a mixed batch adds them up', () => {
    expect(READ_CALL_WEIGHT.getProgramAccounts).toBe(10);
    expect(readWeight([{ method: 'getSlot' }])).toBe(1);
    expect(readWeight([{ method: 'getProgramAccounts' }, { method: 'getBalance' }, { method: 'getProgramAccounts' }])).toBe(21);
    // an inherited property name is not a weight
    expect(readWeight([{ method: 'constructor' }, { method: 'toString' }])).toBe(2);
  });

  it('the default cap is 200,000 weighted calls: 1,000 requests of 20 getProgramAccounts fill it, the next is refused', async () => {
    expect(READ_PER_HOUR_DEFAULT).toBe(200_000);
    const guard = createReadGuard({ maxInFlight: 10, now: () => 0 });
    for (let i = 0; i < 1_000; i++) expect(guard.enter(200)).toBe('ok'), guard.leave();
    expect(guard.enter(200)).toBe('hourly-cap');
    expect(guard.enter(1)).toBe('hourly-cap');
  });

  it('a weight that is not a positive whole number counts as 1, never as less', () => {
    const guard = createReadGuard({ perHour: 2, maxInFlight: 10, now: () => 0 });
    expect(guard.enter(0)).toBe('ok'); guard.leave();
    expect(guard.enter(-5)).toBe('ok'); guard.leave();
    expect(guard.enter(0.5)).toBe('hourly-cap');
  });
});
