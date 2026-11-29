/**
 * wallet-2026-11-04, words mode on the page side: what PayV2Live does with a words session (no wallet at all), on the
 * real read route and real OHTTP sealing against an in-memory gateway, with pool-core's private balance replaced by its
 * shape (the harness of Speed2Open.test.tsx).
 * - It opens through openWordsBalance, in the store named by the words, under the local key of the words, with no v1
 *   notes, and never asks a signature: there is no wallet to ask.
 * - Option d is there (a one-time deposit source, drawn by the core), the wallet's deposit is not.
 * - A restore from other words opens THEIR balance as a session of its own (onWords), and never rewrites the store of
 *   these words under their key; the same words change nothing; words that are not 24 valid words are refused.
 */
import React from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
vi.unmock('@solana/web3.js');
import { createGateway, keyConfigPin } from '../../../../../packages/pool-core/src/ohttp/index';
import { handleOhttp, handleOhttpRead } from '../../../../../packages/pool-core/src/server/handlers';
import { createReadGuard } from '../../../../../packages/pool-core/src/server/read';
import { pdas, ZK_SHIELDED } from '@protocol-01/pool-core/chain';
import { wordsSession, type WordsSession } from '@protocol-01/pool-core/easy';
import type { PayV2Value } from '@/lib/pay-v2/wire';

type Deps = { relayer: { submitter(): Promise<Uint8Array> }; v1Notes?: () => unknown[] };
const h = vi.hoisted(() => ({
  wordsOpens: [] as { storeName: string; localKey: string; v1Notes: unknown[] | null }[],
  opens: 0, restores: 0, pbRestores: 0, stores: [] as string[],
  // merge-2026-11-08 repair: stores the test seeds (by name, shared by every open of that name) and the keys read there
  seeded: new Map<string, Map<string, unknown>>(), seededReads: [] as string[],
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
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const opened = (o: { deps: Deps }) => {
  const checkpoints = Array.from({ length: 20 }, (_, i) => ({ slot: 1_000n * BigInt(i + 1), unixTs: 1_800_000_000n + 50n * BigInt(i) }));
  return {
    wallet: { connect() {}, on: () => () => {}, preload: async () => void (await o.deps.relayer.submitter()), replica: { checkpoints } },
    canRestore: () => true,
    restore: async () => void h.pbRestores++,
    close() {},
  };
};
vi.mock('@protocol-01/pool-core/easy', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  openPrivateBalance: async (o: { deps: Deps }) => (h.opens++, opened(o)),
  restorePrivateBalance: async (o: { deps: Deps }) => (h.restores++, opened(o)),
  openWordsBalance: async (o: { deps: Deps; session: WordsSession; localKey?: Uint8Array }) => {
    h.wordsOpens.push({ storeName: o.session.storeName, localKey: hex(o.localKey ?? new Uint8Array()), v1Notes: o.deps.v1Notes ? o.deps.v1Notes() : null });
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
  liveWallet: async () => ({ view: () => ({ on: () => () => {} }), sync: async () => {}, setup: null }),
}));
vi.mock('@/lib/v2/live/idbStore', () => ({
  idbStore: (name: string) => {
    h.stores.push(name);
    const seeded = h.seeded.get(name);
    const m = seeded ?? new Map<string, unknown>();
    const read = (k: string) => { if (seeded) h.seededReads.push(`${name}:${k}`); return m.get(k); };
    return {
      get: async (k: string) => read(k), put: async (k: string, v: unknown) => void m.set(k, v), delete: async (k: string) => void m.delete(k),
      keys: async () => [...m.keys()], getAny: async (k: string) => read(k), putAny: async (k: string, v: unknown) => void m.set(k, v),
    };
  },
}));
// a v1 note on the page's bridge: words mode must not hand it to the balance (it belongs to a wallet's v1 identity).
// privacy-2026-11 fix 11: the page makes the lazy bridge (the v1 identity asked on use); this one holds a note already
vi.mock('@/lib/v2/live/v1Bridge', () => ({ lazyV1Bridge: () => ({ ready: () => true, list: () => [{ id: 'v1:a', lamports: 100_000_000n }], refresh: async () => [], prover: undefined }) }));
vi.mock('@/lib/v2/live/powSolver', () => ({ workerPowSolver: () => async () => new Uint8Array(0) }));
vi.mock('@/lib/privacy/pool/denominatedPool', () => ({ findPoolV3: () => null }));
vi.mock('@/app/_styx/StyxScene', () => ({ default: () => null }));

const wait = (f: () => void) => vi.waitFor(f, { timeout: 10_000, interval: 20 });
const jsdomU8 = globalThis.Uint8Array;
beforeAll(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor;
});
afterAll(() => {
  globalThis.Uint8Array = jsdomU8;
});
const SUBMITTER = new Uint8Array(32).fill(21);

async function boot(session: WordsSession, onWords: ((s: WordsSession) => void) | null, seeded: [string, Map<string, unknown>][] = []) {
  vi.resetModules();
  Object.assign(h, { wordsOpens: [], opens: 0, restores: 0, pbRestores: 0, stores: [], seeded: new Map(seeded), seededReads: [] });
  const rb = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));
  const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  vi.stubEnv('NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS', window.location.origin);
  vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_RELAY_URL', '/api/v2/ohttp');
  vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG', Buffer.from(gw.config).toString('hex'));
  vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN', keyConfigPin(gw.config));
  const cfgBytes = new Uint8Array(912);
  cfgBytes.set(new TextEncoder().encode('P1V2CFG'));
  new DataView(cfgBytes.buffer).setBigUint64(48 + 8 * 11, 10n, true);
  const config = pdas.config(0n).toBase58();
  const rpc = async (text: string) => {
    const one = (x: { id: unknown; method: string; params?: unknown[] }) => ({
      jsonrpc: '2.0', id: x.id,
      result: x.method === 'getAccountInfo'
        ? { context: { slot: 1 }, value: x.params?.[0] === config ? { data: [Buffer.from(cfgBytes).toString('base64'), 'base64'], executable: false, lamports: 1, owner: ZK_SHIELDED.toBase58(), rentEpoch: 0 } : null }
        : x.method === 'getSlot' ? 900 : x.method === 'getSignaturesForAddress' ? [] : null,
    });
    const req = JSON.parse(text);
    return { status: 200, body: JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)) };
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const body = () => new Response(init?.body as BodyInit).arrayBuffer().then((b) => new Uint8Array(b));
    if (u.pathname === '/api/v2/ohttp-read') {
      const r = await handleOhttpRead(gw, { upstream: rpc, guard: createReadGuard(), status: () => ({ state: 'running', position: 0 }) }, await body());
      return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } });
    }
    if (u.pathname === '/api/v2/ohttp') {
      const r = await handleOhttp(gw, {} as never, SUBMITTER, await body());
      return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } });
    }
    if (u.pathname === '/api/v2/mirror') return u.search === '?last=1' ? Response.json({ epoch: '0' }) : new Response(new Uint8Array(8), { status: 200 });
    return new Response('', { status: 404 });
  });

  const { WalletProvider } = await import('@/components/WalletProvider');
  const PayV2Live = (await import('@/lib/v2/live/PayV2Live')).default;
  const { useConnection } = await import('@solana/wallet-adapter-react');
  const { PayV2Context } = await import('@/lib/pay-v2/wire');
  const R = await import('react');
  let value: PayV2Value | null = null;
  function Grab() {
    value = R.useContext(PayV2Context);
    return null;
  }
  function App() {
    const { connection } = useConnection();
    return <PayV2Live owner={null} connection={connection} signOne={null} words={session} onWords={onWords}><Grab /></PayV2Live>;
  }
  render(<WalletProvider><App /></WalletProvider>);
  await wait(() => expect(h.wordsOpens.length).toBe(1));
  await wait(() => expect(value?.privateBalance?.canRestore()).toBe(true));
  return { value: () => value! };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('words mode on the page (wallet-2026-11-04)', () => {
  it('opens the balance of the words: their store, their local key, no v1 notes, no signature asked; option d, no wallet deposit', async () => {
    const s = wordsSession();
    const t = await boot(s, null);
    expect(h.wordsOpens[0]).toEqual({ storeName: s.storeName, localKey: hex(s.localKey), v1Notes: [] });
    expect(h.stores).toContain(s.storeName);
    expect(h.opens + h.restores).toBe(0);
    const v = t.value();
    expect(v.privateBalance?.wordsMode).toBe(true);
    expect(await v.privateBalance?.confirm()).toBe(true);
    expect(v.privateBalance?.signToOpen ?? false).toBe(false);
    expect(v.depositSigner).toBeNull();
    expect((v.oneTimeDeposit?.source as { oneTimeKeys?: unknown } | undefined)?.oneTimeKeys).toBeTruthy();
    expect(v.oneTimeDeposit?.source.address).toBe('');
    expect(v.v1Funds).toBeUndefined();
  });

  it('a restore from other words switches to their session; the store of these words is never rewritten', async () => {
    const s = wordsSession();
    const onWords = vi.fn<(n: WordsSession) => void>();
    const t = await boot(s, onWords);
    const other = wordsSession();
    await t.value().privateBalance!.restore(other.words);
    expect(onWords).toHaveBeenCalledTimes(1);
    expect(onWords.mock.calls[0][0]).toMatchObject({ typed: true, storeName: other.storeName, words: other.words });
    expect(h.pbRestores).toBe(0);
    expect(h.restores).toBe(0);
    // the same words: nothing to do
    await t.value().privateBalance!.restore(s.words);
    expect(onWords).toHaveBeenCalledTimes(1);
    // not 24 valid words: refused with pool-core's code, nothing switched
    const bad = await t.value().privateBalance!.restore(Array.from({ length: 24 }, () => 'abandon')).catch((e: unknown) => e);
    expect((bad as { code?: string }).code).toBe('invalid-words');
    expect(onWords).toHaveBeenCalledTimes(1);
    expect(h.pbRestores).toBe(0);
  });

  it('with no way to switch, a restore from other words is refused, not written into this store', async () => {
    const t = await boot(wordsSession(), null);
    const e = await t.value().privateBalance!.restore(wordsSession().words).catch((x: unknown) => x);
    expect((e as { code?: string }).code).toBe('not-ready');
    expect(h.pbRestores).toBe(0);
  });

  // merge-2026-11-08 repair (review): privacy fix 4 seals a balance made the earlier way (the clear store
  // "styx-v2-wallet", 2026-10-07) under the key of the wallet that opens it. A words session must never do that with
  // its own key, nor open that store: it would tie the earlier wallet's balance to these words on this device
  it('an earlier clear balance on the device stays as it is, unread; the words open their own store', async () => {
    const ms = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    const earlier = new Map<string, unknown>([
      ['wallet:ms', ms.slice()],
      ['wallet:mode', new TextEncoder().encode('everlasting')],
      ['v2h:00112233445566778899aabbccddeeff', new Uint8Array(90).fill(5)],
    ]);
    const before = [...earlier.entries()].map(([k, v]) => [k, hex(v as Uint8Array)]);
    const s = wordsSession();
    await boot(s, null, [['styx-v2-wallet', earlier]]);
    expect(h.wordsOpens).toHaveLength(1);
    expect(h.wordsOpens[0].storeName).toBe(s.storeName);
    expect(h.opens + h.restores).toBe(0);
    expect([...earlier.entries()].map(([k, v]) => [k, hex(v as Uint8Array)])).toEqual(before);
    expect(h.seededReads).toEqual([]);
  });
});
