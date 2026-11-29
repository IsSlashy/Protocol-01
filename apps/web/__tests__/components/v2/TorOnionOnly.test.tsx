/**
 * tor-2026-10-14 (the real-Tor test, reports/tortest.md failures 1 and 2): under the Tor Browser signal the page
 * started on our site's read route while the .onion probe ran. The private balance opened on that first Connection,
 * read through it (sealed reads to <site>/api/v2/ohttp-read through the Tor exit, at the start and at the end of a
 * sync) and subscribed the pool logs on it (routed was false, the endpoint was not the onion's): a subscription whose
 * WebSocket never connects stays in web3.js and is tried again for the life of the page. The contract now: under the
 * signal nothing on the read paths goes to our site before the probe answered, the .onion carries everything after,
 * our site only when the probe failed, and no WebSocket is ever built. Outside Tor nothing changes.
 *
 * The real components (WalletProvider, PayV2Live, the claim page), the real web3.js Connection and read routes, real
 * OHTTP sealing against an in-memory gateway; pool-core's private balance is replaced by its network shape (the core's
 * open() reads the pool parameters and subscribes to the landings, its sync runner reads the mirror and, at its end,
 * the chain). WebSockets: web3.js's socket factory is pointed at rpc-websockets' browser build, which builds
 * `new window.WebSocket`, and the global is a counting stand-in that fails like the Tor test's (405, abnormal close).
 */
import React, { useContext } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { createRequire } from 'node:module';
// the real web3.js (__tests__/setup.tsx stubs it for the screens)
vi.unmock('@solana/web3.js');
import { Keypair, type Transaction } from '@solana/web3.js';
import { createGateway, keyConfigPin } from '../../../../../packages/pool-core/src/ohttp/index';
import { handleOhttpRead } from '../../../../../packages/pool-core/src/server/handlers';
import { createReadGuard } from '../../../../../packages/pool-core/src/server/read';
import { pdas, ZK_SHIELDED } from '@protocol-01/pool-core/chain';
import type { PayV2Value } from '@/lib/pay-v2/wire';

const ONION = 'http://' + 'c'.repeat(56) + '.onion';
const TB_UA = 'Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0';
const SIG = '5'.repeat(88);

const h = vi.hoisted(() => ({
  phase: 'load',
  opens: 0,
  syncEnds: 0,
  awaiting: false,
  gate: { promise: Promise.resolve(), open: () => {} },
  ws: [] as { url: string; phase: string }[],
}));

// a real ConnectionContext: the Connection WalletProvider hands out is the one the pages use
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
// the network shape of pool-core's openPrivateBalance (easy.ts, wallet/core.ts open()); its runner is not stopped by
// close(), like the real one
vi.mock('@protocol-01/pool-core/easy', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  openPrivateBalance: async (o: { deps: { chain: { params(): Promise<unknown>; onLogs(cb: () => void, awaiting: () => boolean): () => void; accumulator(): Promise<unknown>; checkpointRow(n: bigint): Promise<unknown>; clock(): Promise<unknown> }; mirror: { lastCompletedEpoch(): Promise<bigint>; window(e: bigint): Promise<Uint8Array> } } }) => {
    h.opens++;
    const chain = o.deps.chain;
    await chain.params().catch(() => null);
    let off: (() => void) | null = chain.onLogs(() => {}, () => h.awaiting);
    void (async () => {
      await o.deps.mirror.lastCompletedEpoch().catch(() => null);
      await o.deps.mirror.window(0n).catch(() => null);
      await h.gate.promise;
      for (const read of [() => chain.accumulator(), () => chain.checkpointRow(1n), () => chain.clock()]) await read().catch(() => null);
      h.syncEnds++;
    })();
    return { wallet: { connect() {}, on: () => () => {} }, close() { off?.(); off = null; } };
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
  idbStore: () => {
    const m = new Map<string, unknown>();
    return {
      get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => void m.set(k, v), delete: async (k: string) => void m.delete(k),
      keys: async () => [...m.keys()], getAny: async (k: string) => m.get(k), putAny: async (k: string, v: unknown) => void m.set(k, v),
    };
  },
}));
vi.mock('@/lib/v2/live/v1Bridge', () => ({ lazyV1Bridge: () => ({ ready: () => false, list: () => [], refresh: async () => [], prover: undefined }) }));
vi.mock('@/lib/v2/live/powSolver', () => ({ workerPowSolver: () => async () => new Uint8Array(0) }));
vi.mock('@/lib/privacy/pool/denominatedPool', () => ({ findPoolV3: () => null }));
vi.mock('@/app/_styx/StyxScene', () => ({ default: () => null }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wait = (f: () => void) => vi.waitFor(f, { timeout: 10_000, interval: 20 });

/** a WebSocket that never opens: what the Tor test saw (405 on ws://, an abnormal close on wss://) */
class FailingSocket extends EventTarget {
  onopen: unknown = null;
  onmessage: unknown = null;
  onerror: ((e: Event) => void) | null = null;
  onclose: ((e: Event) => void) | null = null;
  constructor(readonly url: string) {
    super();
    h.ws.push({ url, phase: h.phase });
    setTimeout(() => {
      const err = new Event('error');
      this.onerror?.(err);
      this.dispatchEvent(err);
      const close = Object.assign(new Event('close'), { code: 1006, reason: '' });
      this.onclose?.(close);
      this.dispatchEvent(close);
    }, 1);
  }
  send() {}
  close() {}
}

// web3.js (its node build here) asks rpc-websockets' WebSocket(url) at each connect: the browser build builds
// `new window.WebSocket`, as in the page
const fromWeb3 = createRequire(require.resolve('@solana/web3.js'));
const rpcWs = fromWeb3('rpc-websockets') as { WebSocket: unknown };
const rpcWsBrowser = fromWeb3(fromWeb3.resolve('rpc-websockets').replace(/index\.cjs$/, 'index.browser.cjs')) as { WebSocket: unknown };
const nodeWs = rpcWs.WebSocket;
// the global Uint8Array here is jsdom's while Buffer, TextEncoder and web3.js make Node's: the PDAs (the deposit, the
// pool accounts) need one realm
const jsdomU8 = globalThis.Uint8Array;
beforeAll(() => {
  rpcWs.WebSocket = rpcWsBrowser.WebSocket;
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor;
});
afterAll(() => {
  rpcWs.WebSocket = nodeWs;
  globalThis.Uint8Array = jsdomU8;
});

interface Call { base: string; path: string; phase: string }
interface RpcCall { base: string; method: string; phase: string }

async function boot(o: { tor: boolean }) {
  vi.resetModules();
  h.phase = 'load';
  h.opens = 0;
  h.syncEnds = 0;
  h.awaiting = false;
  h.ws = [];
  let open = () => {};
  h.gate = { promise: new Promise<void>((r) => (open = r)), open: () => open() };
  vi.stubGlobal('WebSocket', FailingSocket);
  if (o.tor) {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(TB_UA);
    const real = Intl.DateTimeFormat.prototype.resolvedOptions;
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...real.call(this), timeZone: 'UTC' };
    });
  }
  const rb = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));
  const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  vi.stubEnv('NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS', ONION);
  vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG', Buffer.from(gw.config).toString('hex'));
  vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN', keyConfigPin(gw.config));

  const origin = window.location.origin;
  const config = pdas.config(0n).toBase58();
  const cfgBytes = new Uint8Array(912);
  cfgBytes.set(new TextEncoder().encode('P1V2CFG'));
  const calls: Call[] = [];
  const rpcCalls: RpcCall[] = [];
  let answer: (ok: boolean) => void = () => {};
  const probe = new Promise<boolean>((r) => (answer = r));
  const rpc = (base: string) => async (text: string) => {
    const one = (x: { id: unknown; method: string; params?: unknown[] }) => {
      rpcCalls.push({ base, method: x.method, phase: h.phase });
      const result = x.method === 'getAccountInfo'
        ? { context: { slot: 1 }, value: x.params?.[0] === config ? { data: [Buffer.from(cfgBytes).toString('base64'), 'base64'], executable: false, lamports: 1, owner: ZK_SHIELDED.toBase58(), rentEpoch: 0 } : null }
        : x.method === 'getSlot' ? 900
          : x.method === 'getLatestBlockhash' ? { context: { slot: 1 }, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 10_000 } }
            : x.method === 'sendTransaction' ? SIG
              : x.method === 'getSignatureStatuses' ? { context: { slot: 2 }, value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] }
                : x.method === 'getSignaturesForAddress' ? []
                  : null;
      return { jsonrpc: '2.0', id: x.id, result };
    };
    const req = JSON.parse(text);
    return { status: 200, body: JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)) };
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const base = u.origin;
    calls.push({ base, path: u.pathname, phase: h.phase });
    if (u.pathname === '/api/v2/ohttp-read') {
      const body = new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
      const r = await handleOhttpRead(gw, { upstream: rpc(base), guard: createReadGuard() }, body);
      return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } });
    }
    if (u.pathname === '/api/v2/ohttp-keys') return new Response(gw.config as BodyInit, { status: (await probe) ? 200 : 404 });
    if (u.pathname === '/api/v2/mirror') return u.search === '?last=1' ? Response.json({ epoch: '0' }) : new Response(new Uint8Array(8), { status: 200 });
    return new Response('', { status: 404 });
  });

  const { WalletProvider } = await import('@/components/WalletProvider');
  const PayV2Live = (await import('@/lib/v2/live/PayV2Live')).default;
  const ClaimLanding = (await import('@/app/claim/ClaimLanding')).default;
  const { PayV2Context } = await import('@/lib/pay-v2/wire');
  const { useConnection } = await import('@solana/wallet-adapter-react');
  let value: PayV2Value | null = null;

  function Grab() {
    value = useContext(PayV2Context);
    return null;
  }
  /** the /app page of one wallet: PayV2Live on the Connection the provider hands out, mounted at once */
  function App({ owner }: { owner: Keypair }) {
    const { connection } = useConnection();
    const signOne = async (tx: Transaction) => {
      tx.partialSign(owner);
      return tx;
    };
    return (
      <PayV2Live owner={owner.publicKey} connection={connection} signOne={signOne} localKey={new Uint8Array(32).fill(7)}>
        <Grab />
      </PayV2Live>
    );
  }
  const api = (base: string, phase?: string) => calls.filter((c) => c.base === base && c.path.startsWith('/api/') && (!phase || c.phase === phase));
  /** the JSON-RPC methods the gateway opened from the sealed reads posted to `base` */
  const methods = (base: string, phase?: string) => rpcCalls.filter((c) => c.base === base && (!phase || c.phase === phase)).map((c) => c.method);
  return {
    WalletProvider, App, ClaimLanding, useConnection,
    value: () => value,
    answerProbe: (ok: boolean) => answer(ok),
    calls,
    site: (phase?: string) => api(origin, phase),
    onion: (phase?: string) => api(ONION, phase),
    siteMethods: (phase?: string) => methods(origin, phase),
    onionMethods: (phase?: string) => methods(ONION, phase),
    ws: (phase?: string) => h.ws.filter((w) => !phase || w.phase === phase),
  };
}

/** the payer's or the receiver's /app under the Tor signal, the probe answering after the page is up */
async function openUnderTor() {
  const t = await boot({ tor: true });
  render(<t.WalletProvider><t.App owner={Keypair.generate()} /></t.WalletProvider>);
  await sleep(300);
  // the page is up, the probe still running: the probe is the only request
  expect(t.calls.map((c) => c.base + c.path)).toEqual([`${ONION}/api/v2/ohttp-keys`]);
  h.phase = 'sync start';
  t.answerProbe(true);
  await wait(() => expect(h.opens).toBeGreaterThan(0));
  await wait(() => expect(t.onion().some((c) => c.path === '/api/v2/mirror')).toBe(true));
  return t;
}

/** a WebSocket that failed is tried again within 1 s (rpc-websockets): a lingering one shows up in this window */
const settle = () => sleep(1_200);

afterEach(async () => {
  // the page goes, and the syncs it started end on this test's network, not on the next one's
  cleanup();
  h.gate.open();
  await wait(() => expect(h.syncEnds).toBe(h.opens));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('under the Tor Browser signal, nothing goes to our site and no WebSocket is built (tor-2026-10-14)', () => {
  it('sync start: the private balance opens on the .onion, after the probe answered', async () => {
    const t = await openUnderTor();
    await settle();
    expect(t.site()).toEqual([]);
    expect(t.ws()).toEqual([]);
    // the pool parameters, read by the page and by the core, sealed through the .onion
    expect(t.onionMethods('sync start').filter((m) => m === 'getAccountInfo').length).toBeGreaterThanOrEqual(2);
  });

  it('sync end: one private balance, one sync, its last reads on the .onion', async () => {
    const t = await openUnderTor();
    h.phase = 'sync end';
    h.gate.open();
    await wait(() => expect(h.syncEnds).toBe(h.opens));
    await settle();
    expect(t.site('sync end')).toEqual([]);
    expect(t.ws('sync end')).toEqual([]);
    expect(t.onionMethods('sync end').length).toBeGreaterThanOrEqual(3);
    // the Tor test read every mirror window twice: a second balance had opened on the first Connection
    expect(h.opens).toBe(1);
  });

  it('the deposit and its confirmation: polled through the .onion, no WebSocket', async () => {
    const t = await openUnderTor();
    h.gate.open();
    await wait(() => expect(h.syncEnds).toBe(h.opens));
    h.phase = 'deposit';
    await wait(() => expect(t.value()?.depositSigner).toBeTruthy());
    expect(await t.value()!.depositSigner!.sendDeposit(1n, new Uint8Array(32).fill(3))).toBe(SIG);
    await settle();
    expect(t.site('deposit')).toEqual([]);
    expect(t.ws('deposit')).toEqual([]);
    const methods = t.onionMethods('deposit');
    expect(methods).toContain('sendTransaction');
    expect(methods).toContain('getSignatureStatuses');
  });

  it('the receiver page awaiting a landing: the landing feed polls through the .onion, no WebSocket', async () => {
    const t = await boot({ tor: true });
    // the receiver waits for the payment: the core reads the landing feed while a landing is awaited
    h.awaiting = true;
    render(<t.WalletProvider><t.App owner={Keypair.generate()} /></t.WalletProvider>);
    await sleep(300);
    expect(t.calls.map((c) => c.base + c.path)).toEqual([`${ONION}/api/v2/ohttp-keys`]);
    h.phase = 'awaiting';
    t.answerProbe(true);
    await wait(() => expect(t.onionMethods('awaiting').filter((m) => m === 'getSignaturesForAddress').length).toBeGreaterThanOrEqual(2));
    await settle();
    expect(t.site()).toEqual([]);
    expect(t.ws()).toEqual([]);
    expect(h.opens).toBe(1);
  });

  it('the claim page: its slot read waits for the probe, then goes to the .onion', async () => {
    const t = await boot({ tor: true });
    render(<t.WalletProvider><t.ClaimLanding /></t.WalletProvider>);
    await sleep(300);
    expect(t.calls.map((c) => c.base + c.path)).toEqual([`${ONION}/api/v2/ohttp-keys`]);
    h.phase = 'detected';
    t.answerProbe(true);
    await wait(() => expect(t.onionMethods('detected').filter((m) => m === 'getSlot')).toHaveLength(1));
    await settle();
    expect(t.site()).toEqual([]);
    expect(t.ws()).toEqual([]);
  });

  it('the Connection names the .onion from the first render: the stealth worker PayApp configures from it never names our site', async () => {
    const t = await boot({ tor: true });
    const seen: string[] = [];
    function Endpoint() {
      seen.push((t.useConnection().connection as { rpcEndpoint: string }).rpcEndpoint);
      return null;
    }
    render(<t.WalletProvider><Endpoint /></t.WalletProvider>);
    t.answerProbe(true);
    await wait(() => expect(t.calls.length).toBe(1));
    await sleep(100);
    expect(new Set(seen)).toEqual(new Set([`${ONION}/api/v2/read`]));
  });

  it('the probe fails: the held reads go to our site after its answer (the fallback), one balance, no WebSocket', async () => {
    const t = await boot({ tor: true });
    render(<t.WalletProvider><t.ClaimLanding /><t.App owner={Keypair.generate()} /></t.WalletProvider>);
    await sleep(300);
    expect(t.calls.map((c) => c.base + c.path)).toEqual([`${ONION}/api/v2/ohttp-keys`]);
    h.phase = 'fallback';
    t.answerProbe(false);
    await wait(() => expect(h.opens).toBe(1));
    await wait(() => expect(t.siteMethods().filter((m) => m === 'getSlot').length).toBeGreaterThanOrEqual(1));
    await settle();
    expect(t.onion()).toEqual([{ base: ONION, path: '/api/v2/ohttp-keys', phase: 'load' }]);
    expect(t.ws()).toEqual([]);
    expect(h.opens).toBe(1);
  });
});

describe('outside Tor nothing changes', () => {
  it('no probe, the reads on our site from the start, no WebSocket', async () => {
    const t = await boot({ tor: false });
    render(<t.WalletProvider><t.ClaimLanding /><t.App owner={Keypair.generate()} /></t.WalletProvider>);
    await wait(() => expect(h.opens).toBe(1));
    await wait(() => expect(t.siteMethods().filter((m) => m === 'getSlot')).toHaveLength(1));
    await settle();
    expect(t.onion()).toEqual([]);
    expect(t.ws()).toEqual([]);
  });
});

describe('a page that goes before its balance opened (tor-2026-10-14, the double sync)', () => {
  it('opens none: no second sync left running unseen', async () => {
    const t = await boot({ tor: false });
    const { unmount } = render(<t.WalletProvider><t.App owner={Keypair.generate()} /></t.WalletProvider>);
    unmount();
    await settle();
    expect(h.opens).toBe(0);
    expect(t.calls.some((c) => c.path === '/api/v2/mirror')).toBe(false);
  });
});
