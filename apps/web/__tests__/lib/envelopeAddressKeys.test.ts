/**
 * D76 (founder 2026-11-30): the envelope wallet draws its Styx addresses from its own pool secret. The screen records
 * keep the address made at the first open, so an address made before D76 (from the words' secret itself, the same as
 * the classic pool's for the same words) is replaced by a new one the next time the wallet opens. Payments to the old
 * one are still found (pool-core envelope-runtime/test/poolKeys.test.ts). A current address is kept, and so is any
 * address when the core cannot tell (a closed vault).
 */
import { describe, expect, it, vi } from 'vitest';
import { ADDRESS_KEY, liveWallet } from '@/envelope-runtime/lib/v2/live/adapter';
import type { RawStore } from '@/envelope-runtime/lib/v2/live/idbStore';

const OLD = 'O'.repeat(1_671);
const NEW = 'N'.repeat(1_671);

function rawStore(): RawStore & { m: Map<string, unknown> } {
  const m = new Map<string, unknown>();
  return {
    m,
    getAny: async (k) => m.get(k),
    putAny: async (k, v) => void m.set(k, v),
    get: async (k) => (m.get(k) instanceof Uint8Array ? (m.get(k) as Uint8Array) : undefined),
    put: async (k, v) => void m.set(k, v.slice()),
    delete: async (k) => void m.delete(k),
    keys: async () => [...m.keys()],
  };
}

/** the adapter around an open plug-and-play balance whose core says which address is current */
async function open(store: RawStore, isCurrentStatic: (text: string) => boolean, made: () => Promise<{ d: number; text: string }> = async () => ({ d: 2, text: NEW })) {
  const staticAddress = vi.fn(made);
  const core = { on: () => () => {}, staticAddress, isCurrentStatic, shortLinksDone: () => [], syncVerified: () => true };
  const pb = { wallet: core, sync: async () => {}, syncState: () => ({ phase: 'idle' }), on: () => () => {} };
  const live = await liveWallet({ core: core as never, chainParams: null, medium: {} as never, store, plug: pb as never });
  await vi.waitFor(() => expect(live.view().address?.()).not.toBe(''));
  return { live, staticAddress };
}

describe('the envelope wallet shows an address of its own pool keys (D76)', () => {
  it('an address kept from before is replaced once; the new one is kept after', async () => {
    const store = rawStore();
    store.m.set(ADDRESS_KEY, OLD);
    const first = await open(store, (t) => t === NEW);
    expect(first.staticAddress).toHaveBeenCalledTimes(1);
    expect(first.live.view().address?.()).toBe(NEW);
    expect(store.m.get(ADDRESS_KEY)).toBe(NEW);
    const again = await open(store, (t) => t === NEW);
    expect(again.staticAddress).not.toHaveBeenCalled();
    expect(again.live.view().address?.()).toBe(NEW);
  });

  it('a new address that cannot be made now (a backup is due) leaves the kept one on screen', async () => {
    const store = rawStore();
    store.m.set(ADDRESS_KEY, OLD);
    const due = await open(store, (t) => t === NEW, async () => { throw Object.assign(new Error('back up the wallet before adding new notes'), { code: 'backup' }); });
    expect(due.staticAddress).toHaveBeenCalledTimes(1);
    expect(due.live.view().address?.()).toBe(OLD);
    expect(store.m.get(ADDRESS_KEY)).toBe(OLD);
    // once the backup is done, the next open replaces it
    const later = await open(store, (t) => t === NEW);
    expect(later.staticAddress).toHaveBeenCalledTimes(1);
    expect(later.live.view().address?.()).toBe(NEW);
  });

  it('a core that cannot tell (closed vault) keeps the address shown', async () => {
    const store = rawStore();
    store.m.set(ADDRESS_KEY, OLD);
    const kept = await open(store, () => { throw new Error('static address: wallet not open'); });
    expect(kept.staticAddress).not.toHaveBeenCalled();
    expect(kept.live.view().address?.()).toBe(OLD);
    expect(store.m.get(ADDRESS_KEY)).toBe(OLD);
  });
});
