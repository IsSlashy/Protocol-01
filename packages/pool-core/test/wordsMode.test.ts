/**
 * Words mode (founder picks 2026-10-15; wallet-2026-11-04): a private balance opened with the 24 words alone, no browser
 * wallet. The local key and the store name come from the words; a new balance is made silently from new words, typed
 * words reopen the same store or, on a device that keeps none, bring the balance back from the pool.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { handleMirror } from '../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryStore } from '../src/vault.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { DEFAULT_POOL_PARAMS } from '../src/constants.js';
import { toHex } from '../src/felt.js';
import { msFromWords, wordsLocalKey, wordsStoreTag } from '../src/keys.js';
import { openPrivateBalance, openWordsBalance, RestoreMismatchError, RestoreRefusedError, WORDS_STORE_PREFIX, wordsSession, WrongLocalKeyError } from '../src/easy.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SOL = 1_000_000_000n;

function setting() {
  const sim = new SimPool(w, h);
  const mirror = sim.mirror();
  const fetchFn: FetchLike = async (url) => {
    const u = new URL(url);
    if (u.pathname !== '/api/v2/mirror') throw new Error(`not served here: ${u.pathname}`);
    const r = await handleMirror(mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  const deps = {
    w, mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: { ...sim.chain(), params: async () => DEFAULT_POOL_PARAMS },
    pool: { config: sim.config, deployment: sim.deployment }, now: () => sim.unixTs,
  };
  const depositor = () => {
    const a = new PublicKey(randomBytes(platformCsprng, 32));
    return { address: a.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => sim.deposit(a.toBytes(), door, x) };
  };
  return { sim, deps, depositor };
}

describe('words mode: the session', () => {
  it('new words from the CSPRNG; typed words give back the same store and local key', () => {
    const a = wordsSession();
    expect(a.typed).toBe(false);
    expect(a.words).toHaveLength(24);
    const ms = msFromWords(a.words);
    expect(toHex(a.ms)).toBe(toHex(ms));
    expect(a.storeName).toBe(WORDS_STORE_PREFIX + toHex(wordsStoreTag(ms)));
    expect(a.storeName).toMatch(/^styx-v2-wb-[0-9a-f]{16}$/);
    expect(toHex(a.localKey)).toBe(toHex(wordsLocalKey(ms)));
    const again = wordsSession({ words: a.words });
    expect(again.typed).toBe(true);
    expect(again.storeName).toBe(a.storeName);
    expect(toHex(again.localKey)).toBe(toHex(a.localKey));
    const b = wordsSession();
    expect(b.storeName).not.toBe(a.storeName);
    expect(toHex(b.localKey)).not.toBe(toHex(a.localKey));
  });

  it('words that are not 24 valid words are refused', () => {
    const e = (() => { try { wordsSession({ words: Array.from({ length: 24 }, () => 'abandon') }); } catch (x) { return x; } })();
    expect(e).toBeInstanceOf(RestoreRefusedError);
    expect((e as RestoreRefusedError).code).toBe('invalid-words');
    expect(() => wordsSession({ words: wordsSession().words.slice(0, 23) })).toThrow(RestoreRefusedError);
  });
});

describe('words mode: open', () => {
  it('silent creation from the new words; the store holds nothing in the clear; the typed words reopen it', async () => {
    const S = setting();
    const s = wordsSession();
    const storage = new MemoryStore();
    const pb = await openWordsBalance({ deps: S.deps, storage, session: s });
    expect(pb.created).toBe(true);
    expect(pb.wallet.mode()).toBe('recoverable');
    expect(await pb.words()).toEqual(s.words);
    expect(pb.backup().wordsNoted).toBe(false);
    await pb.sync();
    await pb.wallet.deposit(SOL, S.depositor());
    S.sim.endEpoch();
    await pb.sync();
    expect(pb.wallet.balance().totalLamports).toBe(SOL);
    await pb.records.put('screen', new Uint8Array([1, 2, 3]));
    pb.close();
    // nothing in the store gives the words or the master secret away
    const dump = [...storage.m.values()].map(toHex).join('');
    expect(dump).not.toContain(toHex(s.ms));
    // the same device, the words typed again: the same store opens, nothing scanned again, the words count as noted
    const typed = wordsSession({ words: s.words });
    const again = await openWordsBalance({ deps: S.deps, storage, session: typed });
    expect(again.created).toBe(false);
    expect(again.wallet.balance().totalLamports).toBe(SOL);
    expect(again.backup().wordsNoted).toBe(true);
    // opened as kept, not rebuilt: the app's own records of this balance are still there
    expect(Array.from((await again.records.get('screen')) ?? [])).toEqual([1, 2, 3]);
    again.close();
    // other words never open it (in practice their store has another name)
    await expect(openWordsBalance({ deps: S.deps, storage, session: wordsSession() })).rejects.toBeInstanceOf(WrongLocalKeyError);
  }, 120_000);

  it('a device that keeps no store of the typed words: the balance comes back from the pool', async () => {
    const S = setting();
    const s = wordsSession();
    const first = await openWordsBalance({ deps: S.deps, storage: new MemoryStore(), session: s });
    await first.sync();
    const dep = S.depositor();
    await first.wallet.deposit(SOL, dep);
    S.sim.endEpoch();
    await first.sync();
    first.close();
    // a cleared browser, or Tor Browser after closing: the words typed again
    const back = await openWordsBalance({ deps: S.deps, storage: new MemoryStore(), session: wordsSession({ words: s.words }) });
    expect(back.created).toBe(false);
    await back.sync();
    expect(back.wallet.balance().totalLamports).toBe(SOL);
    expect(back.backup().wordsNoted).toBe(true);
    // the deposit found again names its depositor, so a one-time key is never drawn twice (wallet/core.ts)
    expect(back.wallet.vault().all().some((e) => e.data.address === dep.address)).toBe(true);
    back.close();
  }, 120_000);

  it('a store that opens to other words than the session is closed again and refused', async () => {
    const S = setting();
    const a = wordsSession();
    const storage = new MemoryStore();
    (await openWordsBalance({ deps: S.deps, storage, session: a })).close();
    // a forged session: a's local key with other words
    const forged = { ...wordsSession(), localKey: a.localKey };
    await expect(openWordsBalance({ deps: S.deps, storage, session: forged })).rejects.toBeInstanceOf(RestoreMismatchError);
    // a balance made with a wallet signature's key is not a words-mode balance: the words' key does not open it
    const other = new MemoryStore();
    (await openPrivateBalance({ deps: S.deps, storage: other, localKey: new Uint8Array(32).fill(7) })).close();
    await expect(openWordsBalance({ deps: S.deps, storage: other, session: a })).rejects.toBeInstanceOf(WrongLocalKeyError);
  }, 120_000);
});
