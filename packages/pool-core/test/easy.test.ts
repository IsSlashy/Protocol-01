/**
 * The plug-and-play private balance (src/easy.ts, founder 2026-10-07 point 78): silent creation in recoverable mode,
 * the master secret sealed under a key from the wallet's signature, background sync with the completed windows kept
 * on the device and still checked against the chain, the backup reminder, and the restore from the 24 words.
 */
import { describe, expect, it, vi } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createRelayer } from '../src/relayer/index.js';
import { handleMirror, handleRelay, handleStatus } from '../src/server/handlers.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../src/vault.js';
import { createStyxWallet } from '../src/wallet.js';
import { crowd } from './world.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { DEFAULT_POOL_PARAMS, PROFILE_V48 } from '../src/constants.js';
import { toHex, utf8 } from '../src/felt.js';
import {
  cachedMirror, localKeyFromSignature, openPrivateBalance, RestoreMismatchError, restorePrivateBalance, sealedStorage, unlockMessage,
  WrongLocalKeyError,
} from '../src/easy.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();
const SOL = 1_000_000_000n;

function setting() {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V48),
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), sleep: async () => {}, relayerKey: new PublicKey(SUBMITTER), log: () => {},
    claimOk: (s) => claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, sim.deployment, SUBMITTER, PROFILE_V48)),
  });
  const mirror = sim.mirror();
  const windowsFetched: bigint[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/api/v2/mirror' && u.searchParams.get('epoch') !== null) windowsFetched.push(BigInt(u.searchParams.get('epoch')!));
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(relayer, SUBMITTER, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : u.pathname === '/api/v2/status'
        ? handleStatus(relayer, u.searchParams)
        : await handleMirror(mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  const clock = { t: sim.unixTs };
  const deps = {
    w, mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: { ...sim.chain(), params: async () => DEFAULT_POOL_PARAMS },
    pool: { config: sim.config, deployment: sim.deployment }, now: () => clock.t,
  };
  const depositor = () => {
    const a = new PublicKey(randomBytes(platformCsprng, 32));
    return { address: a.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => sim.deposit(a.toBytes(), door, x) };
  };
  return { sim, deps, windowsFetched, depositor, clock };
}

/** the kept record of windows 0 to 63 with windows a and b exchanged (u32 length + 1, then the bytes) */
function swapWindows(rec: Uint8Array, a: number, b: number): Uint8Array {
  const ws: Uint8Array[] = [];
  const dv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
  let at = 0;
  for (let i = 0; i < 64; i++) {
    const n = dv.getUint32(at, true);
    at += 4;
    ws.push(rec.slice(at - 4, at + Math.max(0, n - 1)));
    at += Math.max(0, n - 1);
  }
  [ws[a], ws[b]] = [ws[b], ws[a]];
  const out = new Uint8Array(ws.reduce((s, x) => s + x.length, 0));
  let k = 0;
  for (const x of ws) { out.set(x, k); k += x.length; }
  return out;
}

const KEY_A = localKeyFromSignature(new Uint8Array(64).fill(1), 'WalletA');
const KEY_B = localKeyFromSignature(new Uint8Array(64).fill(2), 'WalletA');

describe('the local key and the sealed master secret', () => {
  it('the key is a 32-byte function of the signature and the wallet address; the message names the domain and the wallet', () => {
    expect(KEY_A).toHaveLength(32);
    expect(toHex(localKeyFromSignature(new Uint8Array(64).fill(1), 'WalletA'))).toBe(toHex(KEY_A));
    expect(toHex(localKeyFromSignature(new Uint8Array(64).fill(1), 'WalletB'))).not.toBe(toHex(KEY_A));
    expect(() => localKeyFromSignature(new Uint8Array(32), 'WalletA')).toThrow();
    const m = unlockMessage({ domain: 'styx.cash', address: 'WalletA' });
    expect(m).toContain('Domain: styx.cash');
    expect(m).toContain('Wallet: WalletA');
    expect(m).toMatch(/sends no transaction, moves no funds/);
    expect(m).toMatch(/opens your private balance on this device/);
  });

  it('the master secret never sits on the device in the clear; another key cannot open it; public keys pass through', async () => {
    const raw = new MemoryStore();
    const s = sealedStorage(raw, KEY_A);
    const ms = randomBytes(platformCsprng, 32);
    await s.put('wallet:ms', ms);
    await s.put('mirror:win:0', utf8('public'));
    expect(toHex(raw.m.get('wallet:ms')!)).not.toContain(toHex(ms));
    expect(toHex((await s.get('wallet:ms'))!)).toBe(toHex(ms));
    expect(new TextDecoder().decode(raw.m.get('mirror:win:0'))).toBe('public');
    await expect(sealedStorage(raw, KEY_B).get('wallet:ms')).rejects.toBeInstanceOf(WrongLocalKeyError);
  });
});

describe('open: silent creation, then the same balance again', () => {
  it('the first open creates a recoverable balance with no step and does not wait for the sync; the next open finds it', async () => {
    const S = setting();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, localKey: KEY_A });
    expect(pb.created).toBe(true);
    expect(pb.wallet.mode()).toBe('recoverable');
    expect(['syncing', 'synced']).toContain(pb.syncState().phase);
    const words = await pb.words();
    expect(words).toHaveLength(24);
    expect(pb.backup()).toEqual({ wordsNoted: false, urgent: false });
    // a request right after the open, before any sync
    const req = await pb.wallet.createRequest({});
    expect(req.text.length).toBeGreaterThan(100);
    await pb.sync();
    expect(pb.syncState()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    pb.close();
    const again = await openPrivateBalance({ deps: S.deps, storage, localKey: KEY_A });
    expect(again.created).toBe(false);
    expect(await again.words()).toEqual(words);
    again.close();
    await expect(openPrivateBalance({ deps: S.deps, storage, localKey: KEY_B })).rejects.toBeInstanceOf(WrongLocalKeyError);
  }, 120_000);

  it('the backup reminder: noted once the user says so, and urgent while the balance holds funds and the words are not noted', async () => {
    const S = setting();
    const pb = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_A });
    await pb.sync();
    await pb.wallet.deposit(SOL, S.depositor());
    S.sim.endEpoch();
    await pb.sync();
    expect(pb.wallet.balance().totalLamports).toBe(SOL);
    expect(pb.backup()).toEqual({ wordsNoted: false, urgent: true });
    await pb.markWordsNoted();
    expect(pb.backup()).toEqual({ wordsNoted: true, urgent: false });
    pb.close();
  }, 120_000);
});

describe('kept mirror windows', () => {
  it('a reopen reads the completed windows from the device and fetches only the new ones', async () => {
    const S = setting();
    for (let i = 0; i < 5; i++) S.sim.endEpoch();
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await pb.sync();
    const first = S.windowsFetched.length;
    expect(first).toBeGreaterThanOrEqual(5);
    pb.close();
    S.sim.endEpoch();
    S.sim.endEpoch();
    S.windowsFetched.length = 0;
    const again = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await again.sync();
    expect(again.syncState()).toMatchObject({ phase: 'synced', everSynced: true });
    expect(S.windowsFetched.length).toBe(2);
    again.close();
  }, 120_000);

  it('kept windows are never trusted: a changed one fails the chain check, the kept windows go, the pool is read again', async () => {
    const S = setting();
    const pb0 = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_A });
    await pb0.sync();
    await pb0.wallet.deposit(SOL, S.depositor());
    pb0.close();
    for (let i = 0; i < 3; i++) S.sim.endEpoch();
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await pb.sync();
    pb.close();
    // the kept record now serves window 2 in the place of window 1: the core refuses it (out of order)
    const rec = windows.m.get('mirror:win:0')!;
    windows.m.set('mirror:win:0', swapWindows(rec, 1, 2));
    S.windowsFetched.length = 0;
    const again = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await again.sync();
    expect(again.syncState()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    expect(S.windowsFetched.length).toBeGreaterThanOrEqual(3);
    again.close();
  }, 120_000);

  it('a window not kept is fetched with a few of the next ones at once', async () => {
    const calls: bigint[] = [];
    let open = 0;
    let most = 0;
    const m = cachedMirror({
      lastCompletedEpoch: async () => 20n,
      window: async (e) => {
        calls.push(e);
        open++;
        most = Math.max(most, open);
        await new Promise((r) => setTimeout(r, 5));
        open--;
        return utf8(`w${e}`);
      },
    }, new MemoryStore(), { prefetch: 4 });
    await m.lastCompletedEpoch();
    for (let e = 0n; e <= 20n; e++) expect(new TextDecoder().decode(await m.window(e))).toBe(`w${e}`);
    expect(new Set(calls).size).toBe(21);
    expect(calls).toHaveLength(21);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
  });
});

describe('close (tor-2026-10-14)', () => {
  it('close() stops a running sync: nothing pulled past the windows already asked, no check against the chain', async () => {
    const S = setting();
    for (let i = 0; i < 120; i++) S.sim.endEpoch();
    let chainReads = 0;
    const slow = {
      ...S.deps,
      mirror: { lastCompletedEpoch: () => S.deps.mirror.lastCompletedEpoch(), window: async (e: bigint) => { await new Promise((r) => setTimeout(r, 10)); return S.deps.mirror.window(e); } },
      chain: {
        ...S.deps.chain,
        accumulator: async () => { chainReads++; return S.deps.chain.accumulator(); },
        checkpointRow: async (n: bigint) => { chainReads++; return S.deps.chain.checkpointRow!(n); },
      },
    };
    const pb = await openPrivateBalance({ deps: slow, storage: new MemoryStore(), windows: new MemoryStore(), localKey: KEY_A });
    await vi.waitFor(() => expect(S.windowsFetched.length).toBeGreaterThanOrEqual(10), { timeout: 30_000, interval: 5 });
    pb.close();
    const asked = S.windowsFetched.length;
    await new Promise((r) => setTimeout(r, 1_000));
    expect(S.windowsFetched.length).toBeLessThanOrEqual(asked + 8);
    expect(S.windowsFetched.length).toBeLessThan(100);
    expect(chainReads).toBe(0);
    // and a sync asked after the close reads nothing
    await pb.sync();
    expect(S.windowsFetched.length).toBeLessThanOrEqual(asked + 8);
  }, 120_000);
});

describe('restore from the 24 words', () => {
  it('wrong words: a clear refusal; a balance that holds notes is not replaced', async () => {
    const S = setting();
    const pb = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_A });
    await pb.sync();
    await expect(pb.restore(Array.from({ length: 24 }, () => 'abandon'))).rejects.toThrow(/not valid/);
    await pb.wallet.deposit(SOL, S.depositor());
    expect(pb.canRestore()).toBe(false);
    const other = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_A });
    await expect(pb.restore(await other.words())).rejects.toThrow(/replace/);
    pb.close();
    other.close();
  }, 120_000);

  it('a cleared browser: a new balance is made on connect, the 24 words bring the old one back with its deposit and static address', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const first = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await first.sync();
    await first.wallet.deposit(SOL, S.depositor());
    await first.wallet.deposit(200_000_000n, S.depositor());
    const staticText = (await first.wallet.staticAddress()).text;
    S.sim.endEpoch();
    await first.sync();
    expect(first.wallet.balance().totalLamports).toBe(1_200_000_000n);
    const words = await first.words();
    first.close();
    // the browser is cleared: a new storage, a new balance is made on connect, then restored from the words
    const fresh = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await fresh.sync();
    expect(fresh.created).toBe(true);
    expect(fresh.canRestore()).toBe(true);
    await fresh.restore(words);
    await fresh.sync();
    expect(fresh.created).toBe(false);
    expect(fresh.backup().wordsNoted).toBe(true);
    expect(fresh.wallet.balance().totalLamports).toBe(1_200_000_000n);
    // recoverable mode: static address d = 1 derives from the words, so the published address is the same again
    expect((await fresh.wallet.staticAddress()).text).toBe(staticText);
    fresh.close();
  }, 120_000);

  it('a payment received on an open-amount request comes back from the words alone', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const payee = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await payee.sync();
    const req = await payee.wallet.createRequest({});
    const payer = createStyxWallet({ ...S.deps, storage: new MemoryStore(), media: [new MemoryMedium('usb')] });
    await payer.create();
    await payer.deposit(SOL, S.depositor());
    S.sim.endEpoch(); crowd(S.sim); S.sim.endEpoch(); S.sim.endEpoch();
    S.clock.t = S.sim.unixTs + 400;
    await payer.sync();
    await payer.send(await payer.prepare(payer.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
    S.sim.endEpoch(); crowd(S.sim); S.sim.endEpoch(); S.sim.endEpoch();
    S.clock.t = S.sim.unixTs + 400;
    await payee.sync();
    expect(payee.wallet.balance().totalLamports).toBe(370_000_000n);
    const words = await payee.words();
    payee.close();
    const back = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await back.sync();
    await back.restore(words);
    await back.sync();
    expect(back.wallet.balance().totalLamports).toBe(370_000_000n);
    back.close();
  }, 600_000);

  it('a balance this signature cannot open: the right words bring it back with what it kept; other words change nothing', async () => {
    const S = setting();
    const storage = new MemoryStore();
    const first = await openPrivateBalance({ deps: S.deps, storage, localKey: KEY_A });
    await first.sync();
    await first.wallet.deposit(SOL, S.depositor());
    S.sim.endEpoch();
    await first.sync();
    const words = await first.words();
    first.close();
    await expect(openPrivateBalance({ deps: S.deps, storage, localKey: KEY_B })).rejects.toBeInstanceOf(WrongLocalKeyError);
    const other = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_B });
    const otherWords = await other.words();
    other.close();
    await expect(restorePrivateBalance({ deps: S.deps, storage, localKey: KEY_B, words: otherWords })).rejects.toBeInstanceOf(RestoreMismatchError);
    // nothing changed: the first signature still opens it
    const still = await openPrivateBalance({ deps: S.deps, storage, localKey: KEY_A });
    expect(await still.words()).toEqual(words);
    still.close();
    const back = await restorePrivateBalance({ deps: S.deps, storage, localKey: KEY_B, words });
    await back.sync();
    expect(back.wallet.balance().totalLamports).toBe(SOL);
    expect(back.backup().wordsNoted).toBe(true);
    back.close();
    // sealed again under the new signature
    const reopened = await openPrivateBalance({ deps: S.deps, storage, localKey: KEY_B });
    expect(await reopened.words()).toEqual(words);
    reopened.close();
  }, 120_000);

  it('after a restore: a request handed out before and paid later is found, and no new request repeats its text', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const before = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await before.sync();
    const old = await before.wallet.createRequest({}); // handed out, not paid yet
    const words = await before.words();
    before.close();
    const after = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await after.sync();
    await after.restore(words);
    await after.sync();
    const texts = new Set([old.text]);
    for (let k = 0; k < 3; k++) texts.add((await after.wallet.createRequest({})).text);
    expect(texts.size).toBe(4);
    const payer = createStyxWallet({ ...S.deps, storage: new MemoryStore(), media: [new MemoryMedium('usb')] });
    await payer.create();
    await payer.deposit(SOL, S.depositor());
    S.sim.endEpoch(); crowd(S.sim); S.sim.endEpoch(); S.sim.endEpoch();
    S.clock.t = S.sim.unixTs + 400;
    await payer.sync();
    await payer.send(await payer.prepare(payer.planPayment({ to: { kind: 'request', text: old.text }, amountLamports: 250_000_000n })), { waitLandingMs: 30_000 });
    S.sim.endEpoch(); crowd(S.sim); S.sim.endEpoch(); S.sim.endEpoch();
    S.clock.t = S.sim.unixTs + 400;
    await after.sync();
    expect(after.wallet.balance().totalLamports).toBe(250_000_000n);
    after.close();
  }, 600_000);

  it('a restore while the first sync still runs: the restored balance stays open and syncs (found live on the preview)', async () => {
    const S = setting();
    for (let i = 0; i < 30; i++) S.sim.endEpoch();
    const windows = new MemoryStore();
    const first = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await first.sync();
    await first.wallet.deposit(SOL, S.depositor());
    S.sim.endEpoch();
    await first.sync();
    const words = await first.words();
    first.close();
    // a cleared browser: no kept windows, a slow mirror, and the restore lands while the first sync is still running
    const slow = { ...S.deps, mirror: { lastCompletedEpoch: () => S.deps.mirror.lastCompletedEpoch(), window: async (e: bigint) => { await new Promise((r) => setTimeout(r, 15)); return S.deps.mirror.window(e); } } };
    const fresh = await openPrivateBalance({ deps: slow, storage: new MemoryStore(), windows: new MemoryStore(), localKey: KEY_A });
    expect(fresh.syncState().phase).toBe('syncing');
    await fresh.restore(words);
    const restored = fresh.wallet;
    await fresh.sync();
    await new Promise((r) => setTimeout(r, 300));
    expect(fresh.wallet).toBe(restored);
    expect(fresh.syncState()).toMatchObject({ phase: 'synced', everSynced: true });
    expect(fresh.wallet.balance().totalLamports).toBe(SOL);
    fresh.close();
  }, 120_000);

  // the change of a payment and a payment on a fixed-amount request: test/recoverable.test.ts (decision 79)
});
