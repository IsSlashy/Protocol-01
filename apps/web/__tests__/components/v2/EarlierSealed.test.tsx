/**
 * privacy-2026-11 fix 4 (plan review W5), the page side: a private balance made the earlier way (the store
 * "styx-v2-wallet", 2026-10-07 10:11 to 15:27 UTC) kept its master secret in clear and any wallet on the device opened
 * it. PayV2Live now waits for the private balance's signature, seals the store under that wallet's local key before the
 * core reads it (pool-core sealClearBalance), and reads it through the seal; a store sealed by another wallet is left
 * as it is and this wallet opens its own balance.
 *
 * The same page harness checks fix 7 (plan review P5) at the page: the mirror the page hands the core asks the
 * catch-up tail at its first ?last (pool-core catchUpPlan), whatever the device holds.
 */
import React from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
vi.unmock('@solana/web3.js');
import { Keypair, type Transaction } from '@solana/web3.js';
import { sealClearBalance, sealedStorage } from '../../../../../packages/pool-core/src/easy';
import { pdas, ZK_SHIELDED } from '@protocol-01/pool-core/chain';
import type { KeyValueStore } from '@protocol-01/pool-core';

const h = vi.hoisted(() => ({
  stores: new Map<string, Map<string, unknown>>(),
  cores: [] as { storage: KeyValueStore; mirror?: { lastCompletedEpoch(): Promise<bigint> } }[],
  mirrorUrls: [] as string[],
  lastEpoch: '0',
  lives: [] as { records?: unknown; plug?: unknown }[],
  opens: 0,
  value: null as null | { privateBalance: { signToOpen?: unknown } | null },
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
const core = () => ({ connect() {}, on: () => () => {}, preload: async () => {}, replica: { checkpoints: [] }, lock() {} });
vi.mock('@protocol-01/pool-core/easy', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  openPrivateBalance: async () => {
    h.opens++;
    return { wallet: core(), close() {} };
  },
}));
vi.mock('@protocol-01/pool-core', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  loadV2WasmInline: () => ({}),
  createProverClient: () => ({}),
  workerBackend: () => ({}),
  createStyxWallet: (o: { storage: KeyValueStore }) => {
    h.cores.push(o);
    return core();
  },
}));
vi.mock('@/lib/v2/live/adapter', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  liveWallet: async (o: { records?: unknown; plug?: unknown }) => {
    h.lives.push(o);
    return { view: () => ({ on: () => () => {} }), sync: async () => {}, setup: null };
  },
}));
// IndexedDB by name, shared across the page's opens (the earlier store is seeded by the test)
vi.mock('@/lib/v2/live/idbStore', () => ({
  idbStore: (name: string) => {
    const m = h.stores.get(name) ?? new Map<string, unknown>();
    h.stores.set(name, m);
    return {
      get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => void m.set(k, v), delete: async (k: string) => void m.delete(k),
      keys: async () => [...m.keys()], getAny: async (k: string) => m.get(k), putAny: async (k: string, v: unknown) => void m.set(k, v),
    };
  },
  memoryRawStore: () => ({}),
}));
vi.mock('@/lib/v2/live/v1Bridge', () => ({ lazyV1Bridge: () => ({ ready: () => false, list: () => [], refresh: async () => [], prover: undefined }) }));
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const KEY_A = new Uint8Array(32).fill(0xa1);
const KEY_B = new Uint8Array(32).fill(0xb2);
const hex = (b: unknown) => Buffer.from(b as Uint8Array).toString('hex');

/** the earlier store of 2026-10-07: the master secret and the mode in clear (as the core wrote them over the raw store) */
function seedEarlier() {
  const ms = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const m = new Map<string, unknown>([
    ['wallet:ms', ms.slice()],
    ['wallet:mode', new TextEncoder().encode('everlasting')],
    ['v2h:00112233445566778899aabbccddeeff', new Uint8Array(90).fill(5)],
  ]);
  h.stores.set('styx-v2-wallet', m);
  return { m, ms };
}
const asStore = (m: Map<string, unknown>): KeyValueStore => ({
  get: async (k) => m.get(k) as Uint8Array | undefined, put: async (k, v) => void m.set(k, v), delete: async (k) => void m.delete(k), keys: async () => [...m.keys()],
});

async function boot(localKey: Uint8Array | null) {
  vi.resetModules();
  h.cores = [];
  h.lives = [];
  h.opens = 0;
  h.value = null;
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  vi.stubEnv('NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS', window.location.origin);
  const cfgBytes = new Uint8Array(912);
  cfgBytes.set(new TextEncoder().encode('P1V2CFG'));
  new DataView(cfgBytes.buffer).setBigUint64(48 + 8 * 11, 10n, true);
  const config = pdas.config(0n).toBase58();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname === '/api/v2/mirror') {
      h.mirrorUrls.push(u.search);
      return u.search === '?last=1' ? Response.json({ epoch: h.lastEpoch }) : new Response('', { status: 404 });
    }
    const req = init?.body ? JSON.parse(String(init.body)) : null;
    const one = (x: { id: unknown; method: string; params?: unknown[] }) => ({
      jsonrpc: '2.0', id: x.id,
      result: x.method === 'getAccountInfo'
        ? { context: { slot: 1 }, value: x.params?.[0] === config ? { data: [Buffer.from(cfgBytes).toString('base64'), 'base64'], executable: false, lamports: 1, owner: ZK_SHIELDED.toBase58(), rentEpoch: 0 } : null }
        : x.method === 'getSlot' ? 900 : null,
    });
    if (req) return Response.json(Array.isArray(req) ? req.map(one) : one(req));
    return new Response('', { status: 404 });
  });
  const { WalletProvider } = await import('@/components/WalletProvider');
  const PayV2Live = (await import('@/lib/v2/live/PayV2Live')).default;
  const { useConnection } = await import('@solana/wallet-adapter-react');
  const { PayV2Context } = await import('@/lib/pay-v2/wire');
  const R = await import('react');
  function Grab() {
    h.value = R.useContext(PayV2Context) as typeof h.value;
    return null;
  }
  function App({ owner }: { owner: Keypair }) {
    const { connection } = useConnection();
    const signOne = async (tx: Transaction) => tx;
    return (
      <PayV2Live owner={owner.publicKey} connection={connection} signOne={signOne} localKey={localKey} openWithSignature={async () => false}>
        <Grab />
      </PayV2Live>
    );
  }
  render(<WalletProvider><App owner={Keypair.generate()} /></WalletProvider>);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  h.stores.clear();
  h.mirrorUrls = [];
  h.lastEpoch = '0';
});

describe('privacy-2026-11 fix 4: the earlier balance is sealed at open', () => {
  it('opened by a wallet: sealed under its key before the core reads it, read through the seal, its records sealed too', async () => {
    const { m, ms } = seedEarlier();
    await boot(KEY_A);
    await wait(() => expect(h.cores).toHaveLength(1));
    expect(h.opens).toBe(0);
    // no clear master secret left in the store
    expect((m.get('wallet:ms') as Uint8Array).length).toBe(72);
    for (const v of m.values()) if (v instanceof Uint8Array) expect(hex(v)).not.toContain(hex(ms));
    // the core reads the same secret, through the seal
    expect(hex(await h.cores[0].storage.get('wallet:ms'))).toBe(hex(ms));
    expect(hex(await sealedStorage(asStore(m), KEY_A).get('wallet:ms'))).toBe(hex(ms));
    expect(new TextDecoder().decode(await h.cores[0].storage.get('wallet:mode'))).toBe('everlasting');
    // the screens' records go to the sealed records of the same key
    expect(h.lives[0].records).toBeTruthy();
  });

  it('no signature yet: the card asks for it; the store is not touched and nothing opens', async () => {
    const { m, ms } = seedEarlier();
    await boot(null);
    await wait(() => expect(h.value?.privateBalance?.signToOpen).toBeTypeOf('function'));
    await sleep(300);
    expect(h.cores).toHaveLength(0);
    expect(h.opens).toBe(0);
    expect(hex(m.get('wallet:ms'))).toBe(hex(ms));
  });

  it('sealed by another wallet: left as it is; this wallet opens its own balance', async () => {
    const { m } = seedEarlier();
    expect(await sealClearBalance(asStore(m), KEY_A)).toBe('sealed');
    const before = new Map([...m].map(([k, v]) => [k, hex(v)]));
    await boot(KEY_B);
    await wait(() => expect(h.opens).toBe(1));
    expect(h.cores).toHaveLength(0);
    expect(new Map([...m].map(([k, v]) => [k, hex(v)]))).toEqual(before);
  });

  it('opened again by the wallet that sealed it: the same balance, nothing to seal', async () => {
    const { m, ms } = seedEarlier();
    expect(await sealClearBalance(asStore(m), KEY_A)).toBe('sealed');
    const before = new Map([...m].map(([k, v]) => [k, hex(v)]));
    await boot(KEY_A);
    await wait(() => expect(h.cores).toHaveLength(1));
    expect(hex(await h.cores[0].storage.get('wallet:ms'))).toBe(hex(ms));
    expect(new Map([...m].map(([k, v]) => [k, hex(v)]))).toEqual(before);
  });
});

describe('privacy-2026-11 fix 7: the mirror of the page asks the catch-up tail', () => {
  it('at its first ?last: the newest 16 ranges of 16 and the windows after them, whatever the device holds', async () => {
    seedEarlier();
    await boot(KEY_A);
    await wait(() => expect(h.cores).toHaveLength(1));
    h.lastEpoch = '300';
    h.mirrorUrls = [];
    await h.cores[0].mirror!.lastCompletedEpoch();
    // last 300: the ranges of 16 from 32 to 287, then 288 to 300 alone (a device lacking nothing asks them too)
    const want = [...Array.from({ length: 16 }, (_, k) => `?range=${32 + 16 * k}-${47 + 16 * k}`), ...Array.from({ length: 13 }, (_, k) => `?epoch=${288 + k}`)];
    await wait(() => expect(new Set(h.mirrorUrls)).toEqual(new Set(['?last=1', ...want])));
  });
});
