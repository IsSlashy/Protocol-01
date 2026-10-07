/**
 * Test tooling (not product code). WP10f item 5: helpers of the live test crowd (scripts/bench/wp10f/crowd-live.mts). Devnet only. Key files are read
 * by path and never printed; the RPC key stays in the environment; link texts stay in the run directory.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { readPoolAccounts } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { pdas, vpDeposit, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { bytesToFelts } from '../../../packages/pool-core/src/felt.ts';
import { httpMirror, httpRelayer, type FetchLike } from '../../../packages/pool-core/src/transport/http.ts';
import { powFetch } from '../../../packages/pool-core/src/transport/pow.ts';
import { solvePow } from '../../../packages/pool-core/src/pow.ts';
import { createStyxWallet } from '../../../packages/pool-core/src/wallet.ts';
import { createProverClient, inlineBackend } from '../../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import type { BackupMedium, KeyValueStore } from '../../../packages/pool-core/src/vault.ts';

export const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v);

export class FileStore implements KeyValueStore {
  m = new Map<string, Uint8Array>();
  constructor(readonly path: string) {
    if (existsSync(path)) for (const [k, v] of Object.entries(JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>)) this.m.set(k, Buffer.from(v, 'base64'));
  }
  private flush() { const o: Record<string, string> = {}; for (const [k, v] of this.m) o[k] = Buffer.from(v).toString('base64'); writeFileSync(this.path, JSON.stringify(o)); }
  async get(k: string) { return this.m.get(k); }
  async put(k: string, v: Uint8Array) { this.m.set(k, v.slice()); this.flush(); }
  async delete(k: string) { this.m.delete(k); this.flush(); }
  async keys() { return [...this.m.keys()]; }
}
class FileMedium implements BackupMedium {
  readonly kind = 'local' as const;
  constructor(readonly id: string, readonly path: string) {}
  async write(b: Uint8Array) { writeFileSync(this.path, Buffer.from(b)); }
  async read() { return existsSync(this.path) ? new Uint8Array(readFileSync(this.path)) : null; }
}

/** the worker over HTTP with PoW; completed mirror windows (immutable) cached on disk, shared by every wallet */
export function transport(base: string, cacheDir: string): FetchLike {
  mkdirSync(cacheDir, { recursive: true });
  const raw: FetchLike = async (url, init) => {
    const isWindow = (!init?.method || init.method === 'GET') && url.includes('/api/v2/mirror') && /[?&]epoch=/.test(url);
    const f = join(cacheDir, createHash('sha256').update(url).digest('hex').slice(0, 32) + '.bin');
    if (isWindow && existsSync(f)) { const b = readFileSync(f); return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), json: async () => JSON.parse(b.toString('utf8')) }; }
    const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers, signal: AbortSignal.timeout(600_000) });
    const ab = await r.arrayBuffer();
    if (isWindow && r.ok) writeFileSync(f, Buffer.from(ab));
    return { ok: r.ok, status: r.status, arrayBuffer: async () => ab, json: async () => JSON.parse(Buffer.from(ab).toString('utf8')) };
  };
  return powFetch(raw, async (ch, body) => solvePow(ch, body).header);
}

const w = loadV2WasmInline();
export type Wal = Awaited<ReturnType<typeof openWallet>>;
export async function openWallet(name: string, dir: string, conn: Connection, f: FetchLike, base: string) {
  const wal = createStyxWallet({
    w, storage: new FileStore(join(dir, `${name}.store.json`)), media: [new FileMedium(name, join(dir, `${name}.backup.bin`))],
    mirror: httpMirror(base, f), relayer: httpRelayer(base, f),
    prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(conn, 0n), pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
  });
  if (existsSync(join(dir, `${name}.backup.bin`))) await wal.unlock(); else await wal.create();
  return wal;
}

/** a deposit signer for `k`: one vp_deposit transaction, confirmed */
export function depositSigner(conn: Connection, k: Keypair, onSig: (sig: string) => void) {
  return {
    address: k.publicKey.toBase58(),
    async sendDeposit(d: bigint, x: Uint8Array) {
      const pa = await readPoolAccounts(conn, 0n);
      const tx = new Transaction().add(...vpDeposit(k.publicKey, pa, d, bytesToFelts(x)));
      const life = await conn.getLatestBlockhash('confirmed');
      tx.recentBlockhash = life.blockhash; tx.feePayer = k.publicKey; tx.sign(k);
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
      const res = await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
      if (res.value.err) throw new Error(`deposit failed ${sig}: ${JSON.stringify(res.value.err)}`);
      onSig(sig);
      return sig;
    },
  };
}

/** the vp_vjs transaction that published nf1 (hex), with its shape */
export async function findVjs(conn: Connection, nf1: string) {
  for (let i = 0; i < 30; i++) {
    const list = await conn.getSignaturesForAddress(pdas.acc(0n), { limit: 40 }, 'confirmed');
    for (const it of list) {
      const t = await conn.getTransaction(it.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      const ev = (t?.meta?.logMessages ?? []).filter((l) => l.startsWith('Program data: ')).map((l) => Buffer.from(l.slice(14).split(' ')[0], 'base64'));
      if (!ev.some((e) => e.subarray(0, 7).toString() === 'P1V2VJS' && e.subarray(11, 43).toString('hex') === nf1)) continue;
      return { sig: it.signature, slot: t!.slot, blockTime: t!.blockTime, cu: t!.meta!.computeUnitsConsumed ?? null, fee: t!.meta!.fee, version: t!.version };
    }
    await new Promise((res) => setTimeout(res, 4000));
  }
  return null;
}

/** an append-only journal: done(key) survives a restart */
export class Journal {
  done = new Map<string, Record<string, unknown>>();
  constructor(readonly path: string) {
    if (existsSync(path)) for (const l of readFileSync(path, 'utf8').split('\n')) if (l.trim()) { const j = JSON.parse(l); this.done.set(j.key, j); }
  }
  has(key: string) { return this.done.has(key); }
  get(key: string) { return this.done.get(key); }
  put(key: string, rec: Record<string, unknown>) { const j = { key, at: new Date().toISOString(), ...rec }; this.done.set(key, j); appendFileSync(this.path, JSON.stringify(j, big) + '\n'); }
}

export function saveKey(path: string, k: Keypair) { writeFileSync(path, JSON.stringify(Array.from(k.secretKey))); }
export function loadKeyFile(path: string) { return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8')) as number[])); }
export const pub = (k: Keypair) => k.publicKey.toBase58();
export const ascii = (s: string) => new PublicKey(s);
