/**
 * WP10c (founder point 45, item 7) live on devnet against the durable relayer worker over HTTP (packages/pool-core
 * src/server/main.ts, started apart), with the anonymous proof of work on every POST. Devnet only; key files read by
 * path, never printed; the RPC key never printed.
 *
 *   prep    --n N --door D --funder <keypair> --vault-dir <dir> --keys-out <file> --log <jsonl>
 *           N sender wallets, each with one door deposit from a one-time address funded by --funder
 *   prove   --from i --to j --base <worker> --vault-dir <dir> --bodies <dir> --pay P
 *           each sender proves one payment to a fresh receiver's request; the padded body is HELD (written to
 *           <bodies>/<i>.bin with its statement in <i>.json), nothing reaches the worker
 *   submit  --base <worker> --bodies <dir> --ids i,j,... [--flip 1] --out <json>
 *           POSTs the held bodies back to back (proof of work solved here), then polls each job's status to its end
 *   reserve --funder <keypair> --bodies <dir> --id i [--prev <pubkey>] --log <jsonl> --out <json>
 *           a rival or a third party sends vp_reserve for the held body's nullifiers itself (its own first transaction)
 *   status  --base <worker> --bodies <dir> --ids ...       one status read per job
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { args, loadKey, rpcUrl, send, DEVNET_GENESIS } from './common.mts';
import { readPoolAccounts } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { pdas, vpDeposit, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { reservationPda, vpReserve } from '../../../packages/pool-core/src/chain/operator.ts';
import { bytesToFelts } from '../../../packages/pool-core/src/felt.ts';
import { httpMirror, httpRelayer, type FetchLike } from '../../../packages/pool-core/src/transport/http.ts';
import { powFetch } from '../../../packages/pool-core/src/transport/pow.ts';
import { solvePow } from '../../../packages/pool-core/src/pow.ts';
import { createStyxWallet } from '../../../packages/pool-core/src/wallet.ts';
import { createProverClient, inlineBackend } from '../../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import { MemoryMedium, MemoryStore, type BackupMedium, type KeyValueStore } from '../../../packages/pool-core/src/vault.ts';
import { decodeSubmission } from '../../../packages/pool-core/src/relayer/submission.ts';
import { decodeStatement } from '../../../packages/pool-core/src/vjs.ts';
import { jobIdOf } from '../../../packages/pool-core/src/relayer/index.ts';

const a = args();
const phase = process.argv[2];
const conn = new Connection(rpcUrl(a['rpc-env']), { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

const raw: FetchLike = async (url, init) => {
  const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers, signal: AbortSignal.timeout(600_000) });
  return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() };
};
let solves = 0; let solveMs = 0;
const pfetch = powFetch(raw, async (ch, body) => { const t = performance.now(); const h = solvePow(ch, body).header; solves++; solveMs += performance.now() - t; return h; });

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
// the windows of completed epochs never change: the wallets of this process share one copy (test harness only)
const windows = new Map<string, Promise<ArrayBuffer | null>>();
async function wallet(name: string | null, base: string, hold?: (b: Uint8Array) => void) {
  const f: FetchLike = async (url, init) => {
    if (hold && init?.method === 'POST' && new URL(url).pathname === '/api/v2/relay' && init.body) {
      hold(init.body);
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(64).buffer, json: async () => ({}) };
    }
    const t = Date.now();
    const u = new URL(url);
    if (u.pathname === '/api/v2/mirror' && u.searchParams.get('epoch') !== null) {
      // one fetch per window for every wallet of this process, in flight included (fifty concurrent wallets each
      // fetching every window exhausted the local ports)
      let p = windows.get(u.search);
      if (!p) {
        // and the processes of one run share them on disk (--win-cache): a completed window never changes
        const file = a['win-cache'] ? join(a['win-cache'], `${u.searchParams.get('epoch')}.bin`) : null;
        p = file && existsSync(file)
          ? Promise.resolve(new Uint8Array(readFileSync(file)).buffer as ArrayBuffer)
          : pfetch(url, init).then(async (r0) => {
            if (!r0.ok) return null;
            const ab = await r0.arrayBuffer();
            if (file) { mkdirSync(a['win-cache'], { recursive: true }); writeFileSync(`${file}.${process.pid}`, new Uint8Array(ab)); try { renameSync(`${file}.${process.pid}`, file); } catch { /* another process wrote it */ } }
            return ab;
          }, () => null);
        windows.set(u.search, p);
      }
      const b = await p;
      if (!b) { windows.delete(u.search); return pfetch(url, init); }
      return { ok: true, status: 200, arrayBuffer: async () => b.slice(0), json: async () => ({}) };
    }
    const r = await pfetch(url, init);
    if (a.debug) console.log(`[fetch] ${init?.method ?? 'GET'} ${new URL(url).pathname}${new URL(url).search} ${r.status} ${Date.now() - t} ms`);
    return r;
  };
  const dir = a['vault-dir'];
  const wal = createStyxWallet({
    w, storage: name ? new FileStore(join(dir, `${name}.store.json`)) : new MemoryStore(),
    media: [name ? new FileMedium(name, join(dir, `${name}.backup.bin`)) : new MemoryMedium('m')],
    mirror: httpMirror(a['mirror-base'] ?? base, f), relayer: httpRelayer(base, f),
    prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(conn, 0n), pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
  });
  if (name && existsSync(join(dir, `${name}.store.json`))) await wal.unlock(); else await wal.create();
  return wal;
}

const bodyOf = (i: number) => new Uint8Array(readFileSync(join(a.bodies, `${i}.bin`)));
const metaOf = (i: number) => JSON.parse(readFileSync(join(a.bodies, `${i}.json`), 'utf8')) as { id: string; nf1: string; nf2: string; tLo: string; tHi: string };

if (phase === 'prep') {
  mkdirSync(a['vault-dir'], { recursive: true });
  const funder = loadKey(a.funder);
  const door = BigInt(a.door ?? '10000000');
  for (let i = Number(a.from ?? 0); i < Number(a.n); i++) {
    if (existsSync(join(a['vault-dir'], `S${i}.store.json`))) continue;
    const k = Keypair.generate();
    appendFileSync(a['keys-out'], JSON.stringify(Array.from(k.secretKey)) + '\n');
    await send(conn, [SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: k.publicKey, lamports: Number(door) + 2_000_000 })], [funder], `S${i} one-time fund`, a.log);
    const wal = await wallet(`S${i}`, a.base ?? 'https://unused.invalid');
    await wal.deposit(door, {
      address: k.publicKey.toBase58(),
      async sendDeposit(d: bigint, x: Uint8Array) {
        const pa = await readPoolAccounts(conn, 0n);
        return (await send(conn, vpDeposit(k.publicKey, pa, d, bytesToFelts(x)), [k], `S${i} deposit ${d}`, a.log)).sig;
      },
    });
    await wal.vault().restoreTest();
    console.log(`S${i} deposited`);
  }
  process.exit(0);
}

if (phase === 'sync') {
  for (let i = Number(a.from); i <= Number(a.to); i++) {
    const t = Date.now();
    for (let k = 0; ; k++) {
      try {
        const S = await wallet(`S${i}`, a.base);
        await S.sync();
        break;
      } catch (e) {
        if (k >= 6) throw e;
        console.log(`S${i}: sync error (${(e as Error).message.slice(0, 80)}), retry in 30 s`);
        await sleep(30_000);
      }
    }
    console.log(`S${i}: synced in ${Date.now() - t} ms`);
  }
  process.exit(0);
}

if (phase === 'balance') {
  for (let i = Number(a.from); i <= Number(a.to); i++) {
    const S = await wallet(`S${i}`, a.base);
    await S.sync();
    const notes = S.vault().all().filter((e) => e.type === 'note').map((e) => ({ status: e.status, spent: e.data.spent, value: e.data.value ?? e.data.lamports }));
    console.log(`S${i}`, JSON.stringify(S.balance(), big), JSON.stringify(notes).slice(0, 300));
  }
  process.exit(0);
}

if (phase === 'prove') {
  mkdirSync(a.bodies, { recursive: true });
  const pay = BigInt(a.pay ?? '3000000');
  for (let i = Number(a.from); i <= Number(a.to); i++) {
    if (existsSync(join(a.bodies, `${i}.bin`))) continue;
    let held: Uint8Array | null = null;
    const S = await wallet(`S${i}`, a.base, (b) => { held ??= b; });
    const R = await wallet(null, a.base);
    for (let t = 0; ; t++) {
      await S.sync();
      const req = await R.createRequest({ amountLamports: pay });
      const p = S.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: pay });
      if (p.guard.verdict !== 'send') { if (t > 40) throw new Error(`S${i}: guard ${p.guard.verdict}`); console.log(`S${i}: guard ${p.guard.verdict}, waiting`); await sleep(15_000); continue; }
      const t0 = performance.now();
      const pp = await S.prepare(p);
      void S.send(pp, { waitLandingMs: 86_400_000 }).catch(() => {});
      while (!held) await sleep(20);
      const st = decodeStatement(decodeSubmission(held).statement);
      writeFileSync(join(a.bodies, `${i}.bin`), held);
      writeFileSync(join(a.bodies, `${i}.json`), JSON.stringify({ id: jobIdOf(decodeSubmission(held).statement), nf1: hex(st.nf1), nf2: hex(st.nf2), tLo: st.tLo, tHi: st.tHi, proveMs: Math.round(performance.now() - t0), at: new Date().toISOString() }, big));
      console.log(`S${i}: held, t_lo ${st.tLo} t_hi ${st.tHi}, ${Math.round(performance.now() - t0)} ms`);
      break;
    }
  }
  process.exit(0);
}

if (phase === 'pay') {
  // the product path: each sender's wallet pays through the worker and follows its job (status), re-proving by itself
  const pay = BigInt(a.pay ?? '3000000');
  const ids: number[] = []; for (let i = Number(a.from); i <= Number(a.to); i++) ids.push(i);
  const out: unknown[] = [];
  const each = async (i: number) => {
    const t0 = Date.now();
    try {
      const S = await wallet(`S${i}`, a.base); const R = await wallet(null, a.base);
      let p!: ReturnType<typeof S.planPayment>;
      for (let t = 0; ; t++) {
        await S.sync();
        const req = await R.createRequest({ amountLamports: pay });
        p = S.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: pay });
        if (p.guard.verdict === 'send') break;
        if (!a['guard-wait'] || t > 40) throw new Error(`guard ${p.guard.verdict} ${JSON.stringify(p.guard, big).slice(0, 400)}`);
        await sleep(15_000);
      }
      const positions: number[] = [];
      S.on((e) => { if (e.kind === 'queued') positions.push(e.position); });
      const tProve = Date.now();
      const pp = await S.prepare(p);
      const proveMs = Date.now() - tProve;
      // reading (b) of D-V19: proving may start before the click once the payment is fully specified
      if (a['review-ms']) await sleep(Number(a['review-ms']));
      const tClick = Date.now();
      const r = await S.send(pp, { waitLandingMs: 120_000, statusPollMs: Number(a['poll-ms'] ?? 2_000) });
      out.push({ i, ok: true, attempts: r.attempts, slot: r.slot, ms: Date.now() - tClick, proveMs, totalMs: Date.now() - t0, maxPosition: Math.max(0, ...positions), at: new Date().toISOString() });
    } catch (e) { out.push({ i, ok: false, err: (e as Error).message.slice(0, 200), at: ((e as Error).stack ?? '').split(String.fromCharCode(10)).slice(1, 6).map((l) => l.trim()).join(' | ').slice(0, 600), cause: String((e as { cause?: unknown }).cause ?? '').slice(0, 200), totalMs: Date.now() - t0 }); }
    writeFileSync(a.out, JSON.stringify(out, big, 1));
  };
  const stagger = Number(a['stagger-ms'] ?? 0);
  if (a.seq) { for (const i of ids) await each(i); } else await Promise.all(ids.map((i, k) => sleep(k * stagger).then(() => each(i))));
  console.log(JSON.stringify({ ok: out.filter((x) => (x as { ok: boolean }).ok).length, of: ids.length, attempts: out.map((x) => (x as { attempts?: number }).attempts ?? 0) }));
  process.exit(0);
}

async function statusOf(id: string): Promise<{ state: string; reason?: string; position?: number }> {
  const r = await raw(`${a.base}/api/v2/status?id=${id}`);
  return (await r.json()) as { state: string };
}

if (phase === 'submit') {
  const ids = a.ids.split(',').map(Number);
  const out: Record<string, unknown> = { at: new Date().toISOString(), slot0: await conn.getSlot('confirmed'), posts: [] as unknown[] };
  const t0 = Date.now();
  for (const i of ids) {
    const body = bodyOf(i);
    if (a.flip) body[2_000] ^= 1;
    const r = await pfetch(`${a.base}/api/v2/relay`, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream' } });
    (out.posts as unknown[]).push({ i, http: r.status, ms: Date.now() - t0 });
  }
  out.powSolves = solves; out.powMsTotal = Math.round(solveMs);
  out.postedMs = Date.now() - t0;
  const meta = new Map(ids.map((i) => [i, metaOf(i)]));
  const done = new Map<number, { state: string; reason?: string; atMs: number }>();
  const positions: Record<number, number> = {};
  while (done.size < ids.length && Date.now() - t0 < Number(a['max-ms'] ?? 1_800_000)) {
    for (const i of ids) {
      if (done.has(i)) continue;
      const s = await statusOf(meta.get(i)!.id).catch(() => ({ state: 'unknown' }));
      if (s.state === 'queued' && s.position !== undefined) positions[i] = Math.max(positions[i] ?? 0, s.position);
      if (['landed', 'refused', 'failed'].includes(s.state)) done.set(i, { state: s.state, reason: s.reason, atMs: Date.now() - t0 });
    }
    await sleep(1_000);
  }
  out.results = ids.map((i) => ({ i, ...(done.get(i) ?? { state: 'pending' }), maxQueuePosition: positions[i] }));
  const landed = ids.filter((i) => done.get(i)?.state === 'landed');
  out.landed = landed.length; out.order = [...landed].sort((x, y) => done.get(x)!.atMs - done.get(y)!.atMs);
  out.inOrder = JSON.stringify(out.order) === JSON.stringify(landed);
  out.slot1 = await conn.getSlot('confirmed');
  if (a.out) writeFileSync(a.out, JSON.stringify(out, big, 1));
  console.log(JSON.stringify({ landed: out.landed, of: ids.length, inOrder: out.inOrder, postedMs: out.postedMs, powSolves: solves, results: (out.results as { state: string }[]).reduce((m: Record<string, number>, r) => { m[r.state] = (m[r.state] ?? 0) + 1; return m; }, {}) }));
  process.exit(0);
}

if (phase === 'reserve') {
  const k = loadKey(a.funder);
  const m = metaOf(Number(a.id));
  const who = Keypair.generate();
  appendFileSync(a['keys-out'], JSON.stringify(Array.from(who.secretKey)) + '\n');
  await send(conn, [SystemProgram.transfer({ fromPubkey: k.publicKey, toPubkey: who.publicKey, lamports: 10_000_000 })], [k], `reserver fund`, a.log);
  if (a['wait-reservation']) {
    const t = Date.now();
    while (!(await conn.getAccountInfo(reservationPda(0n, Buffer.from(m.nf1, 'hex')), 'processed'))) { if (Date.now() - t > 300_000) throw new Error('no reservation seen'); await sleep(150); }
    console.log(`reservation seen after ${Date.now() - t} ms`);
  }
  const b0 = await conn.getBalance(who.publicKey, 'confirmed');
  const prev = a.prev ? new PublicKey(a.prev) : undefined;
  const r = await send(conn, [vpReserve(who.publicKey, 0n, Buffer.from(m.nf1, 'hex'), Buffer.from(m.nf2, 'hex'), [prev, prev])], [who], `vp_reserve by ${a.role ?? 'rival'}`, a.log).then((x) => ({ ok: true, sig: x.sig, cu: x.cu }), (e: Error) => ({ ok: false, err: e.message.split('\n').slice(0, 4).join(' | ') }));
  const b1 = await conn.getBalance(who.publicKey, 'confirmed');
  const res = await conn.getAccountInfo(reservationPda(0n, Buffer.from(m.nf1, 'hex')), 'confirmed');
  const out = { role: a.role ?? 'rival', who: who.publicKey.toBase58(), ...r, cost: b0 - b1, reservation1: res ? { lamports: res.lamports } : null, at: new Date().toISOString() };
  if (a.out) writeFileSync(a.out, JSON.stringify(out, big, 1));
  console.log(JSON.stringify(out));
  process.exit(0);
}

if (phase === 'status') {
  for (const i of a.ids.split(',').map(Number)) console.log(i, JSON.stringify(await statusOf(metaOf(i).id)));
  process.exit(0);
}
throw new Error(`unknown phase ${phase}`);
