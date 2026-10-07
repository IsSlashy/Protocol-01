/**
 * Launch (founder 2026-10-07 point 74): one live devnet payment through the OHTTP path of a Vercel PREVIEW. The wallet
 * reads the mirror from the preview (Vercel, then the Railway worker's windows) and sends every relayer request sealed
 * to the worker's gateway key, posted to the preview's /api/v2/ohttp (the relay), with the proof of work. No request
 * goes to /api/v2/relay. Devnet only; key files read by path, never printed; the preview's protection bypass token is
 * sent to the preview only and never written.
 *
 *   npx tsx scripts/bench/launch/pay-ohttp.mts --vault-dir <dir> --payer P --base <preview> --amount <lamports> --out <json> --net <jsonl>
 *   P (a wallet whose notes already cleared the guard) pays a fresh Styx wallet R by its static address.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Connection, PublicKey } from '@solana/web3.js';
import { args, rpcUrl, DEVNET_GENESIS } from '../wp10/common.mts';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { pdas, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { httpMirror, type FetchLike } from '../../../packages/pool-core/src/transport/http.ts';
import { ohttpRelayer } from '../../../packages/pool-core/src/transport/ohttp.ts';
import { powFetch } from '../../../packages/pool-core/src/transport/pow.ts';
import { solvePow } from '../../../packages/pool-core/src/pow.ts';
import { createStyxWallet } from '../../../packages/pool-core/src/wallet.ts';
import { createProverClient, inlineBackend } from '../../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import type { BackupMedium, KeyValueStore } from '../../../packages/pool-core/src/vault.ts';

const a = args();
const conn = new Connection(rpcUrl(a['rpc-env']), { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const base = a.base.replace(/\/$/, '');
const dir = a['vault-dir'];
const NET = a.net;
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v);
const out: Record<string, unknown> = existsSync(a.out) ? JSON.parse(readFileSync(a.out, 'utf8')) : {};
const save = () => writeFileSync(a.out, JSON.stringify(out, big, 1));

const prot = execFileSync(process.execPath, ['C:/Users/Slashy/AppData/Roaming/npm/node_modules/vercel/dist/vc.js', 'project', 'protection', 'protocol-01'], { cwd: 'D:/Protocol-01-v2', encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const pj = JSON.parse(prot.slice(prot.indexOf('{'))) as { protectionBypass?: Record<string, { scope: string }> };
const BYPASS = Object.entries(pj.protectionBypass ?? {}).find(([, v]) => v.scope === 'automation-bypass')?.[0] ?? '';

// every request of this wallet to the preview (method, path, status, sizes, time): never a body, never the token
const raw: FetchLike = async (url, init) => {
  const u = new URL(url);
  const headers: Record<string, string> = { ...(init?.headers ?? {}) };
  if (u.origin === new URL(base).origin && BYPASS) headers['x-vercel-protection-bypass'] = BYPASS;
  const t0 = Date.now();
  const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers, signal: AbortSignal.timeout(600_000) });
  const buf = await r.arrayBuffer();
  appendFileSync(NET, JSON.stringify({ t: t0, ms: Date.now() - t0, method: init?.method ?? 'GET', origin: u.origin, path: u.pathname, query: u.search, status: r.status, reqBytes: init?.body?.length ?? 0, resBytes: buf.byteLength, cache: r.headers.get('x-vercel-cache') ?? '', type: r.headers.get('content-type') ?? '' }) + '\n');
  return { ok: r.ok, status: r.status, arrayBuffer: async () => buf, json: async () => JSON.parse(new TextDecoder().decode(buf)) };
};
const pfetch = powFetch(raw, async (ch, body) => solvePow(ch, body).header);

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

// the OHTTP route exactly as the preview build has it (relay = the preview's own path, the worker's pinned key)
const oh = JSON.parse(readFileSync('D:/Protocol-01-HQ/keys/launch-ohttp-gateway-devnet-2026-10-07.public.json', 'utf8')) as { keyConfigHex: string; pin: string };
const route = { relayUrl: `${base}/api/v2/ohttp`, keyConfig: Uint8Array.from(Buffer.from(oh.keyConfigHex, 'hex')), pin: oh.pin, authority: new URL(base).host };

const w = loadV2WasmInline();
async function wallet(name: string) {
  const relayer = ohttpRelayer(route, pfetch);
  const wal = createStyxWallet({
    w, storage: new FileStore(join(dir, `${name}.store.json`)), media: [new FileMedium(name, join(dir, `${name}.backup.bin`))],
    mirror: httpMirror(base, pfetch), relayer,
    prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(conn, 0n), pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
  });
  if (existsSync(join(dir, `${name}.backup.bin`))) await wal.unlock(); else await wal.create();
  if (!wal.route().oblivious) throw new Error('the route is not oblivious');
  return wal;
}

/** the vp_vjs transaction that published nf1 (its P1V2VJS event) */
async function findVjs(nf1: string) {
  for (let i = 0; i < 20; i++) {
    const list = await conn.getSignaturesForAddress(pdas.acc(0n), { limit: 25 }, 'confirmed');
    for (const it of list) {
      const t = await conn.getTransaction(it.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      const ev = (t?.meta?.logMessages ?? []).filter((l) => l.startsWith('Program data: ')).map((l) => Buffer.from(l.slice(14).split(' ')[0], 'base64'));
      if (!ev.some((e) => e.subarray(0, 7).toString() === 'P1V2VJS' && e.subarray(11, 43).toString('hex') === nf1)) continue;
      const msg = t!.transaction.message;
      return { sig: it.signature, slot: t!.slot, blockTime: t!.blockTime, version: t!.version, fee: t!.meta!.fee, cu: t!.meta!.computeUnitsConsumed ?? null,
        feePayer: msg.staticAccountKeys[0].toBase58(), feePayerDelta: t!.meta!.postBalances[0] - t!.meta!.preBalances[0] };
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  return null;
}

const payer = a.payer ?? 'P';
const R = await wallet('R');
const tR = Date.now();
await R.sync();
out.syncR = { ms: Date.now() - tR };
const to = (await R.staticAddress()).text;
const P = await wallet(payer);
const tP = Date.now();
await P.sync();
out.syncPayer = { ms: Date.now() - tP };
const bal = P.balance();
out.balanceBefore = bal;
save();
console.log(JSON.stringify({ syncR: out.syncR, syncPayer: out.syncPayer, balance: bal }, big));
const amount = BigInt(a.amount ?? '2000000');
const plan = P.planPayment({ to: { kind: 'static', text: to }, amountLamports: amount });
const g = { verdict: plan.guard.verdict, crowd: plan.guard.crowd, waitSeconds: plan.guard.waitSeconds, reasons: plan.guard.reasons.map((r) => `${r.code}${r.blocking ? '!' : ''}:${r.crowd ?? ''}`), route: plan.route.route, at: new Date().toISOString() };
console.log(JSON.stringify({ guard: g, route: plan.route }, big));
out.guard = g;
out.plan = { route: plan.route };
save();
if (plan.guard.verdict !== 'send' || plan.route.route !== 'v2' || a['plan-only']) process.exit(3);
const t0 = Date.now();
const r = await P.send(await P.prepare(plan), { waitLandingMs: 240_000 });
const ms = Date.now() - t0;
const tx = await findVjs(Buffer.from(r.nf1).toString('hex'));
out.pay = { amount, ms, slot: r.slot, tx, relayerPathsUsed: [...new Set(readFileSync(NET, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.method === 'POST').map((x) => x.path))] };
save();
console.log(JSON.stringify(out.pay, big));
process.exit(0);
