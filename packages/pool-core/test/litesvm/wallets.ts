/** WP10c litesvm helpers: a wallet wired to a relayer service of the world (switchable: a restarted worker). */
import { Keypair } from '@solana/web3.js';
import { createStyxWallet } from '../../src/wallet.js';
import { createProverClient, inlineBackend } from '../../src/prover/client.js';
import { handleMirror, handleRelay, handleStatus } from '../../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../../src/vault.js';
import { pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import type { Service } from '../../src/relayer/service.js';
import type { PoolChain } from '../../src/wallet/types.js';
import { w } from '../fixture.js';
import { ERA, type World } from './world.js';
import { createPowGate, POW_HEADER, POW_PATH, solvePow } from '../../src/pow.js';
import { powFetch } from '../../src/transport/pow.js';

/** WP10c (point 47b): every relayer POST of these wallets passes the proof of work (12 bits keeps the suite fast) */
export const testPow = createPowGate({ secret: new Uint8Array(32).fill(0x5a), baseBits: 12 });
export const powStats = { solved: 0, refused: 0 };

export interface Hooks {
  /** the service the next request reaches (default W.svc) */
  svc?: () => Service;
  /** sees every relay POST body before it is delivered; return false to hold it (not delivered) */
  onRelay?: (body: Uint8Array) => boolean | Promise<boolean>;
  /** the service whose mirror the wallet reads (default W.svc) */
  mirrorSvc?: () => Service;
  /** the wallet's chain (default W.chain(): the WebSocket feed) */
  chain?: () => PoolChain;
}

export function makeWallet(W: World, h: Hooks = {}) {
  const svc = () => (h.svc ? h.svc() : W.svc);
  const raw: FetchLike = async (url, init) => {
    const u = new URL(url);
    let r;
    if (u.pathname === POW_PATH) r = { status: 200, body: JSON.stringify(testPow.challenge()), contentType: 'application/json' };
    else if (init?.method === 'POST' && ['/api/v2/relay', '/api/v2/migrate', '/api/v2/sweep'].includes(u.pathname)
      && testPow.check(init.headers?.[POW_HEADER], init.body ?? new Uint8Array()) !== null) {
      powStats.refused++;
      r = { status: 428, body: JSON.stringify({ error: 'pow', ...testPow.challenge() }), contentType: 'application/json' };
    } else if (u.pathname === '/api/v2/relay') {
      const body = init?.body as Uint8Array | undefined;
      if (init?.method === 'POST' && body && h.onRelay && !(await h.onRelay(body))) r = { status: 200, body: new Uint8Array(64), contentType: 'application/octet-stream' };
      else r = await handleRelay(svc().relayer, svc().submitter, { method: init?.method ?? 'GET', ip: '203.0.113.9', body });
    } else if (u.pathname === '/api/v2/status') r = handleStatus(svc().relayer, u.searchParams);
    // the mirror of the first relayer process (it holds every record it landed); a restarted worker's own mirror
    // serves the records it persisted (FileStore) and those it reads back from the chunk data
    else r = await handleMirror((h.mirrorSvc ? h.mirrorSvc() : W.svc).mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  const fetchFn = powFetch(raw, async (ch, body) => { powStats.solved++; return solvePow(ch, body).header; });
  return createStyxWallet({
    w, storage: new MemoryStore(), media: [new MemoryMedium('usb')], mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: h.chain ? h.chain() : W.chain(), pool: { config: pdas.config(ERA).toBytes(), deployment: ZK_SHIELDED.toBytes() }, now: () => W.unix,
  });
}

export async function fund(W: World, lamports: number): Promise<Keypair> {
  const k = Keypair.generate();
  await W.bridge.call('airdrop', { to: k.publicKey.toBase58(), lamports });
  return k;
}

/** a wallet with one door deposit of `lamports`, deposited from a one-time funded address */
export async function walletWithNote(W: World, lamports: bigint, h: Hooks = {}) {
  const wal = makeWallet(W, h);
  await wal.create();
  const oneTime = await fund(W, Number(lamports) + 1_000_000_000);
  await wal.deposit(lamports, { address: oneTime.publicKey.toBase58(), sendDeposit: (door, x, fee) => W.depositAs(oneTime, door, x, fee) });
  return wal;
}
