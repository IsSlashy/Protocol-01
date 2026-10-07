/**
 * WP10e point 63 live on devnet: one bearer claim link end to end through the relayer worker over HTTP
 * (packages/pool-core/src/server/main.ts, started apart, PoW on). Devnet only; key files read by path, never printed;
 * the RPC key never printed; the link (a bearer secret) is written to --vault-dir only, never printed.
 *
 *   deposit --funder <keypair> --door D --vault-dir <dir> --keys-out <file> --log <jsonl> --base <worker>
 *           a one-time payer address funded by --funder makes one door deposit into payer P's wallet
 *   pay     --amount A --vault-dir <dir> --base <worker> --out <json>
 *           P plans a payment link (no payee key); held by the guard: prints the verdict and stops; else sends it
 *   redeem  --vault-dir <dir> --base <worker> --out <json>
 *           a fresh holder H (no Solana key at all) claims the link into its own note; the redemption's PK is checked
 *           against the link's one-time key and the shapes of both pool transactions are recorded
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { args, loadKey, rpcUrl, send, DEVNET_GENESIS } from '../wp10/common.mts';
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
import { decodeClaimLink } from '../../../packages/pool-core/src/claim.ts';
import type { BackupMedium, KeyValueStore } from '../../../packages/pool-core/src/vault.ts';

const a = args();
const phase = process.argv[2];
const conn = new Connection(rpcUrl(a['rpc-env']), { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const base = a.base ?? 'http://127.0.0.1:8790';
const dir = a['vault-dir'];
mkdirSync(dir, { recursive: true });
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v);
const outPath = a.out ?? join(dir, 'out.json');
const out: Record<string, unknown> = existsSync(outPath) ? JSON.parse(readFileSync(outPath, 'utf8')) : {};
const save = () => writeFileSync(outPath, JSON.stringify(out, big, 1));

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
class FileMedium implements BackupMedium {
  readonly kind = 'local' as const;
  constructor(readonly id: string, readonly path: string) {}
  async write(b: Uint8Array) { writeFileSync(this.path, Buffer.from(b)); }
  async read() { return existsSync(this.path) ? new Uint8Array(readFileSync(this.path)) : null; }
}

const w = loadV2WasmInline();
async function wallet(name: string) {
  const wal = createStyxWallet({
    w, storage: new FileStore(join(dir, `${name}.store.json`)), media: [new FileMedium(name, join(dir, `${name}.backup.bin`))],
    mirror: httpMirror(base, pfetch), relayer: httpRelayer(base, pfetch),
    prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(conn, 0n), pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
  });
  if (existsSync(join(dir, `${name}.backup.bin`))) await wal.unlock(); else await wal.create();
  return wal;
}

/** the vp_vjs transaction that published nf1 (its P1V2VJS event), with its shape */
async function findVjs(nf1: string) {
  for (let i = 0; i < 20; i++) {
    const list = await conn.getSignaturesForAddress(pdas.acc(0n), { limit: 25 }, 'confirmed');
    for (const it of list) {
      const t = await conn.getTransaction(it.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      const ev = (t?.meta?.logMessages ?? []).filter((l) => l.startsWith('Program data: ')).map((l) => Buffer.from(l.slice(14).split(' ')[0], 'base64'));
      if (!ev.some((e) => e.subarray(0, 7).toString() === 'P1V2VJS' && e.subarray(11, 43).toString('hex') === nf1)) continue;
      const msg = t!.transaction.message;
      const keys = msg.getAccountKeys({ accountKeysFromLookups: t!.meta!.loadedAddresses }).staticAccountSlice ?? [];
      const ixs = msg.compiledInstructions.map((ix) => ({ program: msg.staticAccountKeys[ix.programIdIndex].toBase58(), data: Buffer.from(ix.data) }));
      const ed = ixs.find((x) => x.program === 'Ed25519SigVerify111111111111111111111111111');
      // Ed25519 instruction data: count u8, pad u8, then offsets; the public key sits at its offset (u16 at byte 6)
      const pkOff = ed ? ed.data.readUInt16LE(6) : null;
      const edPk = ed && pkOff !== null ? new PublicKey(ed.data.subarray(pkOff, pkOff + 32)).toBase58() : null;
      const feePayer = keys[0]?.toBase58() ?? msg.staticAccountKeys[0].toBase58();
      const pre = t!.meta!.preBalances[0]; const post = t!.meta!.postBalances[0];
      return { sig: it.signature, slot: t!.slot, blockTime: t!.blockTime, version: t!.version, fee: t!.meta!.fee, cu: t!.meta!.computeUnitsConsumed ?? null,
        programs: [...new Set(ixs.map((x) => x.program))], feePayer, feePayerDelta: post - pre, edPk, alt: msg.addressTableLookups?.map((l) => l.accountKey.toBase58()) ?? [] };
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  return null;
}

if (phase === 'deposit') {
  const funder = loadKey(a.funder);
  const door = BigInt(a.door ?? '20000000');
  const k = Keypair.generate();
  appendFileSync(a['keys-out'], JSON.stringify(Array.from(k.secretKey)) + '\n');
  await send(conn, [SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: k.publicKey, lamports: Number(door) + 3_000_000 })], [funder], 'payer one-time fund', a.log);
  const P = await wallet('P');
  await P.deposit(door, {
    address: k.publicKey.toBase58(),
    async sendDeposit(d: bigint, x: Uint8Array) {
      const pa = await readPoolAccounts(conn, 0n);
      const tx = new Transaction().add(...vpDeposit(k.publicKey, pa, d, bytesToFelts(x)));
      const life = await conn.getLatestBlockhash('confirmed');
      tx.recentBlockhash = life.blockhash; tx.feePayer = k.publicKey; tx.sign(k);
      const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
      await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
      out.deposit = { sig, door: d, address: k.publicKey.toBase58(), at: new Date().toISOString() };
      save();
      return sig;
    },
  });
  console.log(JSON.stringify(out.deposit, big));
}

if (phase === 'pay') {
  const P = await wallet('P');
  await P.sync();
  const amount = BigInt(a.amount ?? '10000000');
  const plan = P.planPayment({ to: { kind: 'claim' }, amountLamports: amount });
  const g = { verdict: plan.guard.verdict, crowd: plan.guard.crowd, waitSeconds: plan.guard.waitSeconds, reasons: plan.guard.reasons.map((r) => `${r.code}${r.blocking ? '!' : ''}:${r.crowd ?? ''}`), at: new Date().toISOString() };
  console.log(JSON.stringify({ guard: g }));
  if (plan.guard.verdict !== 'send' || plan.route.route !== 'v2') { out.lastHold = g; save(); process.exit(3); }
  const t0 = Date.now();
  const r = await P.send(await P.prepare(plan), { waitLandingMs: 240_000 });
  writeFileSync(join(dir, 'link.txt'), r.claimLink!);
  const link = decodeClaimLink(r.claimLink!);
  const tx = await findVjs(Buffer.from(r.nf1).toString('hex'));
  out.pay = { amount, guard: g, ms: Date.now() - t0, slot: r.slot, linkPk: new PublicKey(link.pkB).toBase58(), linkFormat: Buffer.from(r.claimLink!.slice(11), 'base64url')[0], tx };
  save();
  console.log(JSON.stringify(out.pay, big));
}

if (phase === 'redeem') {
  const linkText = readFileSync(join(dir, 'link.txt'), 'utf8').trim();
  const H = await wallet('H');
  await H.sync();
  const t0 = Date.now();
  const r = await H.claim(linkText, { waitLandingMs: 240_000 });
  const link = decodeClaimLink(linkText);
  const tx = await findVjs(Buffer.from(r.nf1).toString('hex'));
  const linkPk = new PublicKey(link.pkB).toBase58();
  // the link's one-time key: its history on chain (it never signs a transaction or pays a fee: it signs the digest only)
  const hist = await conn.getSignaturesForAddress(new PublicKey(link.pkB), { limit: 5 });
  out.redeem = { ms: Date.now() - t0, slot: r.slot, linkPk, edPkEqualsLinkPk: tx?.edPk === linkPk, linkKeyTxHistory: hist.length, tx };
  save();
  console.log(JSON.stringify(out.redeem, big));
}
process.exit(0);
