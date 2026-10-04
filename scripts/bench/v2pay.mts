/**
 * v2 internal payments for the WP10 latency gate (D-V19), devnet only, with our
 * relayer and mirror in process (the same code as apps/web/app/api/v2/*).
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/v2pay.mts --key <bench key> --relayer-key <relayer key> --rpc-env HELIUS_API_KEY \
 *     [--fanout-env VAR1,VAR2] --first-slot <epoch origin> --n 30 --review-ms 3000 --plan "Helius Developer" --out <dir>
 *
 * Per sample: proving starts when the payment is fully specified (prepare), the
 * click comes --review-ms later, the real user time runs from the click to the
 * pool transaction at `confirmed`; the RPC-limit wait is the 429 time and
 * pacing of every RPC call in that interval (relayer and wallet sides); the
 * whole proving time and its part after the click are recorded apart. Key
 * files are read by path and never printed; RPC keys never printed.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Connection, Transaction } from '@solana/web3.js';
import { reportFlow, reportLines, type V2Sample } from './v2gate.mts';
import { heliusUrl, loadKey } from './v2run.mts';
import { createService } from '../../packages/pool-core/src/relayer/service.ts';
import { connectionPoolChain } from '../../packages/pool-core/src/chain/poolChain.ts';
import { readPoolAccounts } from '../../packages/pool-core/src/relayer/chainView.ts';
import { pdas, vpDeposit, ZK_SHIELDED } from '../../packages/pool-core/src/chain/ix.ts';
import { bytesToFelts } from '../../packages/pool-core/src/felt.ts';
import { createStyxWallet } from '../../packages/pool-core/src/wallet.ts';
import { createProverClient, inlineBackend } from '../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../packages/pool-core/src/prover/inlineWasm.ts';
import { MemoryMedium, MemoryStore } from '../../packages/pool-core/src/vault.ts';
import { rateAwareFetch, newMeter } from '../../packages/pool-core/src/relayer/rpc.ts';

const arg = (k: string, d?: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };

async function main() {
  const rpcEnv = arg('rpc-env'); const plan = arg('plan'); const key = arg('key'); const rkey = arg('relayer-key');
  if (!rpcEnv || !plan || !key || !rkey) throw new Error('need --rpc-env --plan --key --relayer-key');
  const urls = [heliusUrl(rpcEnv), ...(arg('fanout-env', '')!.split(',').filter(Boolean).map((v) => { const u = process.env[v]; if (!u) throw new Error(`${v} unset`); return u; }))];
  const svc = createService({ rpcUrls: urls, signer: loadKey(rkey), era: 0n, firstSlot: Number(arg('first-slot', '0')), epochSlots: 750, bufferRentLamports: 1_228_759_680 });
  const wmeter = newMeter();
  const conn = new Connection(urls[0], { commitment: 'confirmed', disableRetryOnRateLimit: true, fetch: rateAwareFetch(() => wmeter) as unknown as typeof fetch });
  const payer = loadKey(key);
  const w = loadV2WasmInline();
  const mk = () => createStyxWallet({
    w, storage: new MemoryStore(), media: [new MemoryMedium('bench-disk')], mirror: svc.mirror,
    relayer: { submitter: async () => svc.submitter, submit: (b) => svc.relayer.submit('bench', b) },
    prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(conn, 0n), pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
  });
  const A = mk(); const B = mk();
  await A.create(); await B.create();
  const n = Number(arg('n', '30'));
  const amount = 120_000_000n;
  // fund A once: enough doors for n payments (pre-funded balance, lever 5)
  const pa = await readPoolAccounts(conn, 0n);
  for (let k = 0; k < Math.ceil(n / 7); k++) {
    await A.deposit(1_000_000_000n, {
      address: payer.publicKey.toBase58(),
      async sendDeposit(door, x) {
        const tx = new Transaction().add(...vpDeposit(payer.publicKey, pa, door, bytesToFelts(x)));
        const life = await conn.getLatestBlockhash('confirmed');
        tx.recentBlockhash = life.blockhash; tx.feePayer = payer.publicKey; tx.sign(payer);
        const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
        await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
        return sig;
      },
    });
  }
  const review = Number(arg('review-ms', '3000'));
  const samples: V2Sample[] = [];
  const held: string[] = [];
  for (let i = 0; i < n; i++) {
    await A.sync(); await B.sync();
    const req = await B.createRequest({ amountLamports: amount });
    const p = A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: amount });
    if (p.guard.verdict !== 'send') { held.push(`${i}: ${p.guard.verdict} crowd ${p.guard.crowd}`); continue; }
    let proofDoneAt = 0; let proveMs = 0;
    const off = A.on((e) => { if (e.kind === 'proofComputed') { proofDoneAt = performance.now(); proveMs = e.ms; } });
    const pp = await A.prepare(p);
    await new Promise((r) => setTimeout(r, review));
    const before = { r: { ...svc.meter }, w: { ...wmeter } };
    const click = performance.now();
    await A.send(pp, { waitLandingMs: 120_000 });
    const userMs = performance.now() - click;
    off();
    const wait = (svc.meter.waitMs - before.r.waitMs) + (svc.meter.paceMs - before.r.paceMs) + (wmeter.waitMs - before.w.waitMs) + (wmeter.paceMs - before.w.paceMs);
    samples.push({ flow: 'payment-internal', userMs, rpcWaitMs: Math.min(wait, userMs), count429: svc.meter.count429 - before.r.count429 + wmeter.count429 - before.w.count429, proveTotalMs: proveMs, proveAfterClickMs: Math.max(0, proofDoneAt - click) });
  }
  const lines = samples.length ? reportLines(plan, [reportFlow('payment-internal', samples)]) : [`RPC: ${plan}`, 'no sample sent'];
  for (const l of lines) console.log(l);
  if (held.length) console.log(`held by the guard: ${held.length}`);
  const out = arg('out');
  if (out) { mkdirSync(out, { recursive: true }); writeFileSync(join(out, 'v2-pay-samples.json'), JSON.stringify({ plan, samples, held }, null, 1)); }
  process.exit(0);
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });
