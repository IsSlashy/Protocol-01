/**
 * The simulated world of the e2e suite (SimPool, our relayer through the HTTP handlers, the mirror), shared by the
 * WP10d wallet tests. `fetchFn` records every request a wallet makes (url, body, time).
 */
import { PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createStyxWallet, type StyxEvent } from '../src/wallet.js';
import { createRelayer } from '../src/relayer/index.js';
import { handleMigrate, handleMirror, handleRelay, handleStatus, handleSweep } from '../src/server/handlers.js';
import type { V1Prover } from '../src/migrate.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryMedium, MemoryStore, type KeyValueStore } from '../src/vault.js';
import { platformCsprng, randomBytes, type Csprng } from '../src/rng.js';
import { DEFAULT_POOL_PARAMS, PROFILE_V61, type PoolParams } from '../src/constants.js';
import { h, w } from './fixture.js';
import type { PoolChain } from '../src/wallet/types.js';
import { SimPool } from './simpool.js';

export const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();

export function world(o: { params?: Partial<PoolParams>; store?: KeyValueStore; ip?: string; ready?: () => boolean } = {}) {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example', 'https://rpc-b.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V61),
    rng: platformCsprng, epochSlots: 750n, store: o.store ?? new MemoryStore(), sleep: async () => {}, relayerKey: new PublicKey(SUBMITTER), log: () => {}, ready: o.ready,
    claimOk: (s) => claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, sim.deployment, SUBMITTER, PROFILE_V61)),
  });
  const mirror = sim.mirror();
  const requests: { url: string; body?: Uint8Array; at: number }[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    requests.push({ url, body: init?.body, at: performance.now() });
    const u = new URL(url);
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(relayer, SUBMITTER, { method: init?.method ?? 'GET', ip: o.ip ?? '203.0.113.9', body: init?.body })
      : u.pathname === '/api/v2/migrate'
        ? await handleMigrate(relayer, { method: init?.method ?? 'GET', ip: o.ip ?? '203.0.113.9', body: init?.body })
        : u.pathname === '/api/v2/sweep'
          ? await handleSweep(relayer, { method: init?.method ?? 'GET', ip: o.ip ?? '203.0.113.9', body: init?.body })
          : u.pathname === '/api/v2/status'
            ? handleStatus(relayer, u.searchParams)
            : await handleMirror(mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  let clock = sim.unixTs;
  const params = { ...DEFAULT_POOL_PARAMS, ...(o.params ?? {}) };
  const mk = (mo: { wrapRelayer?: (r: ReturnType<typeof httpRelayer>) => ReturnType<typeof httpRelayer>; rng?: Csprng; wrapChain?: (c: PoolChain) => PoolChain; v1Notes?: () => { id: string; lamports: bigint }[]; v1Prover?: V1Prover; storage?: KeyValueStore } = {}) => {
    const events: StyxEvent[] = [];
    const chain = (mo.wrapChain ?? ((c) => c))({ ...sim.chain(), params: async () => params });
    const storage = mo.storage ?? new MemoryStore();
    const wal = createStyxWallet({
      w, storage, media: [new MemoryMedium('usb')], mirror: httpMirror('https://styx.test', fetchFn),
      relayer: (mo.wrapRelayer ?? ((r) => r))(httpRelayer('https://styx.test', fetchFn)), prover: createProverClient(inlineBackend(w)), chain,
      pool: { config: sim.config, deployment: sim.deployment }, now: () => clock, ...(mo.rng ? { rng: mo.rng } : {}), ...(mo.v1Notes ? { v1Notes: mo.v1Notes } : {}), ...(mo.v1Prover ? { v1Prover: mo.v1Prover } : {}),
    });
    wal.on((e) => events.push(e));
    return { wal, events, storage };
  };
  return { sim, relayer, requests, mk, setClock: (t: number) => { clock = t; }, clock: () => clock };
}

/** n distinct foreign depositors of `door` each (they mature once the following epochs close). */
export function crowd(sim: SimPool, n = 25, door = 500_000_000n) {
  for (let i = 0; i < n; i++) sim.deposit(randomBytes(platformCsprng, 32), door, randomBytes(platformCsprng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b)));
}

/** WP10f: `n` withdrawals by other users to fresh wallets (the exit-crowd rule waits for them after a received payment) */
export function exitCrowd(sim: SimPool, n = 41, vOut = 30_000_000n) {
  for (let i = 0; i < n; i++) sim.otherExit(randomBytes(platformCsprng, 32), vOut, () => randomBytes(platformCsprng, 32));
}

export function fresh(): PublicKey {
  return new PublicKey(randomBytes(platformCsprng, 32));
}
