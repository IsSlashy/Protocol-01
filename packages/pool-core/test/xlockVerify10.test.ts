/**
 * verify10-2026-10-18: the worker's X lock rules that its targeted mutants found unpinned (product right, tests silent):
 * a refused claim answers its outcome and zeros, never a box (V5); nothing the worker logs names the handle, an X id,
 * K2 or the salt (V15); X out of reach at the put stores nothing and says busy (V24).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore } from '../src/vault.js';
import { platformCsprng } from '../src/rng.js';
import { toHex } from '../src/felt.js';
import { createXLockStore, type XClient } from '../src/server/xlock.js';
import {
  encodeLockCancel, encodeLockClaim, encodeLockDummy, encodeLockPut, newLockDraft, newLockSession, pkceVerifier, xLockOwner, xLockOutcomeCode,
  xLockWalletKey, XLOCK_BOX_BYTES, XLOCK_CLAIM_ANSWER_BYTES, type XLockOutcome,
} from '../src/xlock.js';

const rng = platformCsprng;
const ALICE = '1449048327000000001';
const MALLORY = '1449048327000000002';
const WALLET = xLockWalletKey(new Uint8Array(32).fill(9));

/** X as a stand-in: the lookup and the login answer what the test says */
function fakeX(o: { lookup?: () => { id: string } | 'unknown' | 'error'; login?: () => { id: string } | 'refused' | 'error' }): XClient {
  return { userIdOf: async () => (o.lookup ? o.lookup() : { id: ALICE }), loginUserId: async () => (o.login ? o.login() : { id: ALICE }) };
}
function store(x: XClient) {
  const kv = new MemoryStore();
  const locks = createXLockStore({ store: kv, x, apps: new Map([['loofta', { clientId: 'c', clientSecret: 's', bearer: 'b' }]]), redirectUri: 'https://styx.cash/x/callback', sleep: async () => {} });
  return { kv, locks };
}
const claimBody = (draft: ReturnType<typeof newLockDraft>, session: Uint8Array) =>
  encodeLockClaim({ integrator: 'loofta', lockId: draft.lockId, salt: draft.salt, session, verifier: pkceVerifier(rng), code: 'code-from-x' });

afterEach(() => vi.restoreAllMocks());

describe('the worker\'s X lock, byte by byte (verify10)', () => {
  it('a refused claim answers its outcome byte and zeros only; a released one the box and zeros', async () => {
    let who: { id: string } | 'refused' | 'error' = { id: MALLORY };
    const { locks } = store(fakeX({ login: () => who }));
    const draft = newLockDraft('loofta', rng);
    expect((await locks.apply(encodeLockPut({ draft, owner: xLockOwner(WALLET, draft.lockId), handle: 'alice' }))).outcome).toBe('stored');
    const refusedAs = async (o: XLockOutcome) => {
      const s = newLockSession(rng);
      const r = await locks.apply(claimBody(draft, s.pub));
      expect(r.outcome).toBe(o);
      expect(r.answer.length).toBe(XLOCK_CLAIM_ANSWER_BYTES);
      expect(r.answer[0]).toBe(xLockOutcomeCode(o));
      expect(r.answer.subarray(1).every((b) => b === 0)).toBe(true);
    };
    await refusedAs('wrong-account');
    who = 'refused';
    await refusedAs('x-refused');
    who = 'error';
    await refusedAs('busy');
    who = { id: ALICE };
    const s = newLockSession(rng);
    const ok = await locks.apply(claimBody(draft, s.pub));
    expect(ok.outcome).toBe('released');
    expect(ok.answer.subarray(1, 1 + XLOCK_BOX_BYTES).some((b) => b !== 0)).toBe(true);
    expect(ok.answer.subarray(1 + XLOCK_BOX_BYTES).every((b) => b === 0)).toBe(true);
    await refusedAs('missing');
  });

  it('X out of reach at the put: busy, and nothing is stored', async () => {
    const { kv, locks } = store(fakeX({ lookup: () => 'error' }));
    const draft = newLockDraft('loofta', rng);
    const r = await locks.apply(encodeLockPut({ draft, owner: xLockOwner(WALLET, draft.lockId), handle: 'alice' }));
    expect(r.outcome).toBe('busy');
    expect(locks.size()).toBe(0);
    expect(await kv.keys()).toEqual([]);
  });

  it('nothing the worker logs names the handle, an X id, the lock id, K2, the salt or the owner token', async () => {
    const lines: string[] = [];
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')));
    let login: { id: string } = { id: MALLORY };
    const { locks } = store(fakeX({ login: () => login }));
    const draft = newLockDraft('loofta', rng);
    const owner = xLockOwner(WALLET, draft.lockId);
    await locks.apply(encodeLockPut({ draft, owner, handle: 'alice_handle_x' }));
    await locks.apply(encodeLockDummy());
    await locks.apply(claimBody(draft, newLockSession(rng).pub));
    login = { id: ALICE };
    await locks.apply(claimBody(draft, newLockSession(rng).pub));
    await locks.apply(encodeLockCancel({ lockId: draft.lockId, owner }));
    const all = lines.join('\n');
    for (const s of ['alice_handle_x', ALICE, MALLORY, toHex(draft.lockId), toHex(draft.k2), toHex(draft.salt), toHex(owner), 'code-from-x']) expect(all).not.toContain(s);
  });
});
