/**
 * xlock2-2026-10-18: what the SDK frame needs of the X lock's core. The locked text sealed again from the draft the
 * vault keeps is the same text (so "Copy the link again" finds the same short link), and two notes under one link key
 * never share a nonce; the draft as the vault entry keeps it; the free send's dummy lock POST: the size of every lock
 * POST, nothing stored, no X call, no cap spent, and an answer that leaves as late as a put's (its wait drawn from the
 * recent lookups).
 */
import { describe, expect, it } from 'vitest';
import { createXLockStore, DUMMY_FIRST_MS, handleXLockPost, LOOKUP_RING, type XClient } from '../src/server/xlock.js';
import { ACK_BYTES, ACK_DELAY_MS } from '../src/relayer/submission.js';
import { MemoryStore } from '../src/vault.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { toHex } from '../src/felt.js';
import { encodeClaimLink, newLinkKey } from '../src/claim.js';
import {
  decodeLockBody, encodeLockDummy, encodeLockPut, lockClaimLink, lockDraftData, lockDraftOf, newLockDraft, readLockedLink,
  unlockClaimLink, xLockOwner, xLockWalletKey, XLOCK_BODY_BYTES,
} from '../src/xlock.js';
import { xLockClient } from '../src/transport/xlock.js';

const rng = platformCsprng;
const rb = (n: number) => randomBytes(rng, n);
const WALLET = xLockWalletKey(new Uint8Array(32).fill(9));
const APP = { clientId: 'test-client-id', clientSecret: 'test-client-secret', bearer: 'test-app-bearer' };

function claimLink(key = newLinkKey(rb).key, v = 2_500_000n): string {
  return encodeClaimLink({ v, psi: rb(64), r: rb(64), oRef: rb(32), tExp: 98_765_432n, key, cm: rb(32), rho: rb(32) });
}

/** an X whose lookup takes `ms` and counts its calls */
function slowX(ms: () => number) {
  const calls: string[] = [];
  const x: XClient = {
    async userIdOf(_app, handle) {
      calls.push(`lookup ${handle}`);
      await new Promise((r) => setTimeout(r, ms()));
      return { id: '1449048327000000001' };
    },
    async loginUserId() {
      calls.push('login');
      return 'refused';
    },
  };
  return { x, calls };
}

describe('the locked text, sealed again from the vault', () => {
  it('one claim link and one draft give one text, every time; it opens with K2 to that link', () => {
    const text = claimLink();
    const draft = newLockDraft('test', rng);
    const a = lockClaimLink(text, draft);
    expect(lockClaimLink(text, draft)).toBe(a);
    expect(lockClaimLink(text, { ...draft, lockId: draft.lockId.slice(), salt: draft.salt.slice(), k2: draft.k2.slice() })).toBe(a);
    expect(unlockClaimLink(readLockedLink(a)!, draft.k2)).toBe(text);
  });

  it('two notes under one link key (two attempts of one payment) never share a nonce, and each opens to its own link', () => {
    const { key } = newLinkKey(rb);
    const draft = newLockDraft('test', rng);
    const [t1, t2] = [claimLink(key), claimLink(key)];
    const [v1, v2] = [readLockedLink(lockClaimLink(t1, draft))!, readLockedLink(lockClaimLink(t2, draft))!];
    // the same K and the same draft: the same K1, so the same inner key
    expect(toHex(v1.k1)).toBe(toHex(v2.k1));
    expect(toHex(v1.nonce)).not.toBe(toHex(v2.nonce));
    expect(unlockClaimLink(v1, draft.k2)).toBe(t1);
    expect(unlockClaimLink(v2, draft.k2)).toBe(t2);
  });

  it('the draft as the vault entry keeps it, and back; a damaged or absent one is no draft', () => {
    const draft = newLockDraft('loofta', rng);
    const data = lockDraftData(draft);
    expect(Object.keys(data).sort()).toEqual(['xlI', 'xlK', 'xlL', 'xlS']);
    const back = lockDraftOf(data)!;
    expect([back.integrator, toHex(back.lockId), toHex(back.salt), toHex(back.k2)]).toEqual([draft.integrator, toHex(draft.lockId), toHex(draft.salt), toHex(draft.k2)]);
    expect(lockDraftOf({})).toBeNull();
    expect(lockDraftOf({ ...data, xlK: data.xlK.slice(2) })).toBeNull();
    expect(lockDraftOf({ ...data, xlI: 'Loofta' })).toBeNull();
    expect(lockDraftOf({ ...data, xlL: data.xlL.toUpperCase() })).toBeNull();
  });
});

describe('the free send\'s dummy lock POST', () => {
  it('the size of every lock POST; only zeros after its op; it names nothing', () => {
    const d = encodeLockDummy();
    const p = encodeLockPut({ draft: newLockDraft('test', rng), owner: rb(32), handle: '@alice' });
    expect(d.length).toBe(XLOCK_BODY_BYTES);
    expect(p.length).toBe(XLOCK_BODY_BYTES);
    expect(decodeLockBody(d)).toEqual({ op: 'dummy' });
    const bent = d.slice();
    bent[700] = 1;
    expect(decodeLockBody(bent)).toBeNull();
  });

  it('at the worker: nothing stored, no X call, no cap spent, a 64-byte answer', async () => {
    const kv = new MemoryStore();
    const { x, calls } = slowX(() => 5);
    const locks = createXLockStore({ store: kv, x, redirectUri: 'https://styx.cash/x/callback', apps: new Map([['test', APP]]), opsPerHour: 1, xCallsPerDay: 1, sleep: async () => {} });
    for (let i = 0; i < 5; i++) {
      const r = await locks.apply(encodeLockDummy());
      expect(r.answer.length).toBe(ACK_BYTES);
    }
    expect(await kv.keys()).toEqual([]);
    expect(calls).toEqual([]);
    // the one put the caps allow still goes through after five dummies
    const draft = newLockDraft('test', rng);
    expect((await locks.apply(encodeLockPut({ draft, owner: xLockOwner(WALLET, draft.lockId), handle: '@alice' }))).outcome).toBe('stored');
    expect(locks.size()).toBe(1);
  });

  it('its wait is one of the recent lookups (the last 32), or a first draw before any', async () => {
    const asked: number[] = [];
    let lookupMs = 0;
    const { x } = slowX(() => lookupMs);
    const locks = createXLockStore({
      store: new MemoryStore(), x, redirectUri: 'https://styx.cash/x/callback', apps: new Map([['test', APP]]),
      sleep: async (ms) => void asked.push(ms),
    });
    for (let i = 0; i < 20; i++) await locks.apply(encodeLockDummy());
    for (const ms of asked) {
      expect(ms).toBeGreaterThanOrEqual(DUMMY_FIRST_MS[0]);
      expect(ms).toBeLessThanOrEqual(DUMMY_FIRST_MS[1]);
    }
    expect(new Set(asked).size).toBeGreaterThan(1);
    // 40 puts whose lookups take 20, 21, ... ms: a dummy waits as long as one of the last 32
    const seen: number[] = [];
    for (let i = 0; i < LOOKUP_RING + 8; i++) {
      lookupMs = 20 + i;
      const t0 = Date.now();
      const draft = newLockDraft('test', rng);
      await locks.apply(encodeLockPut({ draft, owner: xLockOwner(WALLET, draft.lockId), handle: '@alice' }));
      seen.push(Date.now() - t0);
    }
    asked.length = 0;
    for (let i = 0; i < 40; i++) await locks.apply(encodeLockDummy());
    const lo = 20 + 8 - 2;
    for (const ms of asked) expect(ms).toBeGreaterThanOrEqual(lo);
    expect(Math.max(...asked)).toBeLessThanOrEqual(Math.max(...seen) + 5);
  });

  it('measured through the POST handler: with a 300 ms lookup a put and a dummy answer at the same time within reason', async () => {
    const { x } = slowX(() => 280 + Math.floor(Math.random() * 40));
    const locks = createXLockStore({ store: new MemoryStore(), x, redirectUri: 'https://styx.cash/x/callback', apps: new Map([['test', APP]]) });
    const time = async (body: Uint8Array) => {
      const t0 = Date.now();
      const r = await handleXLockPost(locks, { method: 'POST', body });
      expect((r.body as Uint8Array).length).toBe(ACK_BYTES);
      return Date.now() - t0;
    };
    const puts: number[] = [];
    const dummies: number[] = [];
    for (let i = 0; i < 6; i++) {
      const draft = newLockDraft('test', rng);
      puts.push(await time(encodeLockPut({ draft, owner: xLockOwner(WALLET, draft.lockId), handle: '@alice' })));
      dummies.push(await time(encodeLockDummy()));
    }
    const median = (a: number[]) => [...a].sort((p, q) => p - q)[a.length >> 1];
    // the measure the report states: both above the 250 ms floor, their medians within 60 ms of each other
    for (const ms of [...puts, ...dummies]) expect(ms).toBeGreaterThanOrEqual(ACK_DELAY_MS - 5);
    expect(Math.abs(median(puts) - median(dummies))).toBeLessThan(60);
    console.log(`xlock2 timing: put ms ${puts.join(',')}; dummy ms ${dummies.join(',')}`);
  });

  it('the client: one sealed POST of the dummy body, its answer not read, never a throw', async () => {
    const sent: Uint8Array[] = [];
    const c = xLockClient({ post: async (b) => (sent.push(b), new Uint8Array(ACK_BYTES)), read: null });
    await c.dummy();
    expect(sent.length).toBe(1);
    expect(decodeLockBody(sent[0])).toEqual({ op: 'dummy' });
    await expect(xLockClient({ post: async () => { throw new Error('down'); }, read: null }).dummy()).resolves.toBeUndefined();
    await expect(xLockClient({ post: null, read: null }).dummy()).resolves.toBeUndefined();
  });
});
