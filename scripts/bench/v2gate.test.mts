/** D-V19 gate arithmetic (node --test scripts/bench/v2gate.test.mts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noWait, reportFlow, reportLines, type V2Sample } from './v2gate.mts';

const pay = (userMs: number, rpcWaitMs: number, extra: Partial<V2Sample> = {}): V2Sample => ({ flow: 'payment-internal', userMs, rpcWaitMs, count429: rpcWaitMs > 0 ? 1 : 0, ...extra });

test('the gate compares the median without the RPC-limit wait', () => {
  // real user time 6.5 s, of which 2 s of 429 backoff: 4.5 s without it, the gate passes
  const xs = Array.from({ length: 30 }, () => pay(6_500, 2_000, { proveTotalMs: 9_000, proveAfterClickMs: 1_000 }));
  const r = reportFlow('payment-internal', xs);
  assert.equal(r.gate!.pass, true);
  assert.equal(r.gate!.medianNoWaitMs, 4_500);
  assert.equal(r.user.median, 6_500);
  assert.equal(r.count429, 30);
  const lines = reportLines('Helius Developer plan', [r]);
  assert.match(lines[0], /Helius Developer plan/);
  assert.match(lines[1], /real user time median 6500 ms/);
  assert.match(lines[2], /whole proving time median 9000 ms \(after the click 1000 ms\)/);
});

test('N below 30 never passes', () => {
  const r = reportFlow('payment-internal', Array.from({ length: 29 }, () => pay(1_000, 0)));
  assert.equal(r.gate!.pass, false);
  assert.match(r.gate!.reason!, /N = 29/);
});

test('deposit limit is 1 s; the discreet send is outside the gate', () => {
  const dep = Array.from({ length: 30 }, (_, i) => ({ flow: 'deposit' as const, userMs: 900 + i * 10, rpcWaitMs: 0, count429: 0 }));
  assert.equal(reportFlow('deposit', dep).gate!.pass, false); // median 1,045 ms
  const disc = Array.from({ length: 3 }, () => ({ flow: 'payment-discreet' as const, userMs: 400_000, rpcWaitMs: 0, count429: 0 }));
  assert.equal(reportFlow('payment-discreet', disc).gate, null);
});

test('a wait larger than the sample is refused', () => {
  assert.throws(() => noWait(pay(100, 200)));
});
