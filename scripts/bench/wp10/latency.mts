/**
 * WP10 live v2 run on devnet, one process (wallet core + our relayer in process, the code of apps/web/app/api/v2/*):
 *   1. wallet A deposits --deposits doors of --door lamports (each a D-V19 deposit sample: send of the signed
 *      transaction to `confirmed`, the RPC-limit wait apart);
 *   2. waits for the file --crowd-done (the test crowd deposits from other wallets meanwhile, scripts/bench/wp10/crowd.mts);
 *   3. the step-6 flows once: a payment to a Styx request (immediate send; the first accepted spend is written as the
 *      first line of --deploy-md), an exact exit to --exit-to, a claim to a fresh Solana key and its redemption;
 *   4. --n measured request payments (immediate send; proving starts when the payment is fully specified, the click
 *      comes --review-ms later; reading (b) of D-V19), then --discreet discreet sends (outside the gate).
 * Output: --out (JSON, every sample and signature). Key files read by path and never printed; RPC key never printed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { args, loadKey, rpcUrl, DEVNET_GENESIS } from './common.mts';
import { reportFlow, reportLines, type V2Sample } from '../v2gate.mts';
import { createService } from '../../../packages/pool-core/src/relayer/service.ts';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { readPoolAccounts } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { pdas, vpDeposit, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { bytesToFelts } from '../../../packages/pool-core/src/felt.ts';
import { BUFFER_BYTES } from '../../../packages/pool-core/src/constants.ts';
import { decodeStatement } from '../../../packages/pool-core/src/vjs.ts';
import { decodeSubmission } from '../../../packages/pool-core/src/relayer/submission.ts';
import { createStyxWallet } from '../../../packages/pool-core/src/wallet.ts';
import { createProverClient, inlineBackend } from '../../../packages/pool-core/src/prover/client.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import type { BackupMedium, KeyValueStore } from '../../../packages/pool-core/src/vault.ts';
import { newMeter, rateAwareFetch } from '../../../packages/pool-core/src/relayer/rpc.ts';
import { assertNoSweepBack } from '../noSweepBack.mts';

const a = args();
// WP10d point 54: an exit never goes back to the bench or any of our keys (no sweep back, ever)
if (a['exit-to']) assertNoSweepBack(a['exit-to'], '--exit-to');
const url = rpcUrl(a['rpc-env']);
const plan = a.plan ?? 'Helius Developer';
const wmeter = newMeter();
const conn = new Connection(url, { commitment: 'confirmed', disableRetryOnRateLimit: true, fetch: rateAwareFetch(() => wmeter) as unknown as typeof fetch });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const payer = loadKey(a.payer);
// WP10b: --spare 1 keeps one buffer made ahead (ChainRunnerConfig.spareBuffer); every flow's stage times go to its record
let curStages: [string, number][] = [];
const svc = createService({ spareBuffer: a.spare === '1', stageCommitment: a.processed === '1' ? 'processed' : undefined, onStage: (st, ms) => { curStages.push([st, Math.round(ms)]); }, rpcUrls: [url], signer: loadKey(a['relayer-key']), era: 0n, firstSlot: Number(a['first-slot'] ?? 0), epochSlots: 750, bufferRentLamports: await conn.getMinimumBalanceForRentExemption(BUFFER_BYTES) /* the cluster's rent */, altAddress: a.alt ? new PublicKey(a.alt) : undefined, log: (l) => { if (a.verbose) console.log(`[relayer] ${l}`); } });
const w = loadV2WasmInline();
const out: Record<string, unknown> = existsSync(a.out ?? '') ? JSON.parse(readFileSync(a.out, 'utf8')) : { plan, startedAt: new Date().toISOString(), payer: payer.publicKey.toBase58(), deposits: [], spends: [], samples: [], held: [] };
out.sweeps ??= [];
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
const save = () => { if (a.out) writeFileSync(a.out, JSON.stringify(out, big, 1)); };
const push = (k: string, v: unknown) => { (out[k] as unknown[]).push(v); save(); };
// test vaults on disk (devnet only, outside the repository, --vault-dir): a crash or a restart keeps the notes
const vdir = a['vault-dir'];
if (!vdir) throw new Error('--vault-dir <dir outside the repository> is required');
mkdirSync(vdir, { recursive: true });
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
// --verbose: the window each submission names against the cluster's confirmed slot (the 'stale' refusals of run-live-3a)
async function logWindow(b: Uint8Array) {
  try {
    const st = decodeStatement(decodeSubmission(b).statement);
    console.log(`[wallet] submit t_lo=${st.tLo} t_hi=${st.tHi} pk=${st.pk.some((x) => x !== 0) ? 'set' : 'zero'} slot=${await conn.getSlot('confirmed')}`);
  } catch (e) { console.log(`[wallet] submit (undecoded: ${(e as Error).message.slice(0, 80)})`); }
}
const mk = (medium: string) => createStyxWallet({
  w, storage: new FileStore(join(vdir, `${medium}.store.json`)), media: [new FileMedium(medium, join(vdir, `${medium}.backup.bin`))], mirror: svc.mirror,
  relayer: { submitter: async () => svc.submitter, submit: async (b) => { if (a.verbose) await logWindow(b); return svc.relayer.submit('wp10', b); } },
  prover: createProverClient(inlineBackend(w)), chain: connectionPoolChain(conn, 0n), pool: { config: pdas.config(0n).toBytes(), deployment: ZK_SHIELDED.toBytes() },
});
const A = mk('wp10-a'); const B = mk('wp10-b');
const resumed = existsSync(join(vdir, 'wp10-a.store.json'));
if (resumed) { await A.unlock(); await B.unlock(); } else { await A.create(); await B.create(); }

// 1. deposits, each a D-V19 deposit sample
const signer = {
  address: payer.publicKey.toBase58(),
  async sendDeposit(door: bigint, x: Uint8Array) {
    const pa = await readPoolAccounts(conn, 0n);
    const tx = new Transaction().add(...vpDeposit(payer.publicKey, pa, door, bytesToFelts(x)));
    const life = await conn.getLatestBlockhash('confirmed');
    tx.recentBlockhash = life.blockhash; tx.feePayer = payer.publicKey;
    const s0 = performance.now(); tx.sign(payer); const signingMs = performance.now() - s0;
    const before = { ...wmeter };
    const t0 = performance.now();
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    await conn.confirmTransaction({ signature: sig, ...life }, 'confirmed');
    const userMs = performance.now() - t0;
    const sample: V2Sample = { flow: 'deposit', userMs, rpcWaitMs: Math.min(userMs, wmeter.waitMs - before.waitMs + wmeter.paceMs - before.paceMs), count429: wmeter.count429 - before.count429, signingMs };
    push('samples', sample);
    push('deposits', { sig, door, userMs: Math.round(userMs), at: new Date().toISOString() });
    return sig;
  },
};
const nDep = Number(a.deposits ?? 0);
// the backup is read back after every write, as the app does (X14): a wallet with unbacked value blocks new notes
const backed = async () => { await A.vault().restoreTest(); await B.vault().restoreTest(); };
for (let i = 0; i < nDep; i++) { await A.deposit(BigInt(a.door ?? '200000000'), signer); await A.vault().restoreTest(); }
console.log(`deposits done: ${nDep} at ${new Date().toISOString()}`);

// 2. the test crowd deposits from other wallets meanwhile
if (a['crowd-done']) { while (!existsSync(a['crowd-done'])) await new Promise((r) => setTimeout(r, 5000)); }

async function findVjs(nf1: string): Promise<{ sig: string; cu: number | null } | null> {
  for (let i = 0; i < 12; i++) {
    const list = await conn.getSignaturesForAddress(pdas.acc(0n), { limit: 20 }, 'confirmed');
    for (const it of list) {
      const t = await conn.getTransaction(it.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      const ev = (t?.meta?.logMessages ?? []).filter((l) => l.startsWith('Program data: ')).map((l) => Buffer.from(l.slice(14).split(' ')[0], 'base64'));
      if (ev.some((e) => e.subarray(0, 7).toString() === 'P1V2VJS' && e.subarray(11, 43).toString('hex') === nf1)) return { sig: it.signature, cu: t?.meta?.computeUnitsConsumed ?? null };
    }
    await new Promise((res) => setTimeout(res, 2000));
  }
  return null;
}
const claimKey = Keypair.generate();
const edSigner = (k: Keypair) => {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.slice(0, 32))]), format: 'der', type: 'pkcs8' });
  return { publicKey: k.publicKey.toBase58(), signMessage: async (m: Uint8Array) => new Uint8Array(edSign(null, Buffer.from(m), key)) };
};

type Kind = 'request' | 'exit' | 'claim';
async function spend(kind: Kind, amount: bigint, o: { measure?: boolean; mode?: 'immediate' | 'discreet' } = {}): Promise<Record<string, unknown> | null> {
  for (let tries = 0; ; tries++) {
    // A again after B: B's first sync of a cold in-process mirror can take minutes, and A's newest checkpoint with it
    await A.sync(); await B.sync(); await A.sync(); await backed();
    const to = kind === 'request' ? { kind: 'request' as const, text: (await B.createRequest({ amountLamports: amount })).text }
      : kind === 'claim' ? { kind: 'claim' as const, pkB: claimKey.publicKey.toBase58() } : { kind: 'address' as const, address: a['exit-to'] };
    const p = A.planPayment({ to, amountLamports: amount });
    const verdict = p.guard.verdict;
    if (verdict !== 'send' && !(o.mode === 'discreet' && verdict === 'discreet')) {
      const why = (p.guard.reasons ?? []).filter((r: { blocking?: boolean }) => r.blocking).map((r: { code: string; detail?: string }) => `${r.code}: ${r.detail ?? ''}`);
      if (tries < 40 && why.every((s: string) => s.startsWith('maturity') || s.startsWith('crowd') || s.startsWith('timing'))) { await new Promise((r) => setTimeout(r, 15_000)); continue; }
      push('held', { kind, amount, verdict, crowd: p.guard.crowd, why, at: new Date().toISOString() });
      return null;
    }
    let proveMs = 0; let proofDoneAt = 0;
    const off = A.on((e) => { if (e.kind === 'proofComputed') { proofDoneAt = performance.now(); proveMs = e.ms; } });
    const pp = await A.prepare(p);
    await new Promise((r) => setTimeout(r, Number(a['review-ms'] ?? 3000)));
    const before = { r: { ...svc.meter }, w: { ...wmeter } };
    if (a.spare === '1') await svc.warm();
    curStages = [];
    const click = performance.now();
    const r = await A.send(pp, { mode: o.mode ?? 'immediate', waitLandingMs: o.mode === 'discreet' ? 1_500_000 : 180_000 });
    const userMs = performance.now() - click;
    off();
    const wait = (svc.meter.waitMs - before.r.waitMs) + (svc.meter.paceMs - before.r.paceMs) + (wmeter.waitMs - before.w.waitMs) + (wmeter.paceMs - before.w.paceMs);
    const nf1 = Buffer.from(r.nf1).toString('hex');
    const found = await findVjs(nf1);
    const rec = { kind, mode: o.mode ?? 'immediate', amount, crowd: p.guard.crowd, userMs: Math.round(userMs), rpcWaitMs: Math.round(Math.min(wait, userMs)), count429: svc.meter.count429 - before.r.count429 + wmeter.count429 - before.w.count429, proveTotalMs: proveMs, proveAfterClickMs: Math.round(Math.max(0, proofDoneAt - click)), stages: curStages, spare: a.spare === '1', processed: a.processed === '1', slot: r.slot, nf1, sig: found?.sig, cu: found?.cu, at: new Date().toISOString() };
    push('spends', rec);
    if (o.measure) push('samples', { flow: o.mode === 'discreet' ? 'payment-discreet' : kind === 'exit' ? 'payment-exit' : 'payment-internal', userMs, rpcWaitMs: Math.min(wait, userMs), count429: rec.count429, proveTotalMs: proveMs, proveAfterClickMs: rec.proveAfterClickMs } as V2Sample);
    if (a['deploy-md'] && rec.sig) {
      const body = existsSync(a['deploy-md']) ? readFileSync(a['deploy-md'], 'utf8') : '';
      if (!body.startsWith('FIRST_V2_SPEND')) writeFileSync(a['deploy-md'], `FIRST_V2_SPEND ${rec.sig} ${rec.at}\n` + body);
    }
    console.log(JSON.stringify(rec, big));
    if (kind === 'claim' && r.claimLink) {
      await new Promise((res) => setTimeout(res, 2000));
      for (let t = 0; t < 40; t++) {
        try {
          await B.sync(); await backed();
          const c0 = performance.now();
          const cr = await B.claim(r.claimLink, edSigner(claimKey), { waitLandingMs: 180_000 });
          const cnf = Buffer.from(cr.nf1).toString('hex');
          const cf = await findVjs(cnf);
          const crec = { kind: 'claim-redeem', userMs: Math.round(performance.now() - c0), slot: cr.slot, nf1: cnf, sig: cf?.sig, cu: cf?.cu, at: new Date().toISOString() };
          push('spends', crec); console.log(JSON.stringify(crec, big));
          break;
        } catch (e) { if (a.verbose) console.log(`[claim-redeem] try ${t}: ${(e as Error).message.slice(0, 200)}`); if (t === 39) push('held', { kind: 'claim-redeem', err: (e as Error).message.slice(0, 300) }); await new Promise((res) => setTimeout(res, 15_000)); }
      }
    }
    return rec;
  }
}

// 3. the step-6 flows once
for (const [kind, amt] of [['request', a.pay ?? '120000000'], ['exit', a.exit ?? '100000000'], ['claim', a.claim ?? '50000000']] as [Kind, string][]) {
  if ((a.skip ?? '').split(',').includes(kind)) continue;
  try { await spend(kind, BigInt(amt)); } catch (e) { push('held', { kind, err: (e as Error).message.slice(0, 400) }); console.error(`${kind}: ${(e as Error).message.slice(0, 300)}`); }
}
// 4. measured payments, then discreet sends
const n = Number(a.n ?? 0);
for (let i = 0; i < n; i++) {
  try { await spend('request', BigInt(a.pay ?? '120000000'), { measure: true }); } catch (e) { push('held', { kind: 'measured', i, err: (e as Error).message.slice(0, 300) }); }
}
for (let i = 0; i < Number(a.discreet ?? 0); i++) {
  try { await spend('request', BigInt(a.pay ?? '120000000'), { measure: true, mode: 'discreet' }); } catch (e) { push('held', { kind: 'discreet', i, err: (e as Error).message.slice(0, 300) }); }
}
// 5. fallback runbook (founder point 18): with --runbook, wait for --paused-file (the pool paused by pause.mts), check
// that an exit of funds already in v2 still lands while paused, then write --exit-done
if (a.runbook) {
  while (!existsSync(a['paused-file'])) await new Promise((r) => setTimeout(r, 3000));
  try { const r = await spend('exit', BigInt(a.exit ?? '100000000')); out.runbookExit = r; } catch (e) { out.runbookExit = { err: (e as Error).message.slice(0, 300) }; }
  save();
  writeFileSync(a['exit-done'], JSON.stringify(out.runbookExit, big));
}
// 6. sweep (step 10): every ready note of A and B leaves by exact exits to --exit-to, largest first, until none is left
if (a.sweep) {
  for (const [name, wal] of [['A', A], ['B', B]] as const) {
    for (let k = 0; k < 80; k++) {
      await wal.sync(); await backed();
      const bal = wal.balance();
      const ready = bal.v2.ready;
      const P = wal.poolParams();
      const grid = 100_000n;
      const amt = ((ready - P.F) / grid) * grid;
      if (ready <= P.F + P.V_exit) { if (bal.v2.maturing.length) { await new Promise((r) => setTimeout(r, 20_000)); continue; } break; }
      // one VJS spends at most two notes: try the whole ready balance, then halve on the 0.0001 SOL grid until one VJS covers it
      let p: ReturnType<typeof wal.planPayment> | null = null;
      for (let try_ = amt > 9_990_000_000n ? 9_990_000_000n : amt; try_ >= P.V_exit; try_ = ((try_ / 2n) / grid) * grid) {
        try { p = wal.planPayment({ to: { kind: 'address', address: a['exit-to'] }, amountLamports: try_ }); break; } catch { /* not coverable by one VJS */ }
      }
      if (!p) { push('held', { kind: `sweep-${name}`, why: 'no single-VJS exit covers the ready notes', ready, at: new Date().toISOString() }); break; }
      if (p.guard.verdict !== 'send') {
        // a sweep of our own test funds to our own bench key: the guard's verdict is recorded and the user override path is not used
        push('held', { kind: `sweep-${name}`, verdict: p.guard.verdict, ready, at: new Date().toISOString() }); break;
      }
      try {
        const pp = await wal.prepare(p);
        const r = await wal.send(pp, { waitLandingMs: 180_000 });
        const f = await findVjs(Buffer.from(r.nf1).toString('hex'));
        push('sweeps', { wallet: name, amount: (p as { amountLamports?: bigint }).amountLamports, sig: f?.sig, cu: f?.cu, at: new Date().toISOString() });
      } catch (e) { push('held', { kind: `sweep-${name}`, err: (e as Error).message.slice(0, 300) }); await new Promise((r) => setTimeout(r, 20_000)); }
    }
  }
}
const flows = (['deposit', 'payment-internal', 'payment-discreet'] as const).filter((f) => (out.samples as V2Sample[]).some((s) => s.flow === f));
out.report = reportLines(plan, flows.map((f) => reportFlow(f, out.samples as V2Sample[])));
out.endedAt = new Date().toISOString();
save();
try { await svc.closeSpare(); } catch (e) { console.error(`closeSpare: ${(e as Error).message.slice(0, 200)}`); }
for (const l of out.report as string[]) console.log(l);
process.exit(0);
