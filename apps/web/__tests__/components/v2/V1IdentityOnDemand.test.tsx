/**
 * privacy-2026-11 fix 11 (plan review P7), the page side: the v2 private balance opens with its own signature alone
 * (the local key from unlockMessage). The v1 identity (the older pools' signature) is asked only by "Look for my old v1
 * funds", once, and the balance is not opened again for it. A balance an existing user made the earlier way (v1
 * identity first, then the unlock signature) is the same store under the same key: it opens unchanged.
 */
import React from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
vi.unmock('@solana/web3.js');
import { Keypair, type Transaction } from '@solana/web3.js';
import { sealedStorage } from '../../../../../packages/pool-core/src/easy';
import { pdas, ZK_SHIELDED } from '@protocol-01/pool-core/chain';
import type { KeyValueStore } from '@protocol-01/pool-core';

const SOL = 1_000_000_000n;
const h = vi.hoisted(() => ({
  stores: new Map<string, Map<string, unknown>>(),
  opened: [] as { store: string; ms: string | null; deps: { v1Notes?: () => unknown[] } }[],
  scans: [] as string[],
  value: null as null | { v1Funds?: { find(): Promise<{ count: number; lamports: bigint }> } },
  identities: [] as (string | null)[],
  nextIdentity: 'meta-1' as string | null,
  setOwner: null as null | ((k: Keypair) => void),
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
// the private balance as pool-core opens it: through the seal of the local key it is given (easy.ts openPrivateBalance)
vi.mock('@protocol-01/pool-core/easy', async (orig) => {
  const real = await orig<typeof import('@protocol-01/pool-core/easy')>();
  return {
    ...real,
    openPrivateBalance: async (o: { storage: KeyValueStore & { name?: string }; localKey: Uint8Array; deps: { v1Notes?: () => unknown[] } }) => {
      const ms = await real.sealedStorage(o.storage, o.localKey).get('wallet:ms');
      h.opened.push({ store: o.storage.name ?? '?', ms: ms ? Buffer.from(ms).toString('hex') : null, deps: o.deps });
      return { wallet: core(), close() {} };
    },
  };
});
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
    const m = h.stores.get(name) ?? new Map<string, unknown>();
    h.stores.set(name, m);
    return {
      name,
      get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => void m.set(k, v), delete: async (k: string) => void m.delete(k),
      keys: async () => [...m.keys()], getAny: async (k: string) => m.get(k), putAny: async (k: string, v: unknown) => void m.set(k, v),
    };
  },
  memoryRawStore: () => ({}),
}));
// the real v1 bridge (lib/v2/live/v1Bridge.ts), its privacy worker calls stubbed: one unspent 1 SOL note per scan
vi.mock('@/lib/privacy/shieldClient', () => ({
  loadEncryptedNotes: async () => [],
  mergeScanWithLocal: (chain: unknown[]) => chain,
  scanPoolLocal: async () => ({ notes: [] }),
  scanPool: async (meta: string) => {
    h.scans.push(meta);
    return { notes: [{ token: 'SOL', denomination: 1, leafIndex: 4, pool: 'pool-1', spent: false, spentKnown: true }], shieldedBalance: 1, poolSizes: [], complete: true };
  },
}));
vi.mock('@/lib/privacy/workerClient', () => ({ poolRequest: async () => { throw new Error('not exercised'); } }));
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
const KEY_A = new Uint8Array(32).fill(0xa1);
const asStore = (m: Map<string, unknown>): KeyValueStore => ({
  get: async (k) => m.get(k) as Uint8Array | undefined, put: async (k, v) => void m.set(k, v), delete: async (k) => void m.delete(k), keys: async () => [...m.keys()],
});

async function boot(owner: Keypair, seed?: (storeName: string) => Promise<void>) {
  vi.resetModules();
  h.opened = [];
  h.scans = [];
  h.value = null;
  h.identities = [];
  h.nextIdentity = 'meta-1';
  vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
  vi.stubEnv('NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS', window.location.origin);
  const cfgBytes = new Uint8Array(912);
  cfgBytes.set(new TextEncoder().encode('P1V2CFG'));
  new DataView(cfgBytes.buffer).setBigUint64(48 + 8 * 11, 10n, true);
  const config = pdas.config(0n).toBase58();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname === '/api/v2/mirror') return u.search === '?last=1' ? Response.json({ epoch: '0' }) : new Response('', { status: 404 });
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
  const mod = await import('@/lib/v2/live/PayV2Live');
  if (seed) await seed(mod.balanceStoreName(owner.publicKey.toBase58()));
  const PayV2Live = mod.default;
  const { useConnection } = await import('@solana/wallet-adapter-react');
  const { PayV2Context } = await import('@/lib/pay-v2/wire');
  const R = await import('react');
  function Grab() {
    h.value = R.useContext(PayV2Context) as typeof h.value;
    return null;
  }
  // PayApp's v1Identity: the older pools' signature, asked now; null when refused
  const v1Identity = async () => {
    h.identities.push(h.nextIdentity);
    return h.nextIdentity;
  };
  function App() {
    const { connection } = useConnection();
    const [o, setO] = R.useState(owner);
    h.setOwner = setO;
    const signOne = async (tx: Transaction) => tx;
    return (
      <PayV2Live v1Identity={v1Identity} owner={o.publicKey} connection={connection} signOne={signOne} localKey={KEY_A} openWithSignature={async () => false}>
        <Grab />
      </PayV2Live>
    );
  }
  render(<WalletProvider><App /></WalletProvider>);
  await wait(() => expect(h.value?.v1Funds).toBeTruthy());
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  h.stores.clear();
});

describe('privacy-2026-11 fix 11: the private balance opens without the v1 identity', () => {
  it('an existing balance (made with the v1 identity first) opens the same: its store, under the unlock key, no v1 signature', async () => {
    const owner = Keypair.generate();
    const ms = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
    let seeded = '';
    await boot(owner, async (name) => {
      // the store the earlier flow left: the plug-and-play balance of this wallet, sealed under its unlock key
      const m = new Map<string, unknown>();
      h.stores.set(name, m);
      await sealedStorage(asStore(m), KEY_A).put('wallet:ms', ms);
      seeded = name;
    });
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0].store).toBe(seeded);
    expect(h.opened[0].ms).toBe(Buffer.from(ms).toString('hex'));
    // nothing asked or read for the older pools at open
    expect(h.identities).toEqual([]);
    expect(h.scans).toEqual([]);
    expect(h.opened[0].deps.v1Notes!()).toEqual([]);
  });

  it('"Look for my old v1 funds" asks the v1 identity then, once, reads with it, and opens nothing again', async () => {
    await boot(Keypair.generate());
    let r: unknown;
    await act(async () => {
      r = await h.value!.v1Funds!.find();
    });
    expect(r).toEqual({ count: 1, lamports: SOL });
    expect(h.identities).toEqual(['meta-1']);
    expect(h.scans).toEqual(['meta-1']);
    // the notes found are the balance's v1 notes (migrate_v1), on the balance already open
    expect(h.opened[0].deps.v1Notes!()).toEqual([{ id: '1:4', lamports: SOL }]);
    await act(async () => {
      await h.value!.v1Funds!.find();
    });
    expect(h.identities).toEqual(['meta-1']);
    expect(h.scans).toEqual(['meta-1', 'meta-1']);
    await new Promise((res) => setTimeout(res, 200));
    expect(h.opened).toHaveLength(1);
  });

  it('the v1 identity refused: nothing is read, and the search says why', async () => {
    await boot(Keypair.generate());
    h.nextIdentity = null;
    let err: unknown = null;
    await act(async () => {
      await h.value!.v1Funds!.find().catch((e) => (err = e));
    });
    expect((err as { code?: string }).code).toBe('v1-identity');
    expect(h.scans).toEqual([]);
    expect(h.opened[0].deps.v1Notes!()).toEqual([]);
  });

  it("another wallet connected: the first wallet's v1 identity is not used, its own is asked", async () => {
    await boot(Keypair.generate());
    await act(async () => {
      await h.value!.v1Funds!.find();
    });
    expect(h.identities).toEqual(['meta-1']);
    const v1FundsBefore = h.value!.v1Funds;
    h.nextIdentity = 'meta-2';
    await act(async () => h.setOwner!(Keypair.generate()));
    await wait(() => expect(h.opened).toHaveLength(2));
    await wait(() => expect(h.value?.v1Funds && h.value.v1Funds !== v1FundsBefore).toBe(true));
    // the second wallet's balance is attached (its bridge in place) a moment after its open
    await new Promise((res) => setTimeout(res, 300));
    expect(h.opened[1].deps.v1Notes!()).toEqual([]);
    await act(async () => {
      await h.value!.v1Funds!.find();
    });
    expect(h.identities).toEqual(['meta-1', 'meta-2']);
    expect(h.scans).toEqual(['meta-1', 'meta-2']);
  });
});
