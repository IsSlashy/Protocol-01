import { describe, expect, it } from 'vitest';
import { liveWallet } from '@/lib/v2/live/adapter';
import type { ChosenMedium } from '@/lib/v2/live/backupMedia';
import type { RawStore } from '@/lib/v2/live/idbStore';

/** privacy-2026-11 fix 5: the screens read the core's amount of the next move (pool-core moveAmount) through the view */
describe('privacy-2026-11 fix 5: the view gives the core\'s next move', () => {
  it('passes it through, null included', async () => {
    const m = new Map<string, unknown>();
    const store: RawStore = {
      getAny: async (k) => m.get(k), putAny: async (k, v) => void m.set(k, v), get: async () => undefined, put: async (k, v) => void m.set(k, v),
      delete: async (k) => void m.delete(k), keys: async () => [...m.keys()],
    };
    let next: bigint | null = 1_499_350_000n;
    const core = { on: () => () => {}, sync: () => new Promise<void>(() => {}), replica: { nextEpoch: 0n }, moveAmount: () => next, poolParams: () => { throw new Error('locked'); } };
    const live = await liveWallet({ core: core as never, chainParams: null, medium: { target: () => null } as unknown as ChosenMedium, store });
    expect(live.view().moveAmount?.()).toBe(1_499_350_000n);
    next = null;
    expect(live.view().moveAmount?.()).toBeNull();
  });
});
