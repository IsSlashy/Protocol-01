/**
 * perf-2026-10-10 (lane SPEED): click-to-landing latency of request payments through a relayer worker over HTTP, one at
 * a time, the product path of WP10c run l51/l53 (scripts/bench/wp10/wp10c-live.mts 'pay'): each sender wallet syncs,
 * plans a payment to a fresh receiver's request, proves BEFORE the click (reading (b) of D-V19), then sends through the
 * worker (proof of work solved here) and follows its job until the landing it sees on the pool program's logs.
 * Devnet only; key files never printed; the RPC key never printed.
 *
 *   latency.mts --base <worker> --mirror-base <mirror> --vault-dir <dir> --win-cache <dir> --ids S1,S2,... --pay L [--exit 1]
 *               --out <json> [--poll-ms 2000] [--tag before-0.25]
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Connection, Keypair } from '@solana/web3.js';
import { args, rpcUrl, DEVNET_GENESIS } from '../wp10/common.mts';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { pdas, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { httpMirror, httpRelayer, type FetchLike } from '../../../packages/pool-core/src/transport/http.ts';
import { powFetch } from '../../../packages/pool-core/src/transport/pow.ts';
import { solvePow } from '../../../packages/pool-core/src/pow.ts';
import { createStyxWallet } from '../../../packages/pool-core/src/wallet.ts';
import { createProverClient, inlineBackend } from '../../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import { MemoryMedium, MemoryStore, type BackupMedium, type KeyValueStore } from '../../../packages/pool-core/src/vault.ts';

const a = args();
// every HTTP 429 the wallet's own RPC connection meets (web3.js retries them and says so on stderr)
let client429 = 0;
const origErr = console.error;
console.error = (...x: unknown[]) => { if (String(x[0] ?? '').includes('429')) client429++; origErr(...x); };
const conn = new Connection(rpcUrl(a['rpc-env']), { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let powMs = 0;
const raw: FetchLike = async (url, init) => {
  const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers, signal: AbortSignal.timeout(600_000) });
  return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() };
};
const pfetch = powFetch(raw, async (ch, body) => { const t = performance.now(); const h = solvePow(ch, body).header; powMs += performance.now() - t; return h; });

class FileStore implements KeyValueStore {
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

const w = loadV2WasmInline();
const windows = new Map<string, Promise<ArrayBuffer | null>>();
const mirrorFetch: FetchLike = async (url, init) => {
  const u = new URL(url);
  if (u.searchParams.get('epoch') === null) return pfetch(url, init);
  let p = windows.get(u.search);
  if (!p) {
    const file = join(a['win-cache'], `${u.searchParams.get('epoch')}.bin`);
    p = existsSync(file)
      ? Promise.resolve(new Uint8Array(readFileSync(file)).buffer as ArrayBuffer)
      : pfetch(url, init).then(async (r0) => {
        if (!r0.ok) return null;
        const ab = await r0.arrayBuffer();
        mkdirSync(a['win-cache'], { recursive: true }); writeFileSync(`${file}.${process.pid}`, new Uint8Array(ab)); try { renameSync(`${file}.${process.pid}`, file); } catch { /* written meanwhile */ }
        return ab;
      }, () => null);
    windows.set(u.search, p);
  }
  const b = await p;
  if (!b) { windows.delete(u.search); return pfetch(url, init); }
  return { ok: true, status: 200, arrayBuffer: async () => b.slice(0), json: async () => ({}) };
};
const chain = connectionPoolChain(conn, 0n);
async function wallet(name: string | null) {
  const dir = a['vault-dir'];
  const wal = createStyxWallet({
    w, storage: name ? new FileStore(join(dir, `${name}.store.json`)) : new MemoryStore(),
    media: [name ? new FileMedium(name, join(dir, `${name}.backup.bin`)) : new MemoryMedium('m')],
    mirror: httpMirror(a['mirror-base'], mirrorFetch), relayer: httpRelayer(a.base, pfetch),
    prover: createProverClient(inlineBackend(w)), chain, pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
  });
  if (name && existsSync(join(dir, `${name}.store.json`))) await wal.unlock(); else await wal.create();
  return wal;
}

const pay = BigInt(a.pay ?? '1000000');
const ids = a.ids.split(',').filter(Boolean);
const out: Record<string, unknown>[] = [];
for (const id of ids) {
  const t0 = Date.now();
  powMs = 0;
  try {
    const S = await wallet(id); const R = await wallet(null);
    let p!: ReturnType<typeof S.planPayment>;
    for (let t = 0; ; t++) {
      await S.sync();
      // --exit: a payment to a fresh address (v_out > 0, V_exit 0.0016 SOL); else to a fresh receiver's request (V_min 0.00225)
      p = a.exit
        ? S.planPayment({ to: { kind: 'address', address: Keypair.generate().publicKey.toBase58() }, amountLamports: pay })
        : S.planPayment({ to: { kind: 'request', text: (await R.createRequest({ amountLamports: pay })).text }, amountLamports: pay });
      if (p.guard.verdict === 'send') break;
      if (t === 0 || t > 20) console.log(`${id}: guard ${JSON.stringify(p.guard, big).slice(0, 600)} route ${JSON.stringify(p.route, big).slice(0, 400)}`);
      if (t > 20 || a['no-guard-wait']) throw new Error(`guard ${p.guard.verdict}`);
      await sleep(15_000);
    }
    const positions: number[] = [];
    S.on((e) => { if (e.kind === 'queued') positions.push(e.position); });
    const tProve = Date.now();
    const pp = await S.prepare(p);
    const proveMs = Date.now() - tProve;
    const clickAt = new Date().toISOString();
    const tClick = Date.now();
    const r = await S.send(pp, { waitLandingMs: 120_000, statusPollMs: Number(a['poll-ms'] ?? 2_000) });
    out.push({ id, ok: true, attempts: r.attempts, slot: r.slot, ms: Date.now() - tClick, proveMs, powMs: Math.round(powMs), totalMs: Date.now() - t0, maxPosition: Math.max(0, ...positions), clickAt, landedSeenAt: new Date().toISOString() });
  } catch (e) {
    out.push({ id, ok: false, err: (e as Error).message.slice(0, 200), totalMs: Date.now() - t0, at: new Date().toISOString() });
  }
  console.log(JSON.stringify(out[out.length - 1], big));
  writeFileSync(a.out, JSON.stringify({ tag: a.tag ?? null, client429, results: out }, big, 1));
}
const okMs = out.filter((x) => x.ok).map((x) => x.ms as number).sort((x, y) => x - y);
const rank = (q: number) => okMs[Math.max(0, Math.ceil(q * okMs.length) - 1)];
const summary = { tag: a.tag ?? null, n: out.length, ok: okMs.length, median: okMs.length ? (okMs.length % 2 ? okMs[(okMs.length - 1) / 2] : Math.round((okMs[okMs.length / 2 - 1] + okMs[okMs.length / 2]) / 2)) : null, p90: okMs.length ? rank(0.9) : null, min: okMs[0], max: okMs[okMs.length - 1], client429, attempts: out.map((x) => x.attempts ?? 0).join('') };
writeFileSync(a.out, JSON.stringify({ tag: a.tag ?? null, summary, client429, results: out }, big, 1));
console.log(JSON.stringify(summary));
process.exit(0);
