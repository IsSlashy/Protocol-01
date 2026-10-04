/**
 * The latency of each stage of the real journey, locally (integration, WP9): the real zk_shielded and verifier v2
 * .so files on litesvm, the real v2 wasm prover (inline, in process), our relayer and mirror behind their handlers.
 * No network: these are local figures, not the WP10 devnet gate. N = 12 journeys; median and worst per stage.
 * P01_LATENCY_OUT: a file the summary is appended to.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendFileSync } from 'node:fs';
import { Keypair } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../../src/prover/client.js';
import { createStyxWallet, type StyxEvent } from '../../src/wallet.js';
import { handleMigrate, handleMirror, handleRelay } from '../../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../../src/vault.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { w } from '../fixture.js';
import { startWorld, ERA, type World } from './world.js';

let W: World;
const N = 12;

function wallet() {
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(W.svc.relayer, W.svc.submitter, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : u.pathname === '/api/v2/migrate'
        ? await handleMigrate(W.svc.relayer, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
        : await handleMirror(W.svc.mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  const events: StyxEvent[] = [];
  const wal = createStyxWallet({
    w, storage: new MemoryStore(), media: [new MemoryMedium('usb')], mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: W.chain(), pool: { config: pdas.config(ERA).toBytes(), deployment: ZK_SHIELDED.toBytes() }, now: () => W.unix,
  });
  wal.on((e) => events.push(e));
  return { wal, events };
}

async function fund(lamports: number): Promise<Keypair> {
  const k = Keypair.generate();
  await W.bridge.call('airdrop', { to: k.publicKey.toBase58(), lamports });
  return k;
}

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const med = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  return { median: Math.round(med), worst: Math.round(s[s.length - 1]), n: s.length };
};

beforeAll(async () => { W = await startWorld(); }, 120_000);
afterAll(async () => { await W?.close(); });

describe('latency of the real journey, locally (litesvm, real programs, real prover)', () => {
  it(`${N} journeys: deposit, sync, plan, proof, send to landing, payee sync`, async () => {
    const t: Record<string, number[]> = { deposit: [], sync: [], plan: [], proof: [], sendToLanding: [], payeeSync: [], afterClick: [] };
    const A = wallet(); const B = wallet();
    await A.wal.create(); await B.wal.create();
    for (let i = 0; i < 25; i++) {
      const k = await fund(1_000_000_000);
      await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
    }
    for (let run = 0; run < N; run++) {
      const oneTime = await fund(2_000_000_000);
      let t0 = performance.now();
      await A.wal.deposit(1_000_000_000n, { address: oneTime.publicKey.toBase58(), sendDeposit: (door, x) => W.depositAs(oneTime, door, x) });
      t.deposit.push(performance.now() - t0);
      await A.wal.vault().restoreTest(); // the backup read back (X14), as the app does after a write
      // the crowd that enters after this deposit: the guard needs the threshold (20 distinct depositing addresses) since it
      for (let i = 0; i < 21; i++) {
        const k = await fund(1_000_000_000);
        await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
      }
      await W.crank();
      await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
      t0 = performance.now();
      await A.wal.sync();
      t.sync.push(performance.now() - t0);
      await A.wal.vault().restoreTest(); // the backup read back after the sync wrote the landing (X14)
      const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
      t0 = performance.now();
      const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n });
      t.plan.push(performance.now() - t0);
      expect(plan.route.route).toBe('v2');
      expect(plan.guard.verdict).toBe('send');
      const proved = new Promise<number>((ok) => { const off = A.wal.on((e) => { if (e.kind === 'proofComputed' && e.planId === plan.id) { off(); ok(e.ms); } }); });
      const pp = await A.wal.prepare(plan);
      const proofMs = await proved;
      t.proof.push(proofMs);
      // the click comes after the proof (reading (b): proving starts once the payment is fully specified)
      t0 = performance.now();
      const res = await A.wal.send(pp, { waitLandingMs: 120_000 });
      const click = performance.now() - t0;
      t.sendToLanding.push(click);
      t.afterClick.push(click);
      expect(res.attempts).toBe(1);
      await W.crank(); await W.checkpoint();
      t0 = performance.now();
      await B.wal.sync();
      t.payeeSync.push(performance.now() - t0);
      await B.wal.vault().restoreTest(); // the payee reads its backup back too, as the app does (X14)
    }
    expect(B.wal.balance().v2.lamports).toBe(BigInt(N) * 370_000_000n);
    const lines = Object.entries(t).map(([k, xs]) => { const s = stats(xs); return `${k}: median ${s.median} ms, worst ${s.worst} ms (N=${s.n})`; });
    const out = `[latency ${new Date().toISOString()}] litesvm in process, no network; ${lines.join('; ')}`;
    console.log(out);
    if (process.env.P01_LATENCY_OUT) appendFileSync(process.env.P01_LATENCY_OUT, out + '\n');
  }, 3_600_000);
});
