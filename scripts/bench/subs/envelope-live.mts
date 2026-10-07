/**
 * v2 subscriptions, phase A (founder points 88 to 91): one live envelope proof on devnet with pool-core's envelope
 * builders through the wallet core (sendEnvelopeVjs), our relayer at --base (PoW on) and the deployed programs.
 *
 *   npx tsx scripts/bench/subs/envelope-live.mts --funder <bench keypair> --state <dir> [--base https://styx.cash]
 *       [--rpc https://api.devnet.solana.com] [--fund 70000000] [--door 50000000] [--price 5000000]
 *
 * Steps (resumable: each one done is kept in <dir>/state.json and skipped on a rerun):
 *   fund      the bench funds a fresh intermediate key (kept in <dir>, never printed), then a CSPRNG delay of 4 to 9 min
 *   deposit   the intermediate makes one door deposit into the subscriber S's private balance
 *   far       S creates envelope 1 (due in about 60 min) for the merchant M's collection owner
 *   near      S creates envelope 2 (due in about 20 min)
 *   early     M tries to draw envelope 2 before its due slot: refused by the builder (outside the relation)
 *   takeback  S takes envelope 1 back before its due slot (rb 0)
 *   draw      M draws envelope 2 from its due slot (rb 1) into its own note
 * Devnet only (genesis checked). No sweep back to the bench.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { readPoolAccounts } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { pdas, vpDeposit, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { bytesToFelts, fromHex, toHex } from '../../../packages/pool-core/src/felt.ts';
import { httpMirror, httpRelayer, type FetchLike } from '../../../packages/pool-core/src/transport/http.ts';
import { powFetch } from '../../../packages/pool-core/src/transport/pow.ts';
import { solvePow } from '../../../packages/pool-core/src/pow.ts';
import { createStyxWallet } from '../../../packages/pool-core/src/wallet.ts';
import { cachedMirror } from '../../../packages/pool-core/src/easy.ts';
import { createProverClient, inlineBackend } from '../../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import { NoteHashes } from '../../../packages/pool-core/src/hashes.ts';
import { freshNoteSecrets, type OwnNote } from '../../../packages/pool-core/src/notes.ts';
import { platformCsprng } from '../../../packages/pool-core/src/rng.ts';
import type { BackupMedium, KeyValueStore } from '../../../packages/pool-core/src/vault.ts';

const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const a: Record<string, string> = {};
for (let i = 2; i < process.argv.length; i += 2) a[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const dir = a.state;
mkdirSync(dir, { recursive: true });
const base = a.base ?? 'https://styx.cash';
const conn = new Connection(a.rpc ?? 'https://api.devnet.solana.com', { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');

const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? toHex(v) : v);
const statePath = join(dir, 'state.json');
const st: Record<string, any> = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
const save = () => writeFileSync(statePath, JSON.stringify(st, big, 1));
const log = (m: string, o: unknown = {}) => {
  const line = JSON.stringify({ at: new Date().toISOString(), m, ...(o as object) }, big);
  console.log(line);
  appendFileSync(join(dir, 'run.jsonl'), line + '\n');
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const raw: FetchLike = async (url, init) => {
  const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers, signal: AbortSignal.timeout(600_000) });
  return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() };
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
/** one file per key (the mirror windows are large) */
class DirStore implements KeyValueStore {
  constructor(readonly d: string) { mkdirSync(d, { recursive: true }); }
  private p(k: string) { return join(this.d, encodeURIComponent(k)); }
  async get(k: string) { return existsSync(this.p(k)) ? new Uint8Array(readFileSync(this.p(k))) : undefined; }
  async put(k: string, v: Uint8Array) { writeFileSync(this.p(k), v); }
  async delete(k: string) { if (existsSync(this.p(k))) unlinkSync(this.p(k)); }
  async keys() { return readdirSync(this.d).map(decodeURIComponent); }
}
class FileMedium implements BackupMedium {
  readonly kind = 'local' as const;
  constructor(readonly id: string, readonly path: string) {}
  async write(b: Uint8Array) { writeFileSync(this.path, Buffer.from(b)); }
  async read() { return existsSync(this.path) ? new Uint8Array(readFileSync(this.path)) : null; }
}

const w = loadV2WasmInline();
const h = new NoteHashes(w);
const chain = connectionPoolChain(conn, 0n);
const mirror = cachedMirror(httpMirror(base, pfetch), new DirStore(join(dir, 'windows')), { prefetch: 16 });
async function wallet(name: string) {
  const wal = createStyxWallet({
    w, storage: new FileStore(join(dir, `${name}.store.json`)), media: [new FileMedium(name, join(dir, `${name}.backup.bin`))],
    mirror, relayer: httpRelayer(base, pfetch), prover: createProverClient(inlineBackend(w)), chain,
    pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
  });
  if (existsSync(join(dir, `${name}.backup.bin`))) await wal.unlock(); else await wal.create();
  return wal;
}

/** the vp_vjs transaction that published nf1 (its P1V2VJS event) */
async function findVjs(nf1: string) {
  for (let i = 0; i < 40; i++) {
    const list = await conn.getSignaturesForAddress(pdas.acc(0n), { limit: 30 }, 'confirmed');
    for (const it of list) {
      const t = await conn.getTransaction(it.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      const ev = (t?.meta?.logMessages ?? []).filter((l) => l.startsWith('Program data: ')).map((l) => Buffer.from(l.slice(14).split(' ')[0], 'base64'));
      if (ev.some((e) => e.subarray(0, 7).toString() === 'P1V2VJS' && e.subarray(11, 43).toString('hex') === nf1)) {
        return { sig: it.signature, slot: t!.slot, blockTime: t!.blockTime, cu: t!.meta?.computeUnitsConsumed ?? null, err: t!.meta?.err ?? null };
      }
    }
    await sleep(5000);
  }
  return null;
}

const S = await wallet('S');
const M = await wallet('M');
const price = BigInt(a.price ?? '5000000');
const slotNow = async () => (await chain.clock()).slot;
async function syncBoth() { for (const x of [S, M]) { for (let k = 0; k < 3; k++) { try { await x.sync(); break; } catch (e) { log('sync retry', { e: String(e) }); await sleep(10_000); } } } }

// terms of the two envelopes: S's o_S and M's collection o_M, fresh per envelope
function terms(name: 'far' | 'near', tDue: bigint) {
  if (st[name]?.terms) return;
  const bS = freshNoteSecrets(platformCsprng).beta; const bM = freshNoteSecrets(platformCsprng).beta;
  const { psi, r } = freshNoteSecrets(platformCsprng);
  st[name] = { terms: { bS: toHex(bS), bM: toHex(bM), psi: toHex(psi), r: toHex(r), tDue: tDue.toString() } };
  save();
}
function envOf(name: 'far' | 'near', who: 'S' | 'M'): OwnNote {
  const t = st[name].terms; const wal = who === 'S' ? S : M;
  const oS = S.ownerDigest(0n, fromHex(t.bS)); const oM = M.ownerDigest(0n, fromHex(t.bM));
  const cm = fromHex(st[name].cm);
  const at = wal.landingOf(cm);
  if (!at) throw new Error(`${name}: not in the synced windows yet`);
  return { id: `env:${st[name].cm}`, v: price, a: 0n, kind: 0, okind: 2, d: 0n, beta: fromHex(who === 'S' ? t.bS : t.bM), rho: fromHex(st[name].nf1), psi: fromHex(t.psi), r: fromHex(t.r), s: fromHex(t.r), cm, idx: at.idx, g: BigInt(st[name].g), era: BigInt(st[name].era), state: 'ready', env: { oS, oM, tDue: BigInt(t.tDue) } };
}

if (!st.fund) {
  const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(a.funder, 'utf8')) as number[]));
  const k = Keypair.generate();
  writeFileSync(join(dir, 'intermediate.key.json'), JSON.stringify(Array.from(k.secretKey)));
  const lamports = Number(a.fund ?? '70000000');
  if (lamports > 300_000_000) throw new Error('over the 0.3 SOL budget');
  const life = await conn.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: funder.publicKey, recentBlockhash: life.blockhash }).add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: k.publicKey, lamports }));
  tx.sign(funder);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
  const delayS = randomInt(240, 541);
  st.fund = { sig, intermediate: k.publicKey.toBase58(), lamports, depositAfter: Date.now() + delayS * 1000, delayS };
  save(); log('fund', st.fund);
}

if (!st.deposit) {
  const wait = st.fund.depositAfter - Date.now();
  if (wait > 0) { log('delay before the deposit', { seconds: Math.round(wait / 1000) }); await sleep(wait); }
  const k = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(dir, 'intermediate.key.json'), 'utf8')) as number[]));
  const door = BigInt(a.door ?? '50000000');
  await S.deposit(door, {
    address: k.publicKey.toBase58(),
    async sendDeposit(d: bigint, x: Uint8Array) {
      const pa = await readPoolAccounts(conn, 0n);
      const life = await conn.getLatestBlockhash('confirmed');
      const tx = new Transaction({ feePayer: k.publicKey, recentBlockhash: life.blockhash }).add(...vpDeposit(k.publicKey, pa, d, bytesToFelts(x)));
      tx.sign(k);
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
      await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
      st.deposit = { sig, door: d.toString(), at: new Date().toISOString() };
      save();
      return sig;
    },
  });
  log('deposit', st.deposit);
}

async function untilReady(need: bigint) {
  for (;;) {
    await syncBoth();
    const ready = S.balance().v2.ready;
    if (ready >= need) return;
    log('waiting for a ready note', { ready, need });
    await sleep(30_000);
  }
}

async function create(name: 'far' | 'near', dueIn: bigint) {
  if (st[name]?.landed) return;
  await untilReady(price + 650_000n);
  terms(name, (await slotNow()) + dueIn);
  const t = st[name].terms;
  const o = h.envOwner(S.ownerDigest(0n, fromHex(t.bS)), M.ownerDigest(0n, fromHex(t.bM)), BigInt(t.tDue));
  const t0 = Date.now();
  const r = await S.sendEnvelopeVjs({ kind: 'create', o, psi: fromHex(t.psi), r: fromHex(t.r), price }, { waitLandingMs: 600_000 });
  Object.assign(st[name], { landed: true, slot: r.slot.toString(), nf1: toHex(r.nf1), cm: toHex(r.cm[0]), g: r.g.toString(), era: r.era.toString(), attempts: r.attempts, ms: Date.now() - t0 });
  save();
  st[name].tx = await findVjs(toHex(r.nf1));
  save(); log(`created ${name}`, st[name]);
}

await create('far', 9_000n);
await create('near', 3_000n);

async function untilLanded(name: 'far' | 'near', who: 'S' | 'M') {
  const wal = who === 'S' ? S : M;
  for (;;) { await syncBoth(); if (wal.landingOf(fromHex(st[name].cm))) return; log('waiting for the landing window', { name }); await sleep(30_000); }
}

if (!st.early) {
  await untilLanded('near', 'M');
  const slot = await slotNow();
  try {
    await M.sendEnvelopeVjs({ kind: 'spend', envelopes: [envOf('near', 'M')] }, { waitLandingMs: 600_000 });
    st.early = { refused: false, slot: slot.toString() };
  } catch (e) {
    st.early = { refused: true, slot: slot.toString(), tDue: st.near.terms.tDue, error: String((e as Error).message).slice(0, 160) };
  }
  save(); log('early draw', st.early);
}

if (!st.takeback) {
  await untilLanded('far', 'S');
  const before = S.balance().v2.lamports;
  const t0 = Date.now();
  const r = await S.sendEnvelopeVjs({ kind: 'spend', envelopes: [envOf('far', 'S')] }, { waitLandingMs: 600_000 });
  st.takeback = { slot: r.slot.toString(), nf1: toHex(r.nf1), attempts: r.attempts, ms: Date.now() - t0, tDue: st.far.terms.tDue, before: before.toString() };
  save();
  st.takeback.tx = await findVjs(toHex(r.nf1));
  save(); log('takeback', st.takeback);
}

if (!st.draw) {
  for (;;) {
    await syncBoth();
    try {
      const t0 = Date.now();
      const r = await M.sendEnvelopeVjs({ kind: 'spend', envelopes: [envOf('near', 'M')] }, { waitLandingMs: 600_000 });
      st.draw = { slot: r.slot.toString(), nf1: toHex(r.nf1), attempts: r.attempts, ms: Date.now() - t0, tDue: st.near.terms.tDue };
      break;
    } catch (e) {
      if (!/relation/.test(String(e))) throw e;
      log('the due slot is not in a synced checkpoint yet', { slot: await slotNow(), tDue: st.near.terms.tDue });
      await sleep(60_000);
    }
  }
  save();
  st.draw.tx = await findVjs(st.draw.nf1);
  save(); log('draw', st.draw);
}

await syncBoth();
st.final = { S: S.balance().v2.lamports.toString(), M: M.balance().v2.lamports.toString() };
save(); log('final', st.final);
process.exit(0);
