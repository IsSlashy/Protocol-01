/**
 * v1-route 2026-12-03 (founder: each V1 shield protected in its process like v2, OHTTP and Tor through our relayer, the
 * user experience unchanged): the envelope wallet page as mounted on /app?wallet=phantom, WalletProvider sealedReads
 * around the envelope PayV2Live, on the real web3.js Connection, the real read routes and real OHTTP sealing against
 * in-memory gateways (the classic read worker's and the envelope relay's).
 *
 * Under the Tor Browser signal: nothing leaves before the .onion probe answered; then the chain reads, the
 * wallet-signed deposit, its polled confirmation and its funders read go sealed to <onion>/api/v2/ohttp-read, and the
 * mirror, the PoW challenge, the relay key check and a payment go to <onion>/envelope-service/api/v2/ (the sealed ones
 * sealed to the envelope relay's key). Our site gets nothing, no WebSocket is built, and the plain read proxy is never
 * asked, even when the onion's read relay answers 404. Outside Tor: the same flows on this site, as before.
 *
 * pool-core's private balance is replaced by its network shape (the deps it is given are kept and driven here); the
 * deposit's pool accounts and instruction are stand-ins (their bytes are pool-core's business, their route is not).
 */
import React, { useContext } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { createRequire } from 'node:module';
// the real web3.js (__tests__/setup.tsx stubs it for the screens)
vi.unmock('@solana/web3.js');
import { Keypair, PublicKey, SystemProgram, type Transaction } from '@solana/web3.js';
import { createGateway, keyConfigPin, type Gateway } from '../../../../../packages/pool-core/src/ohttp/index';
import { decodeRequest, encodeResponse } from '../../../../../packages/pool-core/src/ohttp/bhttp';
import { handleOhttpRead } from '../../../../../packages/pool-core/src/server/handlers';
import { createReadGuard } from '../../../../../packages/pool-core/src/server/read';
import { SUBMISSION_BYTES } from '@protocol-01/pool-core/envelope/relayer/submission';
import type { PayV2Value } from '@/envelope-runtime/lib/pay-v2/wire';

const ONION = 'http://' + 'd'.repeat(56) + '.onion';
const TB_UA = 'Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0';
const SIG = '5'.repeat(88);
/** every request the page may make on its route base (the .onion under Tor, this site outside it): nothing else */
const ONION_PATHS = /^(GET \/api\/v2\/ohttp-keys|POST \/api\/v2\/ohttp-read|GET \/envelope-service\/api\/v2\/(mirror\?(last=1|epoch=\d+|range=\d+-\d+)|pow)|POST \/envelope-service\/api\/v2\/ohttp)$/;
/** the isolated devnet envelope relay's signer PayV2Live accepts (relayReady) */
const RELAY_SIGNER = new PublicKey('BSkRdfdNY4aoYE99szB95wMkzTDAmzChFaRU6ZMoZ4g9');

const h = vi.hoisted(() => ({
  opens: 0,
  deps: null as null | { relayer: { submit(b: Uint8Array): Promise<Uint8Array>; submitter(): Promise<Uint8Array>; route: { oblivious: boolean; notice: string } }; mirror: { lastCompletedEpoch(): Promise<bigint> }; chain: { params(): Promise<unknown> } },
  ws: [] as string[],
  readModes: [] as { base: unknown; mode: unknown }[],
}));

// a real ConnectionContext: the Connection WalletProvider hands out is the one the page uses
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
// the private balance's network shape: it gets the page's deps (kept for the test) and reads the pool and the mirror
vi.mock('@protocol-01/pool-core/envelope/easy', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  openPrivateBalance: async (o: { deps: NonNullable<typeof h.deps> }) => {
    h.opens++;
    h.deps = o.deps;
    await o.deps.chain.params().catch(() => null);
    await o.deps.mirror.lastCompletedEpoch().catch(() => null);
    return { wallet: { connect() {}, on: () => () => {}, preload: async () => {} }, close() {}, on: () => () => {}, sync: async () => {}, syncState: () => ({}) };
  },
}));
vi.mock('@protocol-01/pool-core/envelope', async (orig) => {
  const real = await orig<Record<string, unknown> & { connectionPoolChain: (c: { getAccountInfo(k: PublicKey): Promise<unknown> }, era: bigint, o?: unknown) => Record<string, unknown> }>();
  return {
    ...real,
    loadV2WasmInline: () => ({}),
    createProverClient: () => ({}),
    workerBackend: () => ({}),
    // the pool's profile: read on the page's Connection, the envelope profile assumed (its bytes are not this test's)
    connectionPoolChain: (conn: { getAccountInfo(k: PublicKey): Promise<unknown> }, era: bigint, o?: unknown) => ({
      ...real.connectionPoolChain(conn, era, o),
      params: async () => {
        await conn.getAccountInfo(Keypair.generate().publicKey);
        return { epochSlots: 750n };
      },
    }),
  };
});
vi.mock('@protocol-01/pool-core/envelope/fixed-envelope', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isFixedEnvelopePool: () => true,
  assertDepositTerms: () => {},
}));
// the deposit's pool accounts (read on the page's Connection) and its instruction: stand-ins, the route is what counts
vi.mock('@protocol-01/pool-core/envelope/chain', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  readPoolAccounts: async (conn: { getAccountInfo(k: PublicKey): Promise<unknown> }) => {
    await conn.getAccountInfo(Keypair.generate().publicKey);
    return {};
  },
  vpDeposit: (owner: PublicKey) => [SystemProgram.transfer({ fromPubkey: owner, toPubkey: Keypair.generate().publicKey, lamports: 1 })],
  vpDepositEnvelope: (owner: PublicKey) => [SystemProgram.transfer({ fromPubkey: owner, toPubkey: Keypair.generate().publicKey, lamports: 1 })],
}));
vi.mock('@/envelope-runtime/lib/v2/live/adapter', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  liveWallet: async () => ({ view: () => ({ on: () => () => {} }), sync: async () => {}, setup: null, cleanShortLinks: async () => 0, generationHint: async () => false }),
}));
vi.mock('@/envelope-runtime/lib/v2/live/idbStore', async (orig) => {
  const real = await orig<{ memoryRawStore: () => unknown }>();
  return { ...real, idbStore: () => real.memoryRawStore() };
});
vi.mock('@/envelope-runtime/lib/v2/live/v1Bridge', () => ({ lazyV1Bridge: () => ({ list: async () => [], refresh: async () => [], prover: undefined, ready: () => false }) }));
vi.mock('@/envelope-runtime/lib/v2/live/powSolver', () => ({ workerPowSolver: () => async () => '1.test' }));
vi.mock('@/lib/privacy/pool/denominatedPool', () => ({ findPoolV3: () => null }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const wait = (f: () => void) => vi.waitFor(f, { timeout: 10_000, interval: 20 });

class FailingSocket extends EventTarget {
  constructor(readonly url: string) {
    super();
    h.ws.push(url);
  }
  send() {}
  close() {}
}

// web3.js builds its sockets through rpc-websockets: its browser build calls `new window.WebSocket`, as in the page
const fromWeb3 = createRequire(require.resolve('@solana/web3.js'));
const rpcWs = fromWeb3('rpc-websockets') as { WebSocket: unknown };
const rpcWsBrowser = fromWeb3(fromWeb3.resolve('rpc-websockets').replace(/index\.cjs$/, 'index.browser.cjs')) as { WebSocket: unknown };
const nodeWs = rpcWs.WebSocket;
// the PDAs and transactions need one Uint8Array realm (jsdom's global is not Node's)
const jsdomU8 = globalThis.Uint8Array;
beforeAll(() => {
  rpcWs.WebSocket = rpcWsBrowser.WebSocket;
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor;
});
afterAll(() => {
  rpcWs.WebSocket = nodeWs;
  globalThis.Uint8Array = jsdomU8;
});

interface Call { base: string; path: string; method: string; pow?: string; type?: string; size: number }

async function boot(o: { tor: boolean; readRelay?: 'ok' | 'missing' }) {
  vi.resetModules();
  h.opens = 0;
  h.deps = null;
  h.ws = [];
  h.readModes = [];
  // every ask of the page read route, with its mode: the Connection (WalletProvider) and the envelope core (PayV2Live),
  // on a fresh read route module per test (its page routes are per module)
  vi.doMock('@/lib/net/readRoute', async () => {
    const real = await vi.importActual<typeof import('@/lib/net/readRoute')>('@/lib/net/readRoute');
    return {
      ...real,
      pageReadRoute: (base?: string | null, mode?: { sealedOnly?: boolean }) => {
        h.readModes.push({ base, mode });
        return real.pageReadRoute(base, mode);
      },
    };
  });
  vi.stubGlobal('WebSocket', FailingSocket);
  if (o.tor) {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(TB_UA);
    const real = Intl.DateTimeFormat.prototype.resolvedOptions;
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
      return { ...real.call(this), timeZone: 'UTC' };
    });
  }
  const rb = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));
  const readGw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
  const relayGw: Gateway = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  vi.stubEnv('NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS', ONION);
  vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG', Buffer.from(readGw.config).toString('hex'));
  vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN', keyConfigPin(readGw.config));
  // this page is not styx.cash: the envelope relay's key comes from the build's env (as on a preview)
  vi.stubEnv('NEXT_PUBLIC_STYX_ENVELOPE_OHTTP_RELAY_URL', '/envelope-service/api/v2/ohttp');
  vi.stubEnv('NEXT_PUBLIC_STYX_ENVELOPE_OHTTP_KEY_CONFIG', Buffer.from(relayGw.config).toString('hex'));
  vi.stubEnv('NEXT_PUBLIC_STYX_ENVELOPE_OHTTP_KEY_PIN', keyConfigPin(relayGw.config));

  const calls: Call[] = [];
  const methods: { base: string; method: string }[] = [];
  const opened: { base: string; method: string; path: string; body: Uint8Array }[] = [];
  let answer: (ok: boolean) => void = () => {};
  const probe = new Promise<boolean>((r) => (answer = r));
  const rpc = (base: string) => async (text: string) => {
    const one = (x: { id: unknown; method: string }) => {
      methods.push({ base, method: x.method });
      const result = x.method === 'getAccountInfo' ? { context: { slot: 1 }, value: null }
        : x.method === 'getLatestBlockhash' ? { context: { slot: 1 }, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 10_000 } }
          : x.method === 'sendTransaction' ? SIG
            : x.method === 'getSignatureStatuses' ? { context: { slot: 2 }, value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] }
              : x.method === 'getSignaturesForAddress' ? []
                : x.method === 'getBalance' ? { context: { slot: 1 }, value: 5 }
                  : null;
      return { jsonrpc: '2.0', id: x.id, result };
    };
    const req = JSON.parse(text);
    return { status: 200, body: JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)) };
  };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    const base = u.origin;
    const body = init?.body ? new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer()) : new Uint8Array(0);
    const hd = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ base, path: u.pathname + u.search, method: init?.method ?? 'GET', pow: hd['x-styx-pow'], type: hd['content-type'], size: body.length });
    if (u.pathname === '/api/v2/ohttp-keys') return new Response(readGw.config as BodyInit, { status: (await probe) ? 200 : 404 });
    if (u.pathname === '/api/v2/ohttp-read') {
      if (o.readRelay === 'missing') return new Response('', { status: 404 });
      const r = await handleOhttpRead(readGw, { upstream: rpc(base), guard: createReadGuard() }, body);
      return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } });
    }
    if (u.pathname === '/api/v2/read') {
      const r = await rpc(base)(new TextDecoder().decode(body));
      return new Response(r.body, { status: r.status });
    }
    if (u.pathname === '/envelope-service/api/v2/mirror') return u.search === '?last=1' ? Response.json({ epoch: '0' }) : new Response(new Uint8Array(8));
    if (u.pathname === '/envelope-service/api/v2/pow') return Response.json({ bucket: String(Math.floor(Date.now() / 60_000)), challenge: '00'.repeat(16), bits: 1, bucketMs: 60_000 });
    if (u.pathname === '/envelope-service/api/v2/ohttp') {
      const d = await relayGw.decapsulate(body);
      const inner = decodeRequest(d.request);
      opened.push({ base, method: inner.method, path: inner.path, body: inner.body });
      const answerBody = inner.method === 'GET' ? RELAY_SIGNER.toBytes() : new TextEncoder().encode('{"id":"00000000000000000000000000000000"}');
      const res = await d.respond(encodeResponse({ status: 200, headers: [['content-type', 'application/octet-stream']], body: answerBody }));
      return new Response(res as BodyInit, { status: 200, headers: { 'content-type': 'message/ohttp-res' } });
    }
    return new Response('', { status: 404 });
  });

  const { WalletProvider } = await import('@/components/WalletProvider');
  const PayV2Live = (await import('@/envelope-runtime/lib/v2/live/PayV2Live')).default;
  const { PayV2Context } = await import('@/envelope-runtime/lib/pay-v2/wire');
  const { useConnection } = await import('@solana/wallet-adapter-react');
  let value: PayV2Value | null = null;
  function Grab() {
    value = useContext(PayV2Context);
    return null;
  }
  /** the envelope wallet of /app?wallet=phantom (PhantomBalance): PayV2Live on the Connection the provider hands out */
  function App({ owner }: { owner: Keypair }) {
    const { connection } = useConnection() as unknown as { connection: import('@solana/web3.js').Connection };
    const signOne = async (tx: Transaction) => {
      tx.partialSign(owner);
      return tx;
    };
    return <PayV2Live owner={owner.publicKey} connection={connection} signOne={signOne} localKey={new Uint8Array(32).fill(7)}><Grab /></PayV2Live>;
  }
  const origin = window.location.origin;
  return {
    WalletProvider, App, calls, opened,
    value: () => value,
    answerProbe: (ok: boolean) => answer(ok),
    at: (base: string) => calls.filter((c) => c.base === base),
    methodsAt: (base: string) => methods.filter((m) => m.base === base).map((m) => m.method),
    origin,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** the page under the Tor signal, its probe answered after the page is up */
async function underTor(o: { readRelay?: 'ok' | 'missing' } = {}) {
  const t = await boot({ tor: true, ...o });
  render(<t.WalletProvider sealedReads><t.App owner={Keypair.generate()} /></t.WalletProvider>);
  await sleep(300);
  // the page is up, the probe still running: the probe is the only request
  expect(t.calls.map((c) => c.base + c.path)).toEqual([`${ONION}/api/v2/ohttp-keys`]);
  t.answerProbe(true);
  return t;
}
/** ... and open, with the relay key checked */
async function openUnderTor() {
  const t = await underTor();
  await wait(() => expect(h.opens).toBe(1));
  return t;
}

describe('the envelope wallet under the Tor Browser signal (v1-route 2026-12-03)', () => {
  it('opens on the .onion: reads sealed to <onion>/api/v2/ohttp-read, the mirror and the relay key check on <onion>/envelope-service', async () => {
    const t = await openUnderTor();
    // relayReady: the relay key read sealed through the .onion, the deposit offered
    await wait(() => expect(t.value()?.depositSigner).toBeTruthy());
    expect(t.at(t.origin)).toEqual([]);
    expect(h.ws).toEqual([]);
    const paths = t.at(ONION).map((c) => `${c.method} ${c.path}`);
    expect(paths).toContain('POST /api/v2/ohttp-read');
    expect(paths).toContain('GET /envelope-service/api/v2/mirror?last=1');
    expect(paths).toContain('GET /envelope-service/api/v2/pow');
    expect(paths).toContain('POST /envelope-service/api/v2/ohttp');
    expect(paths.filter((p) => p.endsWith('/api/v2/read'))).toEqual([]);
    for (const p of paths) expect(p).toMatch(ONION_PATHS);
    expect(t.opened.map((x) => `${x.base} ${x.method} ${x.path} ${x.body.length}`)).toEqual([`${ONION} GET /api/v2/relay 0`]);
    expect(t.methodsAt(ONION)).toContain('getAccountInfo');
    // the Connection and the envelope core (its route line, its feed) ask the page read route in the sealed-only mode
    // only, on the onion: no route of theirs can move to the plain proxy
    expect(h.readModes.length).toBeGreaterThanOrEqual(2);
    for (const r of h.readModes) expect(r).toEqual({ base: ONION, mode: { sealedOnly: true } });
    // every sealed POST to the relay carried the PoW solution and the OHTTP type
    for (const c of t.at(ONION).filter((c) => c.path === '/envelope-service/api/v2/ohttp')) {
      expect(c.pow).toBe('1.test');
      expect(c.type).toBe('message/ohttp-req');
    }
  });

  it('the shield: the deposit, its blockhash, its polled confirmation and its funders read, sealed through the .onion', async () => {
    const t = await openUnderTor();
    await wait(() => expect(t.value()?.depositSigner).toBeTruthy());
    const before = t.calls.length;
    const signer = t.value()!.depositSigner!;
    expect(await signer.sendDeposit(1_000_000_000n, new Uint8Array(32).fill(3))).toBe(SIG);
    expect(await signer.funders!()).toEqual([]);
    await sleep(1_200);
    const during = t.calls.slice(before);
    expect(during.filter((c) => c.path === '/api/v2/ohttp-read').length).toBeGreaterThanOrEqual(4);
    for (const c of during) expect(c.base).toBe(ONION);
    expect(t.calls.filter((c) => c.path === '/api/v2/read')).toEqual([]);
    expect(t.at(t.origin)).toEqual([]);
    expect(h.ws).toEqual([]);
    const m = t.methodsAt(ONION);
    for (const x of ['getLatestBlockhash', 'sendTransaction', 'getSignatureStatuses', 'getSignaturesForAddress']) expect(m).toContain(x);
  });

  it('a payment: the PoW challenge and the sealed submission through the .onion, opened whole by the envelope relay', async () => {
    const t = await openUnderTor();
    await wait(() => expect(h.deps).toBeTruthy());
    // the relay key check (relayReady) first, so the window below holds the payment; the page's sync may still read
    await wait(() => expect(t.opened.some((x) => x.method === 'GET' && x.path === '/api/v2/relay')).toBe(true));
    const submission = Uint8Array.from({ length: SUBMISSION_BYTES }, (_, i) => (i * 7) & 255);
    const before = t.calls.length;
    const openedBefore = t.opened.length;
    await h.deps!.relayer.submit(submission);
    const during = t.calls.slice(before);
    // every request of the window on the onion: the PoW challenge, the sealed POST, and any sealed read of the sync
    for (const c of during) expect(c.base).toBe(ONION);
    for (const c of during) expect(`${c.method} ${c.path}`).toMatch(ONION_PATHS);
    const posts = during.filter((c) => c.method === 'POST' && c.path.startsWith('/envelope-service/'));
    expect(posts.length).toBeGreaterThanOrEqual(1);
    for (const p of posts) {
      expect(p.path).toBe('/envelope-service/api/v2/ohttp');
      expect(p.pow).toBe('1.test');
      expect(p.type).toBe('message/ohttp-req');
      expect(p.size).toBeLessThanOrEqual(262_144);
    }
    // the PoW challenge of this minute may already be held from the key check: its GET went to the onion (test 1)
    // what the envelope relay opened in the window: the submission, whole, once (a repeated key check aside)
    const inner = t.opened.slice(openedBefore);
    for (const x of inner) expect(`${x.base} ${x.method} ${x.path}`).toMatch(new RegExp(`^${ONION.replace(/\./g, '\\.')} (GET|POST) /api/v2/relay$`));
    const sent = inner.filter((x) => x.method === 'POST');
    expect(sent.length).toBe(1);
    expect(Buffer.from(sent[0].body).equals(Buffer.from(submission))).toBe(true);
    expect(t.at(t.origin)).toEqual([]);
    // the send screen's route line names Tor (FreeAmountSend shows v2.send.routeTor on a notice naming Tor)
    expect(h.deps!.relayer.route).toEqual({ oblivious: true, notice: 'Through Tor: our relayer and the RPC do not see your IP.' });
  });

  it('the onion\'s read relay answers 404: the wallet stays closed (the pool profile is unread), never a plain read, nothing to our site', async () => {
    const t = await underTor({ readRelay: 'missing' });
    // PayV2Live's fail-closed state: the pool profile could not be verified, the screens offer a retry
    await wait(() => expect(t.value()?.retryEnvelopePool).toBeTypeOf('function'));
    await sleep(300);
    expect(h.opens).toBe(0);
    expect(t.value()!.depositSigner).toBeNull();
    expect(t.calls.filter((c) => c.path === '/api/v2/ohttp-read').length).toBeGreaterThanOrEqual(1);
    expect(t.calls.filter((c) => c.path === '/api/v2/read')).toEqual([]);
    expect(t.at(t.origin)).toEqual([]);
    expect(t.methodsAt(ONION)).toEqual([]);
  });
});

describe('the envelope wallet outside Tor: unchanged', () => {
  it('everything on this site: sealed reads, the mirror, the relay key check, the deposit; no probe, nothing to an onion', async () => {
    const t = await boot({ tor: false });
    render(<t.WalletProvider sealedReads><t.App owner={Keypair.generate()} /></t.WalletProvider>);
    await wait(() => expect(t.value()?.depositSigner).toBeTruthy());
    expect(await t.value()!.depositSigner!.sendDeposit(1_000_000_000n, new Uint8Array(32).fill(3))).toBe(SIG);
    const submission = new Uint8Array(SUBMISSION_BYTES);
    await h.deps!.relayer.submit(submission);
    expect(t.at(ONION)).toEqual([]);
    const paths = t.at(t.origin).map((c) => `${c.method} ${c.path}`);
    for (const p of paths) expect(p).toMatch(ONION_PATHS);
    expect(paths.filter((p) => p.startsWith('GET /api/v2/ohttp-keys'))).toEqual([]);
    for (const p of ['POST /api/v2/ohttp-read', 'GET /envelope-service/api/v2/mirror?last=1', 'GET /envelope-service/api/v2/pow', 'POST /envelope-service/api/v2/ohttp']) expect(paths).toContain(p);
    expect(t.opened.map((x) => `${x.base} ${x.method} ${x.path}`)).toEqual([`${t.origin} GET /api/v2/relay`, `${t.origin} POST /api/v2/relay`]);
    for (const x of ['getLatestBlockhash', 'sendTransaction', 'getSignatureStatuses']) expect(t.methodsAt(t.origin)).toContain(x);
    expect(h.ws).toEqual([]);
    // the Connection and the envelope core on this site's route, sealed-only
    expect(h.readModes.length).toBeGreaterThanOrEqual(2);
    for (const r of h.readModes) expect(r.mode).toEqual({ sealedOnly: true });
    for (const r of h.readModes) expect(r.base ?? null).toBeNull();
    // the route line of the private route, as before
    expect(h.deps!.relayer.route.oblivious).toBe(true);
    expect(h.deps!.relayer.route.notice).not.toMatch(/Tor/);
  });
});
