/**
 * tor-2026-10-10: one live devnet payment from a Tor client through the relayer's DEPLOYED .onion, on the OHTTP path:
 * every relayer request is sealed to the worker's gateway key and posted to <onion>/api/v2/ohttp (the site relays the
 * sealed body to the worker), every chain read is sealed and posted to <onion>/api/v2/ohttp-read, the mirror is read
 * from the onion. The only network peer of this process is a local SOCKS bridge pinned to that onion (--bridge, e.g.
 * socat SOCKS4A to a Tor client): any URL outside the onion throws, so no request leaves this machine but through Tor.
 * Devnet only (sealed getGenesisHash); key files read by path, never printed; no RPC key used.
 *
 *   tsx scripts/bench/tor/pay-onion-ohttp.mts --onion <56>.onion --bridge http://127.0.0.1:18100 --vault-dir <dir>
 *       --win-cache <dir> --payer S56 --out <json> --net <jsonl> [--amount 1600000]
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Connection, Keypair } from '@solana/web3.js';
import { args, DEVNET_GENESIS } from '../wp10/common.mts';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { pdas, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { httpMirror, type FetchLike } from '../../../packages/pool-core/src/transport/http.ts';
import { ohttpRelayer } from '../../../packages/pool-core/src/transport/ohttp.ts';
import { ohttpReader } from '../../../packages/pool-core/src/transport/ohttpRead.ts';
import { keyConfigPin } from '../../../packages/pool-core/src/ohttp/index.ts';
import { powFetch } from '../../../packages/pool-core/src/transport/pow.ts';
import { solvePow } from '../../../packages/pool-core/src/pow.ts';
import { createStyxWallet } from '../../../packages/pool-core/src/wallet.ts';
import { createProverClient, inlineBackend } from '../../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import type { BackupMedium, KeyValueStore } from '../../../packages/pool-core/src/vault.ts';

const a = args();
if (!/^[a-z2-7]{56}\.onion$/.test(a.onion)) throw new Error('--onion <56 chars>.onion');
const ONION = `http://${a.onion}`;
const BRIDGE = a.bridge.replace(/\/$/, '');
const NET = a.net;
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v);
const out: Record<string, unknown> = { onion: a.onion, startedAt: new Date().toISOString() };
const save = () => writeFileSync(a.out, JSON.stringify(out, big, 1));

// every request (method, path, status, sizes, time), never a body; anything outside the onion is refused
const raw: FetchLike = async (url, init) => {
  const u = new URL(url);
  if (u.origin !== ONION) throw new Error(`refused, not the onion: ${u.origin}`);
  const t0 = Date.now();
  const r = await fetch(`${BRIDGE}${u.pathname}${u.search}`, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers, signal: AbortSignal.timeout(300_000) });
  const buf = await r.arrayBuffer();
  appendFileSync(NET, JSON.stringify({ t: t0, ms: Date.now() - t0, method: init?.method ?? 'GET', path: u.pathname, query: u.search, status: r.status, reqBytes: init?.body?.length ?? 0, resBytes: buf.byteLength }) + '\n');
  return { ok: r.ok, status: r.status, arrayBuffer: async () => buf, json: async () => JSON.parse(new TextDecoder().decode(buf)) };
};
const pfetch = powFetch(raw, async (ch, body) => solvePow(ch, body).header);

// the OHTTP route as the production build carries it: the worker's key config and its pin; the key the onion serves
// must be that same key
const oh = JSON.parse(readFileSync('D:/Protocol-01-HQ/keys/launch-ohttp-gateway-devnet-2026-10-07.public.json', 'utf8')) as { keyConfigHex: string; pin: string };
const keyConfig = Uint8Array.from(Buffer.from(oh.keyConfigHex, 'hex'));
const served = new Uint8Array(await (await raw(`${ONION}/api/v2/ohttp-keys`)).arrayBuffer());
out.keyConfigServedMatchesPin = keyConfigPin(served) === oh.pin.toLowerCase() || Buffer.from(served).includes(Buffer.from(keyConfig));
const route = (path: string) => ({ relayUrl: `${ONION}${path}`, keyConfig, pin: oh.pin, authority: 'styx.cash' });

// sealed chain reads: web3.js posts its JSON-RPC text, the reader seals it to the worker's key
const reader = ohttpReader(route('/api/v2/ohttp-read'), raw);
let reads = 0;
const conn = new Connection(`${ONION}/api/v2/read`, {
  commitment: 'confirmed', disableRetryOnRateLimit: true,
  fetch: (async (_u: unknown, init?: { body?: unknown }) => {
    reads++;
    const r = await reader(String(init?.body ?? ''));
    return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as never,
});
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');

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

// fixed windows are the same for every wallet: kept on disk once fetched (through the onion)
const mirrorFetch: FetchLike = async (url, init) => {
  const e = new URL(url).searchParams.get('epoch');
  if (e === null) return raw(url, init);
  const file = join(a['win-cache'], `${e}.bin`);
  if (existsSync(file)) { const b = new Uint8Array(readFileSync(file)); return { ok: true, status: 200, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) }; }
  const r = await raw(url, init);
  if (r.ok) { const b = new Uint8Array(await r.arrayBuffer()); mkdirSync(a['win-cache'], { recursive: true }); writeFileSync(`${file}.${process.pid}`, b); try { renameSync(`${file}.${process.pid}`, file); } catch { /* written meanwhile */ } return { ok: true, status: 200, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) }; }
  return r;
};

const w = loadV2WasmInline();
const relayer = ohttpRelayer(route('/api/v2/ohttp'), pfetch);
const dir = a['vault-dir'];
const name = a.payer;
const P = createStyxWallet({
  w, storage: new FileStore(join(dir, `${name}.store.json`)), media: [new FileMedium(name, join(dir, `${name}.backup.bin`))],
  mirror: httpMirror(ONION, mirrorFetch), relayer,
  prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(conn, 0n, { pollLogsMs: 2_000 }),
  pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
});
await P.unlock();
if (!P.route().oblivious) throw new Error('the route is not oblivious');
const tS = Date.now();
await P.sync();
out.sync = { ms: Date.now() - tS, readsSoFar: reads };
out.balanceBefore = P.balance();
const submitter = await relayer.submitter();
out.relayerKey = Buffer.from(submitter).toString('hex');
save();
const amount = BigInt(a.amount ?? '1600000');
const plan = P.planPayment({ to: { kind: 'address', address: Keypair.generate().publicKey.toBase58() }, amountLamports: amount });
out.guard = { verdict: plan.guard.verdict, reasons: plan.guard.reasons.map((r) => `${r.code}${r.blocking ? '!' : ''}`), route: plan.route.route };
save();
console.log(JSON.stringify({ sync: out.sync, guard: out.guard }, big));
if (plan.guard.verdict !== 'send') process.exit(3);
const tProve = Date.now();
const prepared = await P.prepare(plan);
const proveMs = Date.now() - tProve;
const clickAt = new Date().toISOString();
const t0 = Date.now();
const r = await P.send(prepared, { waitLandingMs: 240_000 });
const ms = Date.now() - t0;
// the vp_vjs transaction that published nf1, read through the sealed path; its fee payer is the relayer's key
const nf1 = Buffer.from(r.nf1).toString('hex');
let tx: Record<string, unknown> | null = null;
for (let i = 0; i < 20 && !tx; i++) {
  for (const it of await conn.getSignaturesForAddress(pdas.acc(0n), { limit: 25 }, 'confirmed')) {
    const t = await conn.getTransaction(it.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    const ev = (t?.meta?.logMessages ?? []).filter((l) => l.startsWith('Program data: ')).map((l) => Buffer.from(l.slice(14).split(' ')[0], 'base64'));
    if (!ev.some((e) => e.subarray(0, 7).toString() === 'P1V2VJS' && e.subarray(11, 43).toString('hex') === nf1)) continue;
    const feePayer = t!.transaction.message.staticAccountKeys[0];
    tx = { sig: it.signature, slot: t!.slot, feePayer: feePayer.toBase58(), feePayerIsRelayerKey: Buffer.from(feePayer.toBytes()).equals(Buffer.from(submitter)) };
    break;
  }
  if (!tx) await new Promise((res) => setTimeout(res, 3000));
}
const net = readFileSync(NET, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; path: string });
out.pay = { amount, ok: true, attempts: r.attempts, slot: r.slot, clickToLandingMs: ms, proveMs, clickAt, tx, sealedReads: reads,
  requests: net.reduce<Record<string, number>>((m, x) => { const k = `${x.method} ${x.path}`; m[k] = (m[k] ?? 0) + 1; return m; }, {}) };
save();
console.log(JSON.stringify(out.pay, big));
process.exit(0);
