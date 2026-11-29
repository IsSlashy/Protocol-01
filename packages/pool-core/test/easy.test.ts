/**
 * The plug-and-play private balance (src/easy.ts, founder 2026-10-07 point 78): silent creation in recoverable mode,
 * the master secret sealed under a key from the wallet's signature, background sync with the completed windows kept
 * on the device and still checked against the chain, the backup reminder, and the restore from the 24 words.
 */
import { describe, expect, it, vi } from 'vitest';
import { Connection, PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createRelayer } from '../src/relayer/index.js';
import { handleMirror, handleRelay, handleStatus } from '../src/server/handlers.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../src/vault.js';
import { createStyxWallet, type StyxWallet } from '../src/wallet.js';
import { crowd } from './world.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { DEFAULT_POOL_PARAMS, PROFILE_V61 } from '../src/constants.js';
import { toHex, u64le, utf8 } from '../src/felt.js';
import { buildRecord, claimOf, KEM_BYTES, TAG_BYTES } from '../src/records.js';
import { claimPad, claimTag, selfTag } from '../src/keys.js';
import { decodeWindow, encodeWindow, WINDOW_BYTES } from '../src/mirror/index.js';
import { pdas, ZK_SHIELDED } from '../src/chain/ix.js';
import { parsePoolLog } from '../src/chain/logs.js';
import { connectionPoolChain } from '../src/chain/poolChain.js';
import { createGateway, keyConfigPin } from '../src/ohttp/index.js';
import { handleOhttpRead } from '../src/server/handlers.js';
import { createReadGuard } from '../src/server/read.js';
import { ohttpReader } from '../src/transport/ohttpRead.js';
import {
  cachedMirror, compactWindow, expandWindow, localKeyFromSignature, openPrivateBalance, RestoreMismatchError, restorePrivateBalance, sealedStorage, unlockMessage,
  WrongLocalKeyError,
} from '../src/easy.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();
const SOL = 1_000_000_000n;

/** `ranges: false`: the wallet reads single windows only (tests that count them one by one) */
function setting(o: { ranges?: boolean } = {}) {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V61),
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), sleep: async () => {}, relayerKey: new PublicKey(SUBMITTER), log: () => {},
    claimOk: (s) => claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, sim.deployment, SUBMITTER, PROFILE_V61)),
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
    w, mirror: httpMirror('https://styx.test', fetchFn, { ranges: o.ranges }), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: { ...sim.chain(), params: async () => DEFAULT_POOL_PARAMS },
    pool: { config: sim.config, deployment: sim.deployment }, now: () => clock.t,
  };
  const depositor = () => {
    const a = new PublicKey(randomBytes(platformCsprng, 32));
    return { address: a.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => sim.deposit(a.toBytes(), door, x) };
  };
  return { sim, deps, windowsFetched, depositor, clock };
}

/** the kept record of windows 0 to 63 with windows a and b exchanged (a u32 0xffffffff, then per window its u32
 * length + 1 and its kept bytes) */
function swapWindows(rec: Uint8Array, a: number, b: number): Uint8Array {
  const ws: Uint8Array[] = [rec.slice(0, 4)];
  const dv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
  expect(dv.getUint32(0, true)).toBe(0xffffffff);
  let at = 4;
  for (let i = 0; i < 64; i++) {
    const n = dv.getUint32(at, true);
    at += 4;
    ws.push(rec.slice(at - 4, at + Math.max(0, n - 1)));
    at += Math.max(0, n - 1);
  }
  [ws[a + 1], ws[b + 1]] = [ws[b + 1], ws[a + 1]];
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

  it('kept windows are never trusted: a changed one is refused, the kept windows from it on go and are read again', async () => {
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
    // keep-windows 2026-10-15: window 0 stays on the device
    expect([...S.windowsFetched].sort()).toEqual([1n, 2n]);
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

/** a record as fba48ac6 and before kept it: per window its u32 length + 1, then its padded bytes, no header */
function paddedRecord(ws: (Uint8Array | undefined)[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (let i = 0; i < 64; i++) {
    const n = new Uint8Array(4);
    new DataView(n.buffer).setUint32(0, ws[i] ? ws[i]!.length + 1 : 0, true);
    parts.push(n, ...(ws[i] ? [ws[i]!] : []));
  }
  const out = new Uint8Array(parts.reduce((t, x) => t + x.length, 0));
  let k = 0;
  for (const x of parts) { out.set(x, k); k += x.length; }
  return out;
}

/** windows of every shape: one page, an event ending in zero bytes, several pages, an odd length, an empty one */
function windowShapes(): Uint8Array[] {
  const ev = (n: number, fill: number) => Uint8Array.from({ length: n }, (_, i) => (i === n - 1 ? 0 : (fill + i) % 251 || 1));
  return [
    encodeWindow(0n, [ev(200, 1), ev(60, 9)]),
    encodeWindow(1n, [ev(33, 5)]),
    encodeWindow(2n, Array.from({ length: 5 }, (_, i) => ev(90_000, i + 1))),
    encodeWindow(3n, []),
    encodeWindow(7n, [ev(40, 3)]).slice(0, 1000),
    new Uint8Array(0),
  ];
}

const noFetch = { lastCompletedEpoch: async () => 5n, window: async (): Promise<Uint8Array> => { throw new Error('fetched again'); } };

describe('kept windows are compact on the device (tor-2026-10-14, founder pick H)', () => {
  it('a kept window, expanded, is the fetched window byte for byte; the network window is not changed', async () => {
    const shapes = windowShapes();
    expect(shapes[2].length).toBe(3 * WINDOW_BYTES);
    for (const w of shapes) expect(expandWindow(compactWindow(w))).toEqual(w);
    const store = new MemoryStore();
    const net = { lastCompletedEpoch: async () => BigInt(shapes.length - 1), window: async (e: bigint) => shapes[Number(e)] };
    const first = cachedMirror(net, store);
    await first.lastCompletedEpoch();
    for (let e = 0; e < shapes.length; e++) expect(await first.window(BigInt(e))).toEqual(shapes[e]);
    expect(shapes).toEqual(windowShapes());
    // another open reads them from the device only
    const again = cachedMirror(noFetch, store);
    await again.lastCompletedEpoch();
    for (let e = 0; e < shapes.length; e++) expect(await again.window(BigInt(e))).toEqual(shapes[e]);
    // 6 windows, 3 of them 262,144 B and one 786,432 B on the wire: a few hundred kB kept
    expect(store.m.get('mirror:win:0')!.length).toBeLessThan(500_000);
  });

  it('a record kept by the earlier version (padded windows) is read the same, nothing fetched, then written again compact', async () => {
    const shapes = windowShapes();
    const store = new MemoryStore();
    store.m.set('mirror:win:0', paddedRecord(shapes));
    const m = cachedMirror(noFetch, store);
    await m.lastCompletedEpoch();
    for (let e = 0; e < shapes.length; e++) expect(await m.window(BigInt(e))).toEqual(shapes[e]);
    const rec = store.m.get('mirror:win:0')!;
    expect(new DataView(rec.buffer, rec.byteOffset).getUint32(0, true)).toBe(0xffffffff);
    expect(rec.length).toBeLessThan(500_000);
    // and the record written again reads the same
    const again = cachedMirror(noFetch, store);
    for (let e = 0; e < shapes.length; e++) expect(await again.window(BigInt(e))).toEqual(shapes[e]);
  });

  it('an unreadable kept window is fetched again, neither trusted nor fatal', async () => {
    const shapes = windowShapes();
    const store = new MemoryStore();
    const first = cachedMirror({ lastCompletedEpoch: async () => 1n, window: async (e: bigint) => shapes[Number(e)] }, store);
    await first.lastCompletedEpoch();
    await first.window(0n);
    await first.window(1n);
    const rec = store.m.get('mirror:win:0')!;
    // window 0's first page says it holds one byte more than the kept bytes give
    const dv = new DataView(rec.buffer, rec.byteOffset);
    dv.setUint32(12, dv.getUint32(12, true) + 1, true);
    const fetched: bigint[] = [];
    const again = cachedMirror({ lastCompletedEpoch: async () => 1n, window: async (e: bigint) => { fetched.push(e); return shapes[Number(e)]; } }, store);
    await again.lastCompletedEpoch();
    expect(await again.window(0n)).toEqual(shapes[0]);
    expect(fetched).toContain(0n);
  });

  it('a kept window whose last page says fewer bytes than it keeps is fetched again, not served with its end zeroed', async () => {
    const shapes = windowShapes();
    const store = new MemoryStore();
    const first = cachedMirror({ lastCompletedEpoch: async () => 1n, window: async (e: bigint) => shapes[Number(e)] }, store);
    await first.lastCompletedEpoch();
    await first.window(0n);
    await first.window(1n);
    const rec = store.m.get('mirror:win:0')!;
    const dv = new DataView(rec.buffer, rec.byteOffset);
    dv.setUint32(12, dv.getUint32(12, true) - 1, true);
    const fetched: bigint[] = [];
    const again = cachedMirror({ lastCompletedEpoch: async () => 1n, window: async (e: bigint) => { fetched.push(e); return shapes[Number(e)]; } }, store);
    await again.lastCompletedEpoch();
    expect(await again.window(0n)).toEqual(shapes[0]);
    expect(fetched).toContain(0n);
  });

  it('a truncated record is fetched again, never served short (a padded record of the earlier version too)', async () => {
    const full = windowShapes()[0];
    const net = (fetched: bigint[]) => ({ lastCompletedEpoch: async () => 63n, window: async (e: bigint) => { fetched.push(e); return full; } });
    // the last window of the record (63) is cut: in its trailing zeros when padded, in its kept bytes when compact
    const padded = new MemoryStore();
    padded.m.set('mirror:win:0', paddedRecord([...new Array<undefined>(63).fill(undefined), full]));
    const compact = new MemoryStore();
    const first = cachedMirror(net([]), compact);
    await first.lastCompletedEpoch();
    await first.window(63n);
    for (const [store, cut] of [[padded, 1_000], [compact, 10]] as const) {
      const rec = store.m.get('mirror:win:0')!;
      store.m.set('mirror:win:0', rec.slice(0, rec.length - cut));
      const fetched: bigint[] = [];
      const again = cachedMirror(net(fetched), store);
      await again.lastCompletedEpoch();
      expect(await again.window(63n)).toEqual(full);
      expect(fetched).toEqual([63n]);
    }
  });

  it('a balance whose device kept padded windows (production) opens, reads them, and fetches only the new ones', async () => {
    const S = setting();
    for (let i = 0; i < 5; i++) S.sim.endEpoch();
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await pb.sync();
    await pb.wallet.deposit(SOL, S.depositor());
    S.sim.endEpoch();
    await pb.sync();
    pb.close();
    // the device's records as fba48ac6 wrote them
    for (const [k, rec] of [...windows.m]) {
      const dv = new DataView(rec.buffer, rec.byteOffset);
      const ws: (Uint8Array | undefined)[] = [];
      let at = 4;
      for (let i = 0; i < 64; i++) {
        const n = dv.getUint32(at, true);
        at += 4;
        ws.push(n ? expandWindow(rec.slice(at, at + n - 1)) : undefined);
        at += Math.max(0, n - 1);
      }
      expect(ws.filter(Boolean).every((x) => x!.length % WINDOW_BYTES === 0)).toBe(true);
      windows.m.set(k, paddedRecord(ws));
    }
    S.sim.endEpoch();
    S.sim.endEpoch();
    S.windowsFetched.length = 0;
    const again = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await again.sync();
    expect(again.syncState()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    expect(S.windowsFetched.length).toBe(2);
    expect(again.wallet.balance().totalLamports).toBe(SOL);
    for (const rec of windows.m.values()) expect(new DataView(rec.buffer, rec.byteOffset).getUint32(0, true)).toBe(0xffffffff);
    again.close();
  }, 120_000);
});

describe('close (tor-2026-10-14)', () => {
  it('close() stops a running sync: nothing pulled past the windows already asked, no check against the chain', async () => {
    // single windows: this counts them one by one (mirrorRanges.test.ts has the same question over ranges)
    const S = setting({ ranges: false });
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

  it('a close during a sync keeps the windows the device holds (every balance of the browser shares them)', async () => {
    const S = setting();
    for (let i = 0; i < 250; i++) S.sim.endEpoch();
    const slow = {
      ...S.deps,
      mirror: { lastCompletedEpoch: () => S.deps.mirror.lastCompletedEpoch(), window: async (e: bigint) => { await new Promise((r) => setTimeout(r, 10)); return S.deps.mirror.window(e); } },
    };
    const windows = new MemoryStore();
    const pb = await openPrivateBalance({ deps: slow, storage: new MemoryStore(), windows, localKey: KEY_A });
    // the first record (windows 0 to 63) is written once it is full
    await vi.waitFor(() => expect(windows.m.has('mirror:win:0')).toBe(true), { timeout: 30_000, interval: 5 });
    pb.close();
    await new Promise((r) => setTimeout(r, 1_000));
    expect(S.windowsFetched.length).toBeLessThan(250);
    expect(windows.m.has('mirror:win:0')).toBe(true);
  }, 120_000);
});


/** the kept record's windows (a u32 0xffffffff, then per window its u32 length + 1 and its kept bytes) */
function recordWindows(rec: Uint8Array): (Uint8Array | undefined)[] {
  const dv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
  expect(dv.getUint32(0, true)).toBe(0xffffffff);
  const ws: (Uint8Array | undefined)[] = [];
  let at = 4;
  for (let i = 0; i < 64; i++) {
    const n = dv.getUint32(at, true);
    at += 4;
    ws.push(n ? rec.slice(at, at + n - 1) : undefined);
    at += Math.max(0, n - 1);
  }
  return ws;
}
function compactRecord(ws: (Uint8Array | undefined)[]): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(0xff, 0xff, 0xff, 0xff)];
  for (let i = 0; i < 64; i++) {
    const n = new Uint8Array(4);
    new DataView(n.buffer).setUint32(0, ws[i] ? ws[i]!.length + 1 : 0, true);
    parts.push(n, ...(ws[i] ? [ws[i]!] : []));
  }
  const out = new Uint8Array(parts.reduce((t, x) => t + x.length, 0));
  let k = 0;
  for (const x of parts) { out.set(x, k); k += x.length; }
  return out;
}

/**
 * The two chain reads of the sync's check (the checkpoint row, the accumulator) as the app makes them: web3.js
 * getAccountInfo through the sealed read route (OHTTP to the site's relay, then the worker's read path), answered from
 * the simulated pool's state. `faults`, taken one per relay call: 'relay-502' (the relay answers 502, the Tor test's
 * 2026-10-15 case) or 'rpc-error' (a 200 whose sealed answer is a JSON-RPC error body, no HTTP error anywhere).
 */
async function readRouteChain(sim: SimPool, faults: ('relay-502' | 'rpc-error')[]) {
  const table = new PublicKey(new Uint8Array(32).fill(77));
  const account = (data: Uint8Array) => ({ data: [Buffer.from(data).toString('base64'), 'base64'], executable: false, lamports: 1, owner: ZK_SHIELDED.toBase58(), rentEpoch: 0, space: data.length });
  const data = (address: string): Uint8Array | null => {
    if (address === pdas.acc(0n).toBase58()) {
      const b = new Uint8Array(56);
      b.set(sim.acc, 16);
      new DataView(b.buffer).setBigUint64(48, sim.accIndex, true);
      return b;
    }
    if (address === pdas.config(0n).toBase58()) {
      const b = new Uint8Array(912);
      b.set(table.toBytes(), 792);
      return b;
    }
    if (address === table.toBase58()) {
      const rows = Math.max(1, sim.cpRows.size);
      const b = new Uint8Array(32 + 64 * rows);
      const dv = new DataView(b.buffer);
      dv.setBigUint64(16, BigInt(rows), true);
      for (const [n, r] of sim.cpRows) {
        const o = 32 + 64 * Number((n - 1n) % BigInt(rows));
        dv.setUint32(o, r.tree, true);
        dv.setUint32(o + 4, r.count, true);
        // the row's slot at offset 8, as the program writes it (verify3 F7: the sync now checks it)
        dv.setBigUint64(o + 8, r.slot, true);
        dv.setBigUint64(o + 24, n, true);
        b.set(r.root, o + 32);
      }
      return b;
    }
    return null;
  };
  const seen: string[] = [];
  let fault: 'relay-502' | 'rpc-error' | undefined;
  const upstream = async (text: string) => {
    const x = JSON.parse(text) as { id: unknown; method: string; params: [string] };
    if (fault === 'rpc-error') return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: x.id, error: { code: -32005, message: 'Node is behind' } }) };
    const d = data(x.params[0]);
    return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: x.id, result: { context: { slot: 1 }, value: d ? account(d) : null } }) };
  };
  const gw = await createGateway({ keyId: 5, secretKey: randomBytes(platformCsprng, 32), randomBytes: (n) => randomBytes(platformCsprng, n) });
  const relay: FetchLike = async (_url, init) => {
    fault = faults.shift();
    seen.push(fault ?? 'ok');
    if (fault === 'relay-502') return { ok: false, status: 502, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) };
    const r = await handleOhttpRead(gw, { upstream, guard: createReadGuard() }, init!.body!);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) };
  };
  const reader = ohttpReader({ relayUrl: 'https://styx.test/api/v2/ohttp-read', keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' }, relay);
  // the app's routed fetch (apps/web lib/net/readRoute.ts): the sealed answer's status and body as the HTTP answer
  const conn = new Connection('https://styx.test/api/v2/read', {
    commitment: 'confirmed',
    fetch: (async (_u: unknown, init?: { body?: unknown }) => {
      const r = await reader(String(init?.body ?? ''));
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } });
    }) as never,
  });
  const chain = connectionPoolChain(conn, 0n);
  return { accumulator: chain.accumulator, checkpointRow: chain.checkpointRow, seen };
}

describe('a failed read keeps the kept windows (keep-windows 2026-10-15)', () => {
  it('a 502 of the read relay, then a JSON-RPC error inside a 200, in the check: the windows stay, the sync retries and lands', async () => {
    const S = setting();
    for (let i = 0; i < 12; i++) S.sim.endEpoch();
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const faults: ('relay-502' | 'rpc-error')[] = [];
    const rc = await readRouteChain(S.sim, faults);
    const deps = { ...S.deps, chain: { ...S.deps.chain, accumulator: rc.accumulator, checkpointRow: rc.checkpointRow } };
    const pb = await openPrivateBalance({ deps, storage, windows, localKey: KEY_A, retryMs: [20, 20, 20] });
    await pb.sync();
    pb.close();
    const kept = [...windows.m.keys()];
    expect(kept.length).toBeGreaterThan(0);
    S.sim.endEpoch();
    S.sim.endEpoch();
    S.windowsFetched.length = 0;
    faults.push('relay-502', 'rpc-error');
    const again = await openPrivateBalance({ deps, storage, windows, localKey: KEY_A, retryMs: [20, 20, 20] });
    await vi.waitFor(() => expect(again.syncState()).toMatchObject({ phase: 'synced', everSynced: true, error: null }), { timeout: 30_000, interval: 10 });
    // both faults reached the check, and neither read the pool again from the network
    expect(rc.seen.filter((x) => x !== 'ok').sort()).toEqual(['relay-502', 'rpc-error']);
    expect([...S.windowsFetched].sort()).toEqual([12n, 13n]);
    expect([...windows.m.keys()]).toEqual(kept);
    again.close();
  }, 120_000);

  it('a kept window the replica refuses: the kept windows from it on are read again, the ones before stay', async () => {
    const S = setting();
    for (let i = 0; i < 10; i++) S.sim.endEpoch();
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await pb.sync();
    pb.close();
    // window 4's place holds window 5: the replica refuses it (out of order)
    windows.m.set('mirror:win:0', swapWindows(windows.m.get('mirror:win:0')!, 4, 5));
    S.windowsFetched.length = 0;
    const again = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await again.sync();
    expect(again.syncState()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    expect(S.windowsFetched.length).toBeGreaterThan(0);
    expect(S.windowsFetched.every((e) => e >= 4n)).toBe(true);
    expect(S.windowsFetched).toContain(4n);
    again.close();
  }, 120_000);

  it('a kept window that drops a deposit applies but fails the check against the chain: every kept window is read again, never trusted', async () => {
    const S = setting();
    for (let i = 0; i < 3; i++) S.sim.endEpoch();
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await pb.sync();
    await pb.wallet.deposit(SOL, S.depositor());
    S.sim.endEpoch();
    S.sim.endEpoch();
    await pb.sync();
    pb.close();
    // the kept window holding the deposit, rewritten without it (its transaction meta and its pool log)
    const ws = recordWindows(windows.m.get('mirror:win:0')!);
    let forged = -1;
    ws.forEach((k, i) => {
      if (!k || forged >= 0) return;
      const { epoch, events } = decodeWindow(expandWindow(k));
      const d = events.findIndex((ev) => parsePoolLog(ev)?.kind === 'deposit');
      if (d < 1) return;
      ws[i] = compactWindow(encodeWindow(epoch, events.filter((_, j) => j !== d && j !== d - 1)));
      forged = i;
    });
    expect(forged).toBeGreaterThan(0);
    windows.m.set('mirror:win:0', compactRecord(ws));
    S.windowsFetched.length = 0;
    const again = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await again.sync();
    expect(again.syncState()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    // the whole pool came again from the network, and the replica now holds the deposit the chain holds
    expect(new Set(S.windowsFetched)).toEqual(new Set([0n, 1n, 2n, 3n, 4n]));
    expect(again.wallet.replica.latestCheckpoint()!.count).toBe(S.sim.tree.size);
    expect(again.wallet.balance().totalLamports).toBe(SOL);
    again.close();
  }, 120_000);
});


/** a pool with one VJS landed (a payment to a request of another balance); `before`: the accumulator just before it */
async function poolWithVjs(S: ReturnType<typeof setting>) {
  const payee = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_B });
  await payee.sync();
  const req = await payee.wallet.createRequest({});
  payee.close();
  const payer = createStyxWallet({ ...S.deps, storage: new MemoryStore(), media: [new MemoryMedium('usb')] });
  await payer.create();
  await payer.deposit(SOL, S.depositor());
  S.sim.endEpoch(); crowd(S.sim); S.sim.endEpoch(); S.sim.endEpoch();
  S.clock.t = S.sim.unixTs + 400;
  await payer.sync();
  const before = { acc: S.sim.acc.slice(), index: S.sim.accIndex };
  await payer.send(await payer.prepare(payer.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
  S.sim.endEpoch(); S.sim.endEpoch();
  expect(S.sim.accIndex).toBe(before.index + 1n);
  return before;
}

describe('a check read behind the mirror is read again once (keep-windows 2026-10-15, founder go)', () => {
  it('the accumulator read a VJS behind: read again after a pause, the kept windows stay, the sync lands', async () => {
    const S = setting();
    const before = await poolWithVjs(S);
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await pb.sync();
    pb.close();
    // the reopen's first accumulator read reaches a node one VJS behind the mirror, the next one is up to date
    let reads = 0;
    const lagging = { ...S.deps, chain: { ...S.deps.chain, accumulator: async () => (++reads === 1 ? before : S.deps.chain.accumulator()) } };
    S.windowsFetched.length = 0;
    const again = await openPrivateBalance({ deps: lagging, storage, windows, localKey: KEY_A });
    await again.sync();
    expect(again.syncState()).toMatchObject({ phase: 'synced', everSynced: true, error: null });
    expect(reads).toBe(2);
    expect(S.windowsFetched).toEqual([]);
    again.close();
  }, 120_000);

  it('a mirror that shows a VJS the chain does not have, still after the reread: every kept window is read again, then the check fails', async () => {
    const S = setting();
    const before = await poolWithVjs(S);
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await pb.sync();
    pb.close();
    // the chain never shows the VJS the kept windows hold
    const behind = { ...S.deps, chain: { ...S.deps.chain, accumulator: async () => before } };
    S.windowsFetched.length = 0;
    const again = await openPrivateBalance({ deps: behind, storage, windows, localKey: KEY_A });
    await again.sync().catch(() => {});
    expect(again.syncState()).toMatchObject({ phase: 'failed', error: 'check' });
    expect(S.windowsFetched).toContain(0n);
    again.close();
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

describe('the guard after a restore from the 24 words (restore-record 2026-10-15, gap 1)', () => {
  /** what the guard and the link checks say about three exits: to the deposit wallet, to the earlier exit wallet, to a fresh wallet */
  function seen(w: StyxWallet, depositWallet: string, exitWallet: string, freshWallet: string, request: string) {
    const own = w.planPayment({ to: { kind: 'address', address: depositWallet }, amountLamports: 100_000_000n });
    const again = w.planPayment({ to: { kind: 'address', address: exitWallet }, amountLamports: 100_000_000n });
    const other = w.planPayment({ to: { kind: 'address', address: freshWallet }, amountLamports: 100_000_000n });
    // a payment of the small deposit's amount (less the fee): the top-up trap
    const topUp = w.planPayment({ to: { kind: 'request', text: request }, amountLamports: 200_000_000n - DEFAULT_POOL_PARAMS.F });
    return {
      own: own.selfLink?.kind ?? null,
      ownDepositTiming: own.guard.reasons.some((r) => r.code === 'timing'),
      exitRecurrence: again.guard.reasons.some((r) => r.code === 'recurrence'),
      other: other.selfLink?.kind ?? null,
      topUp: topUp.guard.reasons.some((r) => r.code === 'top-up-sum'),
    };
  }

  it('the deposit wallet and the past exit come back from the chain and the words; its funders are unknown, so an exit asks first', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const first = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await first.sync();
    const depositWallet = new PublicKey(randomBytes(platformCsprng, 32));
    await first.wallet.deposit(SOL, { address: depositWallet.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => S.sim.deposit(depositWallet.toBytes(), door, x) });
    const smallWallet = new PublicKey(randomBytes(platformCsprng, 32));
    await first.wallet.deposit(200_000_000n, { address: smallWallet.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => S.sim.deposit(smallWallet.toBytes(), door, x) });
    S.sim.endEpoch(); crowd(S.sim); S.sim.endEpoch(); S.sim.endEpoch();
    S.clock.t = S.sim.unixTs + 400;
    await first.sync();
    const exitWallet = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    const plan = first.wallet.planPayment({ to: { kind: 'address', address: exitWallet }, amountLamports: 250_000_000n });
    await first.wallet.send(await first.wallet.prepare(plan, { confirmExactExit: true }), { waitLandingMs: 30_000 });
    S.sim.endEpoch(); crowd(S.sim); S.sim.endEpoch(); S.sim.endEpoch();
    S.clock.t = S.sim.unixTs + 400;
    await first.sync();
    const freshWallet = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    const payee = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_B });
    const request = (await payee.wallet.createRequest({})).text;
    payee.close();
    // the device that made them: its funders were read at deposit time (none here)
    expect(seen(first.wallet, depositWallet.toBase58(), exitWallet, freshWallet, request)).toEqual({ own: 'own-deposit-wallet', ownDepositTiming: true, exitRecurrence: true, other: null, topUp: true });
    const words = await first.words();
    const total = first.wallet.balance().totalLamports;
    first.close();
    // a cleared browser (the Tor Browser case): the 24 words only
    const back = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await back.sync();
    await back.restore(words);
    await back.sync();
    expect(back.wallet.balance().totalLamports).toBe(total);
    // the same, except the funders: they cannot come back from the words, so any other wallet asks first
    expect(seen(back.wallet, depositWallet.toBase58(), exitWallet, freshWallet, request)).toEqual({ own: 'own-deposit-wallet', ownDepositTiming: true, exitRecurrence: true, other: 'funders-unknown', topUp: true });
    back.close();
  }, 300_000);
});


describe('a link payment after a restore from the 24 words (restore-record 2026-10-15, gap 2)', () => {
  /** a funded plug-and-play balance with a link payment of 0.15 SOL that expires one slot past its maturity */
  async function withLink(S: ReturnType<typeof setting>, windows: MemoryStore) {
    const first = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await first.sync();
    await first.wallet.deposit(SOL, S.depositor());
    S.sim.endEpoch(); crowd(S.sim); S.sim.endEpoch(); S.sim.endEpoch();
    S.clock.t = S.sim.unixTs + 400;
    await first.sync();
    const plan = first.wallet.planPayment({ to: { kind: 'claim', expiresInSlots: 1 }, amountLamports: 150_000_000n });
    const sent = await first.wallet.send(await first.wallet.prepare(plan), { waitLandingMs: 30_000 });
    S.sim.endEpoch();
    await first.sync();
    return { first, link: sent.claimLink! };
  }
  async function restored(S: ReturnType<typeof setting>, windows: MemoryStore, words: string[]) {
    const back = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await back.sync();
    await back.restore(words);
    await back.sync();
    return back;
  }

  it('an unclaimed link payment comes back from the words with its link, and is taken back after its expiry', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const { first, link } = await withLink(S, windows);
    const made = first.wallet.claimRefunds();
    expect(made).toHaveLength(1);
    const words = await first.words();
    first.close();
    const back = await restored(S, windows, words);
    const list = back.wallet.claimRefunds();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: made[0].id, lamports: 150_000_000n, tExp: made[0].tExp, link, landed: true, claimed: false, refunded: false });
    S.sim.endEpoch(); S.sim.endEpoch(); S.sim.endEpoch();
    S.clock.t = S.sim.unixTs + 400;
    await back.sync();
    const res = await back.wallet.refundClaim(list[0].id, { waitLandingMs: 30_000 });
    S.sim.endEpoch();
    await back.sync();
    expect(back.wallet.notes().some((n) => n.v === 150_000_000n - 650_000n && toHex(n.cm!) === toHex(res.cm[0]))).toBe(true);
    expect(back.wallet.claimRefunds()[0]).toMatchObject({ refunded: true, claimed: false });
    back.close();
  }, 600_000);

  it('a link payment taken back before the restore comes back as taken back, not as one to take back again', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const { first } = await withLink(S, windows);
    S.sim.endEpoch(); S.sim.endEpoch(); S.sim.endEpoch();
    S.clock.t = S.sim.unixTs + 400;
    await first.sync();
    await first.wallet.refundClaim(first.wallet.claimRefunds()[0].id, { waitLandingMs: 30_000 });
    S.sim.endEpoch();
    await first.sync();
    const words = await first.words();
    first.close();
    const back = await restored(S, windows, words);
    const list = back.wallet.claimRefunds();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ refunded: true, claimed: false });
    await expect(back.wallet.refundClaim(list[0].id)).rejects.toThrow(/already taken back/);
    back.close();
  }, 600_000);

  it('the claim record reads as a filler to anyone without the words: the tag and the body name nothing in the clear', () => {
    const self = randomBytes(platformCsprng, 32);
    const nf1 = randomBytes(platformCsprng, 32);
    const seed = randomBytes(platformCsprng, 16);
    const rec = buildRecord({ kind: 'claim-recoverable', self, nf1, i: 0, seed, v: 150_000_000n, tExp: 123_456n }, platformCsprng);
    const body = rec.slice(TAG_BYTES + KEM_BYTES, TAG_BYTES + KEM_BYTES + 32);
    // nothing of the seed, the value or the expiry in the clear
    expect(toHex(body)).not.toContain(toHex(seed));
    expect(toHex(body)).not.toContain(toHex(u64le(150_000_000n)));
    expect(toHex(body)).not.toContain(toHex(u64le(123_456n)));
    // not a change tag of the same wallet either (its own domain), and another wallet's words do not open it
    for (let j = 0; j < 2; j++) expect(toHex(rec.slice(0, TAG_BYTES))).not.toBe(toHex(selfTag(self, nf1, j, 0)));
    expect(claimOf(rec, randomBytes(platformCsprng, 32), nf1, 0)).toBeNull();
    expect(claimOf(rec, self, nf1, 0)).toEqual({ seed, v: 150_000_000n, tExp: 123_456n });
  });

  it('the claim pad and tag never repeat: one of each per wallet, nf_1 and attempt index', () => {
    const seen = new Set<string>();
    for (const self of [randomBytes(platformCsprng, 32), randomBytes(platformCsprng, 32)]) {
      for (const nf1 of [randomBytes(platformCsprng, 32), randomBytes(platformCsprng, 32)]) {
        for (let i = 0; i < 16; i++) {
          seen.add(`pad ${toHex(claimPad(self, nf1, i))}`);
          seen.add(`tag ${toHex(claimTag(self, nf1, i))}`);
        }
      }
    }
    expect(seen.size).toBe(2 * 2 * 16 * 2);
  });

  it('a link payment that lands on its second attempt (attempt index 1) comes back from the words too', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const first = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await first.sync();
    await first.wallet.deposit(SOL, S.depositor());
    S.sim.endEpoch(); crowd(S.sim); S.sim.endEpoch(); S.sim.endEpoch();
    S.clock.t = S.sim.unixTs + 400;
    await first.sync();
    // the first flow is sent and fails on the chain side: the wallet proves again, at attempt index 1
    const land = S.sim.landVjs.bind(S.sim);
    let drop = 1;
    S.sim.landVjs = (sub, k) => {
      if (drop-- > 0) throw new Error('dropped');
      return land(sub, k);
    };
    const plan = first.wallet.planPayment({ to: { kind: 'claim', expiresInSlots: 1 }, amountLamports: 150_000_000n });
    const sent = await first.wallet.send(await first.wallet.prepare(plan), { waitLandingMs: 3_000 });
    expect(sent.attempts).toBe(2);
    S.sim.endEpoch();
    await first.sync();
    const made = first.wallet.claimRefunds().filter((c) => c.landed);
    expect(made).toHaveLength(1);
    const words = await first.words();
    first.close();
    const back = await restored(S, windows, words);
    expect(back.wallet.claimRefunds()).toEqual([
      expect.objectContaining({ id: made[0].id, lamports: 150_000_000n, tExp: made[0].tExp, link: sent.claimLink, landed: true, claimed: false, refunded: false }),
    ]);
    back.close();
  }, 600_000);
});
