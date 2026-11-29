import { describe, expect, it } from 'vitest';
import { liveWallet } from '@/lib/v2/live/adapter';
import type { ChosenMedium } from '@/lib/v2/live/backupMedia';
import type { RawStore } from '@/lib/v2/live/idbStore';
import { sealedRecords, WrongLocalKeyError } from '../../../../packages/pool-core/src/easy';

/**
 * privacy-2026-11 fix 4: a balance made the earlier way kept the screens' records (the Styx address, a scheduled send,
 * the guard decisions) in clear beside its master secret. Sealed at open with it, the adapter moves them into the
 * sealed records of the same local key, and reads them from there.
 */

const KEY = new Uint8Array(32).fill(0xa1);

function rawStore(init: Record<string, unknown> = {}): RawStore & { m: Map<string, unknown> } {
  const m = new Map<string, unknown>(Object.entries(init));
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

const core = {
  on: () => () => {},
  unlock: async () => {},
  vault: () => ({ writePending: async () => {}, restoreTest: async () => [] }),
  sync: () => new Promise<void>(() => {}),
  replica: { nextEpoch: 0n },
  poolParams: () => {
    throw new Error('locked');
  },
};

describe('privacy-2026-11 fix 4: the earlier balance\'s screen records', () => {
  it('move into the sealed records of the same key; no clear row is left; another key reads nothing', async () => {
    const store = rawStore({ 'wallet:ms': new Uint8Array(72).fill(7), 'v2:backup-target': 'download', 'v2:static-address': 'styx1-the-address', 'v2:flow-record': [{ kind: 'guardDecision', payment: 'p' }] });
    const records = sealedRecords(store, KEY);
    await liveWallet({ core: core as never, chainParams: null, medium: { target: () => 'download' } as unknown as ChosenMedium, store, records });
    expect(store.m.has('v2:static-address')).toBe(false);
    expect(store.m.has('v2:flow-record')).toBe(false);
    expect(JSON.parse(new TextDecoder().decode(await records.get('static-address')))).toBe('styx1-the-address');
    expect(JSON.parse(new TextDecoder().decode(await records.get('flow-record')))).toEqual([{ kind: 'guardDecision', payment: 'p' }]);
    for (const v of store.m.values()) if (v instanceof Uint8Array) expect(new TextDecoder().decode(v)).not.toContain('styx1-the-address');
    await expect(sealedRecords(store, new Uint8Array(32).fill(0xb2)).get('static-address')).rejects.toBeInstanceOf(WrongLocalKeyError);
  });

  it('positive control: without the sealed records, they stay in clear (the earlier way)', async () => {
    const store = rawStore({ 'wallet:ms': new Uint8Array(32).fill(7), 'v2:backup-target': 'download', 'v2:static-address': 'styx1-the-address' });
    await liveWallet({ core: core as never, chainParams: null, medium: { target: () => 'download' } as unknown as ChosenMedium, store });
    expect(store.m.get('v2:static-address')).toBe('styx1-the-address');
  });
});
