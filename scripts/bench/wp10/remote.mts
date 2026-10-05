/**
 * WP10b (founder point 42.4): payments through a REMOTE v2 relayer over HTTP (the Railway service styx-v2-ticker),
 * mirror and relayer both read from --base. Wallet D deposits one door from --payer, then makes --discreet discreet
 * sends (released by the remote ticker) and --immediate immediate sends to wallet E's requests. Devnet only.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/remote.mts --base https://... --payer <keypair> --door 100000000
 *     --pay 7000000 --discreet 2 --immediate 2 --vault-dir <dir> --out <json>
 * Key files read by path and never printed; RPC key never printed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Connection, Transaction } from '@solana/web3.js';
import { args, loadKey, rpcUrl, DEVNET_GENESIS } from './common.mts';
import { readPoolAccounts } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { pdas, vpDeposit, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { bytesToFelts } from '../../../packages/pool-core/src/felt.ts';
import { httpMirror, httpRelayer, type FetchLike } from '../../../packages/pool-core/src/transport/http.ts';
import { createStyxWallet } from '../../../packages/pool-core/src/wallet.ts';
import { createProverClient, inlineBackend } from '../../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import type { BackupMedium, KeyValueStore } from '../../../packages/pool-core/src/vault.ts';

const a = args();
const conn = new Connection(rpcUrl(a['rpc-env']), { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const payer = loadKey(a.payer);
const w = loadV2WasmInline();
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
const out: Record<string, unknown[]> = existsSync(a.out) ? JSON.parse(readFileSync(a.out, 'utf8')) : { sends: [], held: [] };
const save = () => writeFileSync(a.out, JSON.stringify(out, big, 1));
const fetchFn: FetchLike = async (url, init) => {
  const r = await fetch(url, { method: init?.method, body: init?.body as BodyInit | undefined, headers: init?.headers });
  return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), text: () => r.text(), json: () => r.json() } as Awaited<ReturnType<FetchLike>>;
};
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
mkdirSync(a['vault-dir'], { recursive: true });
async function person(name: string) {
  const wal = createStyxWallet({
    w, storage: new FileStore(join(a['vault-dir'], `${name}.store.json`)), media: [new FileMedium(name, join(a['vault-dir'], `${name}.backup.bin`))],
    mirror: httpMirror(a.base, fetchFn), relayer: httpRelayer(a.base, fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(conn, 0n), pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
  });
  if (existsSync(join(a['vault-dir'], `${name}.store.json`))) await wal.unlock(); else await wal.create();
  return wal;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const D = await person('D'); const E = await person('E');
if (!D.vault().all().some((e) => e.type === 'note')) {
  await D.deposit(BigInt(a.door ?? '100000000'), {
    address: payer.publicKey.toBase58(),
    async sendDeposit(door: bigint, x: Uint8Array) {
      const pa = await readPoolAccounts(conn, 0n);
      const tx = new Transaction().add(...vpDeposit(payer.publicKey, pa, door, bytesToFelts(x)));
      const life = await conn.getLatestBlockhash('confirmed');
      tx.recentBlockhash = life.blockhash; tx.feePayer = payer.publicKey; tx.sign(payer);
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
      await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
      out.held.push({ deposit: sig, door, at: new Date().toISOString() }); save();
      return sig;
    },
  });
  await D.vault().restoreTest();
}
const pay = BigInt(a.pay ?? '7000000');
const modes = [...Array(Number(a.discreet ?? 0)).fill('discreet'), ...Array(Number(a.immediate ?? 0)).fill('immediate')] as ('discreet' | 'immediate')[];
for (const mode of modes) {
  try {
    for (let t = 0; ; t++) {
      await D.sync(); await E.sync(); await D.sync(); await D.vault().restoreTest(); await E.vault().restoreTest();
      const req = await E.createRequest({ amountLamports: pay });
      const p = D.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: pay });
      const ok = p.guard.verdict === 'send' || (mode === 'discreet' && p.guard.verdict === 'discreet');
      if (!ok) { if (t < 60) { await sleep(15_000); continue; } throw new Error(`guard ${p.guard.verdict}`); }
      const pp = await D.prepare(p);
      await sleep(3_000);
      const click = performance.now();
      const r = await D.send(pp, { mode, waitLandingMs: mode === 'discreet' ? 1_500_000 : 180_000 });
      const rec = { mode, amount: pay, userMs: Math.round(performance.now() - click), slot: r.slot, nf1: Buffer.from(r.nf1).toString('hex'), attempts: r.attempts, at: new Date().toISOString() };
      out.sends.push(rec); save(); console.log(JSON.stringify(rec, big));
      break;
    }
  } catch (e) { out.held.push({ mode, err: (e as Error).message.slice(0, 300) }); save(); console.error(`${mode}: ${(e as Error).message.slice(0, 300)}`); }
}
save();
process.exit(0);
