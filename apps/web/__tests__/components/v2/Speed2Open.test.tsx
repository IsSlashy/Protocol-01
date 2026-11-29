/**
 * speed2-2026-10-15 (founder picks), the page side: what PayV2Live does at open, on the real read route, real OHTTP
 * sealing against in-memory gateways, and pool-core's private balance replaced by its shape (it hands back the deps
 * PayV2Live built).
 * Item 3: the relayer's key is read at open, once, before any payment.
 * Item 4: the OHTTP relayer has a job status, and it is a sealed read of the page's read route.
 * Item 1: once the mirror's `?last` moved by one, the page asks `?last` again when the grid says the next window is due,
 * and syncs when it moved, without waiting for its 20 s tick.
 * Founder pick 2026-10-15 (item 7): no v1 pool scan at open, for every wallet; "Look for my old v1 funds" runs the same
 * scan on request, and the notes it finds are the core's v1 notes (the balance, migrate_v1).
 */
import React from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
vi.unmock('@solana/web3.js');
import { Keypair, type Transaction } from '@solana/web3.js';
import { createGateway, keyConfigPin } from '../../../../../packages/pool-core/src/ohttp/index';
import { handleOhttp, handleOhttpRead } from '../../../../../packages/pool-core/src/server/handlers';
import { createReadGuard } from '../../../../../packages/pool-core/src/server/read';
import { pdas, ZK_SHIELDED } from '@protocol-01/pool-core/chain';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '@protocol-01/pool-core/fixed-envelope';
import type { PayV2Value } from '@/lib/pay-v2/wire';

type Deps = {
  relayer: { submitter(): Promise<Uint8Array>; status?: (id: string) => Promise<unknown> };
  mirror: { lastCompletedEpoch(): Promise<bigint> };
  chain: { params(): Promise<unknown>; onLogs(cb: () => void, awaiting: () => boolean): () => void };
  v1Notes: () => { id: string; lamports: bigint }[];
};
const h = vi.hoisted(() => ({
  opens: 0, syncs: 0, last: 0n, deps: null as unknown,
  v1Scans: 0, v1Found: [] as { id: string; lamports: bigint }[], listeners: new Set<(e: { kind: string }) => void>(),
  restores: 0, restoredWords: null as string[] | null,
}));

vi.mock('@solana/wallet-adapter-react', async () => {
  const R = await import('react');
  const ConnectionContext = R.createContext<{ connection: unknown }>({ connection: null });
  return {
    ConnectionContext,
    useConnection: () => R.useContext(ConnectionContext),
    useWallet: () => ({ publicKey: null, connected: false, wallets: [] }),
    WalletProvider: ({ children }: { children: React.ReactNode }) => children,
    ConnectionProvider: ({ children }: { children: React.ReactNode }) => children,
  };
});
// pool-core's private balance, by its shape: the core's preload reads the relayer's key; its replica holds checkpoints
// 1,000 slots and 50 s apart (a 50 ms slot, so one epoch of E = 10 slots is 500 ms here)
const opened = (o: { deps: Deps }) => {
  const checkpoints = Array.from({ length: 20 }, (_, i) => ({ slot: 1_000n * BigInt(i + 1), unixTs: 1_800_000_000n + 50n * BigInt(i) }));
  return {
    wallet: { connect() {}, on: () => () => {}, preload: async () => void (await o.deps.relayer.submitter()), replica: { checkpoints } },
    close() {},
  };
};
vi.mock('@protocol-01/pool-core/easy', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  openPrivateBalance: async (o: { deps: Deps }) => {
    h.opens++;
    h.deps = o.deps;
    return opened(o);
  },
  // a partner frame's first open (sdkv2): the balance /app derived for the site, brought back from its words
  restorePrivateBalance: async (o: { deps: Deps; words: string[] }) => {
    h.restores++;
    h.restoredWords = [...o.words];
    h.deps = o.deps;
    return opened(o);
  },
}));
vi.mock('@protocol-01/pool-core', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  loadV2WasmInline: () => ({}),
  createProverClient: () => ({}),
  workerBackend: () => ({}),
}));
vi.mock('@/lib/v2/live/adapter', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  liveWallet: async () => ({
    view: () => ({ on: (l: (e: { kind: string }) => void) => (h.listeners.add(l), () => h.listeners.delete(l)) }),
    sync: async () => void h.syncs++,
    setup: null,
  }),
}));
vi.mock('@/lib/v2/live/idbStore', () => ({
  idbStore: () => {
    const m = new Map<string, unknown>();
    return {
      get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => void m.set(k, v), delete: async (k: string) => void m.delete(k),
      keys: async () => [...m.keys()], getAny: async (k: string) => m.get(k), putAny: async (k: string, v: unknown) => void m.set(k, v),
    };
  },
}));
// the v1 bridge by its shape: refresh() is the v1 pool scan (the privacy worker's walk of the v1 pools)
// privacy-2026-11 fix 11: the bridge the page makes without the v1 identity; it is ready once the identity was given
vi.mock('@/lib/v2/live/v1Bridge', () => ({
  lazyV1Bridge: (meta: () => string | null) => {
    let notes: { id: string; lamports: bigint }[] = [];
    return { ready: () => !!meta(), list: () => notes, refresh: async () => { h.v1Scans++; notes = [...h.v1Found]; return notes; }, prover: undefined };
  },
}));
vi.mock('@/lib/v2/live/powSolver', () => ({ workerPowSolver: () => async () => new Uint8Array(0) }));
vi.mock('@/lib/privacy/pool/denominatedPool', () => ({ findPoolV3: () => null }));
vi.mock('@/app/_styx/StyxScene', () => ({ default: () => null }));

const wait = (f: () => void) => vi.waitFor(f, { timeout: 10_000, interval: 20 });
// the global Uint8Array here is jsdom's while Buffer, TextEncoder and web3.js make Node's: the PDAs need one realm
const jsdomU8 = globalThis.Uint8Array;
beforeAll(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor;
});
afterAll(() => {
  globalThis.Uint8Array = jsdomU8;
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SUBMITTER = new Uint8Array(32).fill(21);

type PoolFixture = 'missing' | 'historical' | 'envelopes';
async function boot(frame?: { storeName: string; words: string[] }, strictPool?: PoolFixture) {
  vi.resetModules();
  Object.assign(h, { opens: 0, syncs: 0, last: 0n, deps: null, v1Scans: 0, v1Found: [], listeners: new Set(), restores: 0, restoredWords: null });
  const rb = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));
  const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
  const origin = window.location.origin;
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  if (strictPool) vi.stubEnv('NEXT_PUBLIC_STYX_FIXED_ENVELOPES', '1');
  vi.stubEnv('NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS', origin);
  vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_RELAY_URL', '/api/v2/ohttp');
  vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG', Buffer.from(gw.config).toString('hex'));
  vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN', keyConfigPin(gw.config));
  // the pool config: E = 10 slots
  const cfgBytes = new Uint8Array(912);
  cfgBytes.set(new TextEncoder().encode('P1V2CFG'));
  new DataView(cfgBytes.buffer).setBigUint64(48 + 8 * 11, 10n, true);
  let pool: PoolFixture = 'historical';
  function setPool(next: PoolFixture) {
    pool = next;
    const table = new DataView(cfgBytes.buffer);
    const set = (i: number, v: bigint) => table.setBigUint64(48 + 8 * i, v, true);
    set(20, next === 'envelopes' ? 1n : 0n);
    set(1, 650_000n);
    set(2, ENVELOPE_NOTE_CAP);
    set(21, BigInt(ENVELOPE_FUNDING_DOORS.length));
    ENVELOPE_FUNDING_DOORS.forEach((door, i) => set(22 + i, door));
  }
  if (strictPool) setPool(strictPool);
  const config = pdas.config(0n).toBase58();
  const calls: { path: string; search: string }[] = [];
  const methods: { method: string; at: number }[] = [];
  const statusAsked: string[] = [];
  const rpc = async (text: string) => {
    const one = (x: { id: unknown; method: string; params?: unknown[] }) => (methods.push({ method: x.method, at: Date.now() }), {
      jsonrpc: '2.0', id: x.id,
      result: x.method === 'getAccountInfo'
        ? { context: { slot: 1 }, value: x.params?.[0] === config && pool !== 'missing' ? { data: [Buffer.from(cfgBytes).toString('base64'), 'base64'], executable: false, lamports: 1, owner: ZK_SHIELDED.toBase58(), rentEpoch: 0 } : null }
        : x.method === 'getSlot' ? 900 : x.method === 'getSignaturesForAddress' ? [] : null,
    });
    const req = JSON.parse(text);
    return { status: 200, body: JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)) };
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    calls.push({ path: u.pathname, search: u.search });
    const body = () => new Response(init?.body as BodyInit).arrayBuffer().then((b) => new Uint8Array(b));
    if (u.pathname === '/api/v2/ohttp-read') {
      const r = await handleOhttpRead(gw, { upstream: rpc, guard: createReadGuard(), status: (id) => { statusAsked.push(id); return { state: 'running', position: 0 }; } }, await body());
      return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } });
    }
    if (u.pathname === '/api/v2/ohttp') {
      const r = await handleOhttp(gw, {} as never, SUBMITTER, await body());
      return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } });
    }
    if (u.pathname === '/api/v2/mirror') return u.search === '?last=1' ? Response.json({ epoch: String(h.last) }) : new Response(new Uint8Array(8), { status: 200 });
    return new Response('', { status: 404 });
  });

  const { WalletProvider } = await import('@/components/WalletProvider');
  const PayV2Live = (await import('@/lib/v2/live/PayV2Live')).default;
  const { useConnection } = await import('@solana/wallet-adapter-react');
  const { PayV2Context } = await import('@/lib/pay-v2/wire');
  const React = await import('react');
  let value: PayV2Value | null = null;
  function Grab() {
    value = React.useContext(PayV2Context);
    return null;
  }
  function App({ owner }: { owner: Keypair }) {
    const { connection } = useConnection();
    const signOne = async (tx: Transaction) => tx;
    if (frame)
      return <PayV2Live owner={null} connection={connection} signOne={null} localKey={new Uint8Array(32).fill(7)} frame={frame}><Grab /></PayV2Live>;
    return <PayV2Live v1Identity={async () => "meta"} owner={owner.publicKey} connection={connection} signOne={signOne} localKey={new Uint8Array(32).fill(7)}><Grab /></PayV2Live>;
  }
  render(<WalletProvider><App owner={Keypair.generate()} /></WalletProvider>);
  if (strictPool && strictPool !== 'envelopes') await wait(() => expect(value?.retryEnvelopePool).toBeTypeOf('function'));
  else await wait(() => expect(h.opens + h.restores).toBe(1));
  return {
    setPool,
    deps: () => h.deps as Deps,
    keyReads: () => calls.filter((c) => c.path === '/api/v2/ohttp').length,
    lastReads: () => calls.filter((c) => c.path === '/api/v2/mirror' && c.search === '?last=1').length,
    statusAsked,
    methods,
    value: () => value,
    sealedReads: () => calls.filter((c) => c.path === '/api/v2/ohttp-read').length,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('the page at open (speed2-2026-10-15)', () => {
  it.each(['historical', 'missing'] as const)('keeps every wallet action offline on a %s envelope configuration and rereads it on retry', async first => {
    const ui = await boot(undefined, first);
    expect(h.opens + h.restores).toBe(0);
    expect(ui.value()).toMatchObject({ wallet: null, depositSigner: null, privateBalance: null, opening: false });
    expect(ui.value()?.oneTimeDeposit).toBeUndefined();
    expect(ui.keyReads()).toBe(0);
    ui.setPool('envelopes');
    act(() => ui.value()?.retryEnvelopePool?.());
    await wait(() => expect(ui.value()?.wallet).toBeTruthy());
    expect(h.opens).toBe(1);
    ui.setPool('historical');
    await act(async () => { await expect(ui.deps().chain.params()).rejects.toMatchObject({ code: 'envelope-profile' }); });
    expect(ui.value()).toMatchObject({ wallet: null, depositSigner: null, privateBalance: null });
    ui.setPool('envelopes');
    await expect(ui.deps().chain.params()).rejects.toMatchObject({ code: 'envelope-profile' });
    expect(ui.methods.some(x => x.method === 'sendTransaction')).toBe(false);
  });
  it('item 3: the relayer\'s key is read once at open, before any payment', async () => {
    const t = await boot();
    await wait(() => expect(t.keyReads()).toBe(1));
    expect([...(await t.deps().relayer.submitter())]).toEqual([...SUBMITTER]);
    await sleep(100);
    expect(t.keyReads()).toBe(1);
  });

  it('item 4: the OHTTP relayer has a job status, asked as a sealed read of the page\'s read route', async () => {
    const t = await boot();
    expect(t.deps().relayer.status).toBeTypeOf('function');
    expect(await t.deps().relayer.status!('a'.repeat(32))).toEqual({ state: 'running', position: 0 });
    expect(t.statusAsked).toEqual(['a'.repeat(32)]);
  });

  it('item 5: a page awaiting a landing reads the landing feed every second', async () => {
    const t = await boot();
    await sleep(200);
    const from = Date.now();
    const off = t.deps().chain.onLogs(() => {}, () => true);
    await sleep(2_300);
    off();
    const feed = t.methods.filter((m) => m.method === 'getSignaturesForAddress' && m.at >= from);
    // the cursor at once, then one list a second
    expect(feed.length).toBeGreaterThanOrEqual(3);
  });

  it('item 1: after a move of the mirror\'s ?last, the page asks it again when the grid says, and syncs on the next move', async () => {
    const t = await boot();
    await sleep(200);
    const m = t.deps().mirror;
    h.last = 5n;
    await m.lastCompletedEpoch();
    await sleep(100);
    h.last = 6n;
    await m.lastCompletedEpoch();
    const reads = t.lastReads();
    const syncs = h.syncs;
    h.last = 7n;
    await wait(() => expect(h.syncs).toBeGreaterThan(syncs));
    expect(t.lastReads()).toBeGreaterThan(reads);
  });
});

describe('a partner frame at its first open (sdkv2, verify6 mutant V10)', () => {
  it('opens the balance /app derived for the site from the words the tab gave, not a new one of its own', async () => {
    const words = Array.from({ length: 24 }, (_, i) => ['abandon', 'ability', 'able'][i % 3]);
    await boot({ storeName: 'styx-embed-test', words });
    expect(h.restores).toBe(1);
    expect(h.opens).toBe(0);
    expect(h.restoredWords).toEqual(words);
  });
});

describe('the v1 pool scan on demand only (founder pick 2026-10-15)', () => {
  it('no v1 scan at open, even once the balance says it is ready', async () => {
    const t = await boot();
    await wait(() => expect(h.listeners.size).toBeGreaterThan(0));
    for (const l of [...h.listeners]) l({ kind: 'walletReady' });
    await sleep(300);
    expect(h.v1Scans).toBe(0);
    expect(t.deps().v1Notes()).toEqual([]);
  });

  it("'Look for my old v1 funds' runs the same scan once, and what it finds are the core's v1 notes", async () => {
    const t = await boot();
    await wait(() => expect(t.value()?.v1Funds).toBeTruthy());
    h.v1Found = [{ id: '1:4', lamports: 1_000_000_000n }, { id: '0.1:9', lamports: 100_000_000n }];
    expect(t.deps().v1Notes()).toEqual([]);
    expect(await t.value()!.v1Funds!.find()).toEqual({ count: 2, lamports: 1_100_000_000n });
    expect(h.v1Scans).toBe(1);
    expect(t.deps().v1Notes()).toEqual(h.v1Found);
  });
});
