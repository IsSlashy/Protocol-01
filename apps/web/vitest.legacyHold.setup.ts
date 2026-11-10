/**
 * Test setup only, a stopgap of the pool-core lane "hold" (finding F12, founder D39 to D45 of 2026-11-10) for part 2,
 * which owns /app and its tests. The suites of lib/ that run real flows against the core (a deposit, then a payment in
 * one go) were written before the wallet held a payment from money just added; under the hold each of those payments
 * waits for up to 20 other deposits and up to 7 days. Until part 2 moves them to ripened money or to the forced send,
 * they run with the hold pinned open: the count draw 0, the time draw 0, the plain request rule. Same idea and same
 * values as packages/pool-core/test/setupLegacyHold.ts. Nothing here is shipped, and the core has no such switch.
 *
 * A test file whose name contains "hold" is left alone: it meets the real hold.
 */
import { expect, vi } from 'vitest';

const path = (expect.getState().testPath ?? '').replace(/\\/g, '/');
const name = path.slice(path.lastIndexOf('/') + 1);

if (!/hold/i.test(name)) {
  vi.doMock('../../packages/pool-core/src/constants', async () => ({
    ...(await vi.importActual<Record<string, unknown>>('../../packages/pool-core/src/constants')),
    HOLD_COUNT_MIN: 0,
    HOLD_COUNT_SPREAD: 0,
    HOLD_SPREAD_SECONDS: 1,
    HOLD_AFTER_REQUEST: 'as-any-deposit',
  }));
}
