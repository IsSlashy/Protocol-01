/**
 * Founder pick 2026-10-15 (speed2 item 7): the v1 pool scan runs on demand only ("Look for my old v1 funds"). The notes
 * that scan finds must stay usable exactly as when the page scanned at every open: the real v1 bridge (its privacy
 * worker calls stubbed) feeds the real client core; before the scan the core holds no v1 note, after it the note is in
 * the balance and a payment it covers is routed through migrate_v1.
 */
import { describe, expect, it, vi } from 'vitest';
import { crowd, world } from '../../../../../packages/pool-core/test/world';

const SOL = 1_000_000_000n;
const scans = vi.hoisted(() => ({ chain: 0, local: 0 }));
// privacy-2026-11 fix 11: the v1 identity (meta) each chain scan was made with
const metas = vi.hoisted(() => [] as string[]);

vi.mock('@/lib/privacy/shieldClient', () => ({
  loadEncryptedNotes: async () => [],
  mergeScanWithLocal: (chain: unknown[]) => chain,
  scanPoolLocal: async () => { scans.local++; return { notes: [] }; },
  // the privacy worker's walk of the v1 pools: one unspent 1 SOL note of this wallet
  scanPool: async (meta: string) => {
    scans.chain++;
    metas.push(meta);
    return { notes: [{ token: 'SOL', denomination: 1, leafIndex: 4, pool: 'pool-1', spent: false, spentKnown: true }], shieldedBalance: 1, poolSizes: [], complete: true };
  },
}));
vi.mock('@/lib/privacy/workerClient', () => ({ poolRequest: async () => { throw new Error('not exercised'); } }));

const { v1Bridge } = await import('./v1Bridge');

describe('the v1 notes the on-demand scan finds are usable (founder pick 2026-10-15)', () => {
  it('none before the scan; after it, the note is in the balance and a payment it covers goes through migrate_v1', async () => {
    const W = world();
    const bridge = v1Bridge('meta', 'owner');
    const A = W.mk({ v1Notes: () => bridge.list() });
    const B = W.mk();
    await A.wal.create(); await B.wal.create();
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: SOL / 2n });
    const route = () => {
      try {
        return A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: SOL / 2n }).route;
      } catch (e) {
        return { route: 'refused', reason: (e as { code?: string }).code };
      }
    };
    expect(A.wal.balance().v1.lamports).toBe(0n);
    expect((route() as { migration?: unknown }).migration).toBeFalsy();
    expect(scans).toEqual({ chain: 0, local: 0 });

    // "Look for my old v1 funds"
    expect(await bridge.refresh()).toEqual([{ id: '1:4', lamports: SOL }]);
    expect(scans).toEqual({ chain: 1, local: 1 });
    expect(A.wal.balance().v1.lamports).toBe(SOL);
    const after = route() as { route: string; migration?: { v1NoteId: string } };
    expect(after.route).toBe('v2');
    expect(after.migration?.v1NoteId).toBe('1:4');
  }, 120_000);
});

describe('privacy-2026-11 fix 11 (plan review P7): the bridge of a balance opened without the v1 identity', () => {
  it('holds no note and reads nothing until the identity is given, then reads with it, and never lists notes under another', async () => {
    const { lazyV1Bridge } = await import('./v1Bridge');
    let meta: string | null = null;
    const chainBefore = scans.chain;
    const b = lazyV1Bridge(() => meta, 'owner');
    expect(b.ready()).toBe(false);
    expect(b.list()).toEqual([]);
    await expect(b.refresh()).rejects.toThrow(/signature was not given/);
    await expect(b.prover.proveToRecipient('1:4', null as never, null as never)).rejects.toThrow(/signature was not given/);
    expect(scans.chain).toBe(chainBefore);
    // "Look for my old v1 funds" asked the identity: the bridge reads with it
    meta = 'meta-A';
    expect(b.ready()).toBe(true);
    expect(await b.refresh()).toEqual([{ id: '1:4', lamports: SOL }]);
    expect(metas.at(-1)).toBe('meta-A');
    expect(b.list()).toEqual([{ id: '1:4', lamports: SOL }]);
    // another identity: a bridge of its own, which holds nothing until it read
    meta = 'meta-B';
    expect(b.list()).toEqual([]);
    await b.refresh();
    expect(metas.at(-1)).toBe('meta-B');
    expect(scans.chain).toBe(chainBefore + 2);
  });
});
