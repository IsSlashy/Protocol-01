/**
 * WP10 devnet flows for the receiver forensics (founder point 39): for each sender key --senders[i] (funded before
 * this run, by a source recorded by the caller), person P_i deposits one door from that key, pays person R_i's Styx
 * request, and R_i withdraws what it received by an exact exit to the fresh address --exits[i]. One process: wallet
 * core + our relayer in process. Ground truth goes to --flows (contract of coord/forensics-wp10-records.md): every
 * signature our relayer sent for the flow, the pool transaction, the people and their public addresses.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/forensic.mts --senders a.json,b.json,c.json --exits X1,X2,X3
 *     --doors 300000000,250000000,350000000 --pays 137000000,93000000,211000000 --relayer-key <k> --alt <ALT>
 *     --first-slot <origin> --vault-dir <dir> --flows <flows.jsonl> --out <json>
 * Key files read by path and never printed; RPC key never printed. Devnet only.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Connection, PublicKey, Transaction } from '@solana/web3.js';
import { args, loadKey, rpcUrl, DEVNET_GENESIS } from './common.mts';
import { createService } from '../../../packages/pool-core/src/relayer/service.ts';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { readPoolAccounts } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { pdas, vpDeposit, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { bytesToFelts } from '../../../packages/pool-core/src/felt.ts';
import { BUFFER_BYTES } from '../../../packages/pool-core/src/constants.ts';
import { createStyxWallet } from '../../../packages/pool-core/src/wallet.ts';
import { createProverClient, inlineBackend } from '../../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import type { BackupMedium, KeyValueStore } from '../../../packages/pool-core/src/vault.ts';

const a = args();
const conn = new Connection(rpcUrl(a['rpc-env']), { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const relayerKey = loadKey(a['relayer-key']);
const svc = createService({ rpcUrls: [rpcUrl(a['rpc-env'])], signer: relayerKey, era: 0n, firstSlot: Number(a['first-slot']), epochSlots: 750, bufferRentLamports: await conn.getMinimumBalanceForRentExemption(BUFFER_BYTES), altAddress: new PublicKey(a.alt), log: (l) => console.log(`[relayer] ${l}`) });
const w = loadV2WasmInline();
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
const out: Record<string, unknown[]> = { flows: [], held: [] };
const save = () => writeFileSync(a.out, JSON.stringify(out, big, 1));
const flow = (rec: Record<string, unknown>) => { out.flows.push(rec); save(); appendFileSync(a.flows, JSON.stringify(rec, big) + '\n'); };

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
    w, storage: new FileStore(join(a['vault-dir'], `${name}.store.json`)), media: [new FileMedium(name, join(a['vault-dir'], `${name}.backup.bin`))], mirror: svc.mirror,
    relayer: { submitter: async () => svc.submitter, submit: (b) => svc.relayer.submit('wp10-forensic', b) },
    prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(conn, 0n), pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
  });
  if (existsSync(join(a['vault-dir'], `${name}.store.json`))) await wal.unlock(); else await wal.create();
  return wal;
}
/** every signature our relayer sent after `before` (flows run one at a time here) */
async function relayerSigsSince(before: string | undefined): Promise<string[]> {
  const sigs: string[] = [];
  let b: string | undefined;
  for (;;) {
    const page = await conn.getSignaturesForAddress(relayerKey.publicKey, { before: b, until: before, limit: 1_000 }, 'confirmed');
    sigs.push(...page.map((p) => p.signature));
    if (page.length < 1_000) break;
    b = page[page.length - 1].signature;
  }
  return sigs.reverse();
}
const lastRelayerSig = async () => (await conn.getSignaturesForAddress(relayerKey.publicKey, { limit: 1 }, 'confirmed'))[0]?.signature;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type W = Awaited<ReturnType<typeof person>>;
async function pay(from: W, to: Parameters<W['planPayment']>[0]['to'], amount: bigint, others: W[]) {
  for (let t = 0; ; t++) {
    await from.sync(); for (const o of others) await o.sync(); await from.sync();
    await from.vault().restoreTest();
    const p = from.planPayment({ to, amountLamports: amount });
    if (p.guard.verdict !== 'send') {
      if (t < 60) { await sleep(15_000); continue; }
      throw new Error(`guard ${p.guard.verdict}: ${(p.guard.reasons ?? []).map((r: { code: string }) => r.code).join(',')}`);
    }
    const before = await lastRelayerSig();
    const r = await from.send(await from.prepare(p), { waitLandingMs: 180_000 });
    await sleep(3_000);
    const txs = await relayerSigsSince(before);
    return { r, p, txs };
  }
}

const senders = a.senders.split(',');
const exits = a.exits.split(',');
const doors = a.doors.split(',').map(BigInt);
const pays = a.pays.split(',').map(BigInt);
for (let i = 0; i < senders.length; i++) {
  try {
    const key = loadKey(senders[i]);
    const P = await person(`P${i + 1}`); const R = await person(`R${i + 1}`);
    // the door deposit, signed by the sender's own key
    const depSigs: string[] = [];
    if (!P.vault().all().some((e) => e.type === 'note')) {
      await P.deposit(doors[i], {
        address: key.publicKey.toBase58(),
        async sendDeposit(door: bigint, x: Uint8Array) {
          const pa = await readPoolAccounts(conn, 0n);
          const tx = new Transaction().add(...vpDeposit(key.publicKey, pa, door, bytesToFelts(x)));
          const life = await conn.getLatestBlockhash('confirmed');
          tx.recentBlockhash = life.blockhash; tx.feePayer = key.publicKey; tx.sign(key);
          const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
          await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
          depSigs.push(sig);
          return sig;
        },
      });
      await P.vault().restoreTest();
    }
    // P_i pays R_i's request
    const req = await R.createRequest({ amountLamports: pays[i] });
    const f1 = await pay(P, { kind: 'request', text: req.text }, pays[i], [R]);
    await R.sync();
    flow({ id: `wp10-f${i + 1}-request`, kind: 'request', txs: f1.txs, poolTxs: [f1.txs[f1.txs.length - 1]], amount: pays[i], fee: f1.p.fee, at: new Date().toISOString(),
      sender: { person: `P${i + 1}`, wallets: [key.publicKey.toBase58()], txs: depSigs, notes: P.vault().all() },
      receiver: { person: `R${i + 1}`, wallets: [], record: R.vault().all(), request: req.text } });
    // R_i withdraws by an exact exit to a fresh address: the largest grid amount its ready notes cover
    let f2: Awaited<ReturnType<typeof pay>> | null = null;
    for (let t = 0; t < 60 && !f2; t++) {
      await R.sync();
      const ready = R.balance().v2.ready;
      const P2 = R.poolParams();
      const amt = ((ready - P2.F) / 100_000n) * 100_000n;
      if (amt < P2.V_exit) { await sleep(15_000); continue; }
      f2 = await pay(R, { kind: 'address', address: exits[i] }, amt, []);
      flow({ id: `wp10-f${i + 1}-exit`, kind: 'exit', txs: f2.txs, poolTxs: [f2.txs[f2.txs.length - 1]], amount: amt, fee: f2.p.fee, at: new Date().toISOString(),
        sender: { person: `R${i + 1}`, wallets: [], notes: R.vault().all() },
        receiver: { person: `X${i + 1}`, wallets: [exits[i]] }, given: [exits[i]],
        origin: { person: `P${i + 1}`, wallets: [key.publicKey.toBase58()], txs: depSigs } });
    }
    if (!f2) out.held.push({ i, why: 'the exit never became ready' });
  } catch (e) {
    out.held.push({ i, err: (e as Error).message.slice(0, 300) }); save();
    console.error(`flow ${i + 1}: ${(e as Error).message.slice(0, 300)}`);
  }
}
save();
process.exit(0);
