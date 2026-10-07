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
 *     [--claims 37000000,42000000,0 --claim-keys-dir <dir>]: P_i also pays a claim link bound to a fresh key, which
 *     a fresh person C_i redeems with that key (founder point 41); the claim key file is written to --claim-keys-dir.
 * Key files read by path and never printed; RPC key never printed. Devnet only.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { encodeClaimLink } from '../../../packages/pool-core/src/claim.ts';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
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
import { assertNoSweepBack } from '../noSweepBack.mts';

const a = args();
const conn = new Connection(rpcUrl(a['rpc-env']), { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const relayerKey = loadKey(a['relayer-key']);
const svc = createService({ rpcUrls: [rpcUrl(a['rpc-env'])], signer: relayerKey, era: 0n, firstSlot: Number(a['first-slot']), epochSlots: 750, bufferRentLamports: await conn.getMinimumBalanceForRentExemption(BUFFER_BYTES), altAddress: new PublicKey(a.alt), log: (l) => console.log(`[relayer] ${l}`) });
const w = loadV2WasmInline();
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
const out: Record<string, unknown[]> = { flows: [], held: [] };
const save = () => writeFileSync(a.out, JSON.stringify(out, big, 1));
// WP10b resume: a flow id already written to --flows is not run again (the PC crashes; the guard holds for minutes)
const doneIds = new Set<string>(existsSync(a.flows) ? readFileSync(a.flows, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id) : []);
const flow = (rec: Record<string, unknown>) => { doneIds.add(rec.id as string); out.flows.push(rec); save(); appendFileSync(a.flows, JSON.stringify(rec, big) + '\n'); };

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
const claims = (a.claims ?? '').split(',').filter(Boolean).map(BigInt);
function edSigner(k: Keypair) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.slice(0, 32))]);
  const pk = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  return { publicKey: k.publicKey.toBase58(), signMessage: async (m: Uint8Array) => new Uint8Array(edSign(null, Buffer.from(m), pk)) };
}
// phase 1 (WP10b): every sender's door deposit first, then the crowd (--crowd-done), then the flows: the wallet guard
// holds a payment until enough other funders entered after the sender's own deposit (principal goal (b))
const depFile = join(a['vault-dir'], 'deposits.json');
const deps: Record<string, string[]> = existsSync(depFile) ? JSON.parse(readFileSync(depFile, 'utf8')) : {};
for (let i = 0; i < senders.length; i++) {
  const key = loadKey(senders[i]);
  const P = await person(`P${i + 1}`);
  if (!P.vault().all().some((e) => e.type === 'note')) {
    const depSigs: string[] = [];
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
    deps[i] = depSigs;
  } else if (!deps[i]) {
    // a deposit of an earlier run of this script: the sender's own fee-paid transactions, read from the chain
    const own: string[] = [];
    for (const it of await conn.getSignaturesForAddress(key.publicKey, { limit: 50 }, 'confirmed')) {
      const t = await conn.getTransaction(it.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      if (t && t.transaction.message.staticAccountKeys[0].equals(key.publicKey)) own.push(it.signature);
    }
    deps[i] = own.reverse();
  }
  writeFileSync(depFile, JSON.stringify(deps, null, 1));
  console.log(`deposit P${i + 1}: ${deps[i].join(',')} at ${new Date().toISOString()}`);
}
if (a['deposits-done']) writeFileSync(a['deposits-done'], new Date().toISOString());
if (a['crowd-done']) { while (!existsSync(a['crowd-done'])) await sleep(5_000); }
for (let i = 0; i < senders.length; i++) {
  try {
    const key = loadKey(senders[i]);
    const P = await person(`P${i + 1}`); const R = await person(`R${i + 1}`);
    const depSigs = deps[i] ?? [];
    // P_i pays R_i's request
    if (!doneIds.has(`wp10-f${i + 1}-request`)) {
    const req = await R.createRequest({ amountLamports: pays[i] });
    const f1 = await pay(P, { kind: 'request', text: req.text }, pays[i], [R]);
    await R.sync();
    flow({ id: `wp10-f${i + 1}-request`, kind: 'request', txs: f1.txs, poolTxs: [f1.txs[f1.txs.length - 1]], amount: pays[i], fee: f1.p.fee, at: new Date().toISOString(),
      sender: { person: `P${i + 1}`, wallets: [key.publicKey.toBase58()], txs: depSigs, notes: P.vault().all() },
      receiver: { person: `R${i + 1}`, wallets: [], record: R.vault().all(), request: req.text } });
    }
    // P_i pays a claim link bound to a fresh key; a fresh person C_i redeems it with that key (founder point 41)
    const claimAmt = claims[i] ?? 0n;
    if (claimAmt > 0n && !doneIds.has(`wp10-f${i + 1}-claim-redeem`)) {
      const ckFile = join(a['claim-keys-dir'], `c${i + 1}.json`);
      let ck: Keypair;
      let link: string | undefined;
      if (doneIds.has(`wp10-f${i + 1}-claim`)) {
        // the link payment landed in an earlier run: the link is rebuilt from the payer's own vault ('claim-refund')
        ck = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(ckFile, 'utf8')) as number[]));
        const e = P.vault().all().find((x) => x.type === 'claim-refund' && x.data.pkB === Buffer.from(ck.publicKey.toBytes()).toString('hex'));
        if (!e) throw new Error('no claim-refund entry for this claim key');
        const hx = (k: string) => new Uint8Array(Buffer.from(e.data[k], 'hex'));
        link = encodeClaimLink({ v: BigInt(e.data.v), psi: hx('psi'), r: hx('r'), oRef: hx('oRef'), tExp: BigInt(e.data.tExp), pkB: hx('pkB'), cm: hx('cm'), rho: hx('rho') });
      } else {
      ck = Keypair.generate();
      mkdirSync(a['claim-keys-dir'], { recursive: true });
      writeFileSync(ckFile, JSON.stringify([...ck.secretKey]));
      const fc = await pay(P, { kind: 'claim', pkB: ck.publicKey.toBase58() }, claimAmt, []);
      link = fc.r.claimLink;
      flow({ id: `wp10-f${i + 1}-claim`, kind: 'claim', txs: fc.txs, poolTxs: [fc.txs[fc.txs.length - 1]], amount: claimAmt, fee: fc.p.fee, at: new Date().toISOString(),
        sender: { person: `P${i + 1}`, wallets: [key.publicKey.toBase58()], txs: depSigs, notes: P.vault().all() },
        receiver: { person: `C${i + 1}`, wallets: [], claimKey: ck.publicKey.toBase58() } });
      }
      if (!link) throw new Error('claim payment returned no link');
      const C = await person(`C${i + 1}`);
      // the payee syncs until the link payment shows in its synced windows (WP10b devnet finding: 'the claim note has
      // not landed yet: sync first' right after the payment landed)
      let before = '';
      let cr: Awaited<ReturnType<typeof C.claim>> | null = null;
      for (let t = 0; !cr; t++) {
        try {
          await C.sync(); await C.vault().restoreTest();
          before = (await lastRelayerSig()) ?? '';
          cr = await C.claim(link, edSigner(ck), { waitLandingMs: 180_000 });
        } catch (e) {
          if (t >= 40 || !/not landed yet|sync first/.test((e as Error).message)) throw e;
          await sleep(15_000);
        }
      }
      await sleep(3_000);
      const ctxs = await relayerSigsSince(before);
      await C.sync();
      flow({ id: `wp10-f${i + 1}-claim-redeem`, kind: 'claim-redeem', txs: ctxs, poolTxs: [ctxs[ctxs.length - 1]], amount: claimAmt, slot: cr.slot, at: new Date().toISOString(),
        sender: { person: `C${i + 1}`, wallets: [], claimKey: ck.publicKey.toBase58(), record: C.vault().all() },
        given: [ck.publicKey.toBase58()], origin: { person: `P${i + 1}`, wallets: [key.publicKey.toBase58()], txs: depSigs } });
    }
    // R_i withdraws by an exact exit to a fresh address: the largest grid amount its ready notes cover
    let f2: Awaited<ReturnType<typeof pay>> | null = null;
    for (let t = 0; t < 60 && !f2 && !doneIds.has(`wp10-f${i + 1}-exit`); t++) {
      await R.sync();
      const ready = R.balance().v2.ready;
      const P2 = R.poolParams();
      const amt = ((BigInt(ready) - BigInt(P2.F)) / 100_000n) * 100_000n;
      if (amt < BigInt(P2.V_exit)) { await sleep(15_000); continue; }
      assertNoSweepBack(exits[i], `exit of R${i + 1}`); // WP10d point 54
      f2 = await pay(R, { kind: 'address', address: exits[i] }, amt, []);
      flow({ id: `wp10-f${i + 1}-exit`, kind: 'exit', txs: f2.txs, poolTxs: [f2.txs[f2.txs.length - 1]], amount: amt, fee: f2.p.fee, at: new Date().toISOString(),
        sender: { person: `R${i + 1}`, wallets: [], notes: R.vault().all() },
        receiver: { person: `X${i + 1}`, wallets: [exits[i]] }, given: [exits[i]],
        origin: { person: `P${i + 1}`, wallets: [key.publicKey.toBase58()], txs: depSigs } });
    }
    if (!f2 && !doneIds.has(`wp10-f${i + 1}-exit`)) out.held.push({ i, why: 'the exit never became ready' });
  } catch (e) {
    out.held.push({ i, err: (e as Error).message.slice(0, 300) }); save();
    console.error(`flow ${i + 1}: ${(e as Error).message.slice(0, 300)}`);
  }
}
save();
process.exit(0);
