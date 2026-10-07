/**
 * WP10 live v2 flows on devnet with the wallet core and our relayer in process (the code of apps/web/app/api/v2/*):
 * a door deposit from the payer's wallet, a payment to a Styx request with immediate send, an exact exit to a public
 * address. The first accepted v2 spend is written as the first line of --deploy-md ("FIRST_V2_SPEND <sig> <UTC>").
 * Signatures, CU and timings go to --out. Key files read by path, never printed; RPC key never printed.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/live.mts --payer <keypair> --relayer-key <keypair> --first-slot <slot> \
 *     --doors 1000000000 --pay 120000000 --exit 100000000 --exit-to <address> --deploy-md <path> --out <json>
 *   (--phase deposit: deposits only, the vault saved to --vault-file; --phase spend: loads it and spends)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Connection, Transaction } from '@solana/web3.js';
import { args, loadKey, rpcUrl, DEVNET_GENESIS } from './common.mts';
import { createService, PER_FLOW_BUFFER_RENT } from '../../../packages/pool-core/src/relayer/service.ts';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { readPoolAccounts } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { pdas, vpDeposit, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { bytesToFelts } from '../../../packages/pool-core/src/felt.ts';
import { createStyxWallet } from '../../../packages/pool-core/src/wallet.ts';
import { createProverClient, inlineBackend } from '../../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import { MemoryMedium, MemoryStore } from '../../../packages/pool-core/src/vault.ts';
import { assertNoSweepBack } from '../noSweepBack.mts';

const a = args();
// WP10d point 54: an exit never goes back to the bench or any of our keys (no sweep back, ever)
if (a['exit-to']) assertNoSweepBack(a['exit-to'], '--exit-to');
const url = rpcUrl(a['rpc-env']);
const conn = new Connection(url, { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const payer = loadKey(a.payer);
const svc = createService({ rpcUrls: [url], signer: loadKey(a['relayer-key']), era: 0n, firstSlot: Number(a['first-slot'] ?? 0), epochSlots: 750, bufferRentLamports: PER_FLOW_BUFFER_RENT, altAddress: a.alt ? new (await import('@solana/web3.js')).PublicKey(a.alt) : undefined, log: (l) => { if (a.verbose) console.log(`[relayer] ${l}`); } });
const w = loadV2WasmInline();
const out: Record<string, unknown> = existsSync(a.out ?? '') ? JSON.parse(readFileSync(a.out, 'utf8')) : {};
const save = () => { if (a.out) writeFileSync(a.out, JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1)); };

// a wallet whose storage survives between the deposit and the spend phases (test vault, devnet only, outside the repository)
function fileStore(path?: string) {
  const m = new MemoryStore();
  if (path && existsSync(path)) {
    const j = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
    for (const [k, v] of Object.entries(j)) void m.put(k, Buffer.from(v, 'base64'));
  }
  const flush = async () => {
    if (!path) return;
    const o: Record<string, string> = {};
    for (const k of await m.keys()) o[k] = Buffer.from((await m.get(k))!).toString('base64');
    writeFileSync(path, JSON.stringify(o));
  };
  return { m, flush };
}

const sA = fileStore(a['vault-file']);
const sB = fileStore(a['vault-file-b']);
const mk = (s: MemoryStore, medium: string) => createStyxWallet({
  w, storage: s, media: [new MemoryMedium(medium)], mirror: svc.mirror,
  relayer: { submitter: async () => svc.submitter, submit: (b) => svc.relayer.submit('wp10', b) },
  prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(conn, 0n), pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
});
const A = mk(sA.m, 'wp10-a'); const B = mk(sB.m, 'wp10-b');
if (existsSync(a['vault-file'] ?? '')) { await A.unlock(); } else { await A.create(); }
if (existsSync(a['vault-file-b'] ?? '')) { await B.unlock(); } else { await B.create(); }

const signer = {
  address: payer.publicKey.toBase58(),
  async sendDeposit(door: bigint, x: Uint8Array) {
    const pa = await readPoolAccounts(conn, 0n);
    const tx = new Transaction().add(...vpDeposit(payer.publicKey, pa, door, bytesToFelts(x)));
    const life = await conn.getLatestBlockhash('confirmed');
    tx.recentBlockhash = life.blockhash; tx.feePayer = payer.publicKey; tx.sign(payer);
    const t0 = performance.now();
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
    (out.deposits as unknown[] ?? (out.deposits = [])).push({ sig, door, ms: Math.round(performance.now() - t0), at: new Date().toISOString() });
    save();
    return sig;
  },
};

if (a.phase !== 'spend') {
  for (const d of (a.doors ?? '1000000000').split(',')) await A.deposit(BigInt(d), signer);
  await A.sync();
  await sA.flush(); await sB.flush();
  console.log(JSON.stringify({ deposits: out.deposits }));
}

/** The vp_vjs transaction that published nf1 (its P1V2VJS event), with its CU. */
async function findVjs(nf1: string): Promise<{ sig: string; cu: number | null } | null> {
  for (let i = 0; i < 10; i++) {
    const list = await conn.getSignaturesForAddress(pdas.acc(0n), { limit: 15 }, 'confirmed');
    for (const it of list) {
      const t = await conn.getTransaction(it.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      const ev = (t?.meta?.logMessages ?? []).filter((l) => l.startsWith('Program data: ')).map((l) => Buffer.from(l.slice(14).split(' ')[0], 'base64'));
      if (ev.some((e) => e.subarray(0, 7).toString() === 'P1V2VJS' && e.subarray(11, 43).toString('hex') === nf1)) return { sig: it.signature, cu: t?.meta?.computeUnitsConsumed ?? null };
    }
    await new Promise((res) => setTimeout(res, 1500));
  }
  return null;
}

const claimKey = (await import('@solana/web3.js')).Keypair.generate();
function edSigner(k: typeof claimKey) {
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.slice(0, 32))]);
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  return { publicKey: k.publicKey.toBase58(), signMessage: async (m: Uint8Array) => new Uint8Array(edSign(null, Buffer.from(m), key)) };
}

async function pay(kind: 'request' | 'exit' | 'claim') {
  await A.sync(); await B.sync();
  const amount = BigInt(kind === 'request' ? a.pay ?? '120000000' : kind === 'claim' ? a.claim ?? '50000000' : a.exit ?? '100000000');
  const to = kind === 'request' ? { kind: 'request' as const, text: (await B.createRequest({ amountLamports: amount })).text }
    : kind === 'claim' ? { kind: 'claim' as const, pkB: claimKey.publicKey.toBase58() } : { kind: 'address' as const, address: a['exit-to'] };
  const p = A.planPayment({ to, amountLamports: amount });
  const rec: Record<string, unknown> = { kind, amount, verdict: p.guard.verdict, crowd: p.guard.crowd, at: new Date().toISOString() };
  if (p.guard.verdict !== 'send') { rec.held = p.guard.reasons?.map((r: { code: string; detail?: string }) => `${r.code}: ${r.detail ?? ''}`); (out.spends as unknown[] ?? (out.spends = [])).push(rec); save(); return null; }
  let proveMs = 0;
  const off = A.on((e) => { if (e.kind === 'proofComputed') proveMs = e.ms; });
  const t0 = performance.now();
  const pp = await A.prepare(p);
  const click = performance.now();
  const r = await A.send(pp, { waitLandingMs: 180_000 });
  off();
  const userMs = Math.round(performance.now() - click);
  const nf1 = Buffer.from(r.nf1).toString('hex');
  const found = await findVjs(nf1);
  Object.assign(rec, { userMs, prepareMs: Math.round(click - t0), proveMs, slot: r.slot, nf1, attempts: r.attempts, sig: found?.sig, cu: found?.cu });
  (out.spends as unknown[] ?? (out.spends = [])).push(rec); save();
  if (kind === 'claim' && r.claimLink) {
    // the payee claims with its Solana key (address-bound claim note, D-V13, v0 pool transaction with the lookup table)
    const c0 = performance.now();
    const cr = await B.claim(r.claimLink, edSigner(claimKey), { waitLandingMs: 180_000 });
    const cnf = Buffer.from(cr.nf1).toString('hex');
    const cf = await findVjs(cnf);
    const crec = { kind: 'claim-redeem', userMs: Math.round(performance.now() - c0), slot: cr.slot, nf1: cnf, sig: cf?.sig, cu: cf?.cu, at: new Date().toISOString() };
    (out.spends as unknown[]).push(crec); save();
    console.log(JSON.stringify(crec));
  }
  return rec;
}

if (a.phase !== 'deposit') {
  for (const kind of (a.spends ?? 'request,exit').split(',') as ('request' | 'exit' | 'claim')[]) {
    const rec = await pay(kind);
    console.log(JSON.stringify(rec, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    if (rec && a['deploy-md'] && !readFileSync(a['deploy-md'], 'utf8').startsWith('FIRST_V2_SPEND')) {
      const sig = (rec.sig as string | undefined) ?? `slot-${rec.slot}`;
      const body = existsSync(a['deploy-md']) ? readFileSync(a['deploy-md'], 'utf8') : '';
      writeFileSync(a['deploy-md'], `FIRST_V2_SPEND ${sig} ${new Date().toISOString()}\n` + body);
    }
  }
  await sA.flush(); await sB.flush();
}
process.exit(0);
