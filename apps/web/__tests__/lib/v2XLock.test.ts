/**
 * xlock2-2026-10-18: the X lock in the live wallet (lib/v2/live/adapter.ts). The lock put carries this wallet's owner
 * token for the drawn lock id; a send passes the draft on to the core; the take-back list gives a locked payment out
 * locked only; a cancel the worker confirms (deleted, or already gone) is kept in the vault, a refusal is not; without
 * the lock's route nothing is locked.
 */
import { describe, expect, it, vi } from 'vitest';
vi.unmock('@solana/web3.js');
import { liveWallet } from '@/lib/v2/live/adapter';
import type { RawStore } from '@/lib/v2/live/idbStore';

function rawStore(): RawStore {
  const m = new Map<string, unknown>();
  return {
    getAny: async (k) => m.get(k),
    putAny: async (k, v) => void m.set(k, v),
    get: async (k) => (m.get(k) instanceof Uint8Array ? (m.get(k) as Uint8Array) : undefined),
    put: async (k, v) => void m.set(k, v.slice()),
    delete: async (k) => void m.delete(k),
    keys: async () => [...m.keys()],
  };
}

const LOCK_ID = new Uint8Array(16).fill(4);
const OWNER = new Uint8Array(32).fill(8);
const DRAFT = { integrator: 'test', lockId: LOCK_ID, salt: new Uint8Array(32).fill(1), k2: new Uint8Array(32).fill(2) };

async function wallet(o: { xlock?: boolean; cancel?: string } = {}) {
  const core = {
    on: () => () => {},
    xLockOwner: vi.fn(() => OWNER),
    xLockCancelled: vi.fn(async () => {}),
    send: vi.fn(async () => ({ planId: 'p', attempts: 1, slot: 1n, nf1: new Uint8Array(32), cm: [new Uint8Array(32), new Uint8Array(32)], claimLink: 'styx-claim:x', lockedLink: 'styx-lock:y' })),
    claimRefunds: () => [
      { id: 'refund:aa', lamports: 1n, tExp: 9n, link: null, locked: { text: 'styx-lock:y', lockId: LOCK_ID, integrator: 'test', cancelled: false }, landed: true, claimed: false, refunded: false },
      { id: 'refund:bb', lamports: 2n, tExp: 9n, link: 'styx-claim:z', locked: null, landed: true, claimed: false, refunded: false },
    ],
  };
  const xlock = {
    lock: vi.fn(async (x: { owner: (id: Uint8Array) => Uint8Array }) => (x.owner(LOCK_ID), { outcome: 'stored' as const, draft: DRAFT })),
    dummy: vi.fn(async () => {}),
    cancel: vi.fn(async () => (o.cancel ?? 'deleted') as never),
    seal: vi.fn(), app: vi.fn(), claim: vi.fn(), pickup: vi.fn(),
  };
  const pb = { wallet: core, sync: async () => {}, syncState: () => ({ phase: 'idle' }), on: () => () => {} };
  const live = await liveWallet({ core: core as never, chainParams: null, medium: {} as never, store: rawStore(), plug: pb as never, xlock: o.xlock === false ? undefined : (xlock as never) });
  return { v: live.view(), core, xlock };
}

describe('the X lock in the live wallet', () => {
  it('the lock put with this wallet\'s owner token; the dummy; the send passes the draft to the core', async () => {
    const { v, core, xlock } = await wallet();
    const r = await v.xLock!({ integrator: 'test', handle: 'alice' });
    expect(r).toEqual({ outcome: 'stored', draft: DRAFT });
    expect(xlock.lock).toHaveBeenCalledWith(expect.objectContaining({ integrator: 'test', handle: 'alice' }));
    expect(core.xLockOwner).toHaveBeenCalledWith(LOCK_ID);
    await v.xLockDummy!();
    expect(xlock.dummy).toHaveBeenCalledTimes(1);
    const pp = { plan: {}, proofStartedAt: 0, cancel() {} };
    const sent = await v.send(pp as never, { mode: 'immediate', xLock: DRAFT });
    expect(core.send).toHaveBeenCalledWith(pp, { mode: 'immediate', xLock: DRAFT });
    expect(sent.lockedLink).toBe('styx-lock:y');
  });

  it('the take-back list: a locked one gives its locked text, never a free link', async () => {
    const { v } = await wallet();
    const [locked, free] = v.claimRefunds!();
    expect(locked.link).toBeNull();
    expect(locked.locked).toEqual({ text: 'styx-lock:y', lockId: LOCK_ID, cancelled: false });
    expect(free).toMatchObject({ link: 'styx-claim:z', locked: null });
  });

  it('a cancel the worker confirms is kept in the vault (deleted or already gone); a refusal is not', async () => {
    for (const [out, kept] of [['deleted', true], ['missing', true], ['taken', false], ['busy', false], ['error', false]] as const) {
      const { v, core, xlock } = await wallet({ cancel: out });
      expect(await v.cancelXLock!(LOCK_ID)).toBe(out);
      expect(xlock.cancel).toHaveBeenCalledWith({ lockId: LOCK_ID, owner: OWNER });
      if (kept) expect(core.xLockCancelled).toHaveBeenCalledWith('refund:aa');
      else expect(core.xLockCancelled).not.toHaveBeenCalled();
    }
  });

  it('without the lock\'s route: nothing to lock with, no dummy, no cancel', async () => {
    const { v } = await wallet({ xlock: false });
    expect(v.xLock).toBeUndefined();
    expect(v.xLockDummy).toBeUndefined();
    expect(v.cancelXLock).toBeUndefined();
  });
});
