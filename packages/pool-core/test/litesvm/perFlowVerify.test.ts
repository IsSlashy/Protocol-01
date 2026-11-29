/**
 * privacy-2026-11 fix 8: the verify transactions of a flow on a PER-FLOW buffer (no operator buffer to lease: the
 * relayer makes its own buffer in tx A), on the real programs, with the limits of chain/cuLimits.ts. The full suite's
 * flows all lease operator buffers, so this is where a per-flow verify (no lease record to read) is measured: every
 * transaction of both flows must land under its kind's limit. P01_CU_OUT receives the rows (shim.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { createStyxWallet } from '../../src/wallet.js';
import { createProverClient, inlineBackend } from '../../src/prover/client.js';
import { handleMirror, handleRelay } from '../../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../../src/vault.js';
import { pdas, RECEIPTS, VERIFY_CU, ZK_SHIELDED } from '../../src/chain/ix.js';
import { CU_LIMITS } from '../../src/chain/cuLimits.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { w } from '../fixture.js';
import { ERA, startWorld, type World } from './world.js';

let W: World;

function wallet() {
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(W.svc.relayer, W.svc.submitter, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : await handleMirror(W.svc.mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  return createStyxWallet({
    w, storage: new MemoryStore(), media: [new MemoryMedium('usb')], mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: W.chain(), pool: { config: pdas.config(ERA).toBytes(), deployment: ZK_SHIELDED.toBytes() }, now: () => W.unix,
  });
}

async function fund(lamports: number): Promise<Keypair> {
  const k = Keypair.generate();
  await W.bridge.call('airdrop', { to: k.publicKey.toBase58(), lamports });
  return k;
}

beforeAll(async () => { W = await startWorld({ operatorBuffers: 0 }); }, 120_000);
afterAll(async () => { await W?.close(); });

describe('privacy-2026-11 fix 8: verify transactions on a per-flow buffer, under their limits (litesvm)', () => {
  it('a request payment and an exact exit, each on its own per-flow buffer: every transaction lands under its limit', async () => {
    const A = wallet();
    const B = wallet();
    await A.create(); await B.create();
    const oneTime = await fund(2_000_000_000);
    await A.deposit(1_000_000_000n, { address: oneTime.publicKey.toBase58(), sendDeposit: (door, x) => W.depositAs(oneTime, door, x) });
    for (let i = 0; i < 25; i++) {
      const k = await fund(1_000_000_000);
      await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
    }
    await W.crank();
    await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    await A.sync(); await B.sync();

    const before = W.shim.landed.length;
    const req = await B.createRequest({ amountLamports: 370_000_000n });
    const plan = A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n });
    expect(plan.guard.verdict).toBe('send');
    expect((await A.send(await A.prepare(plan), { waitLandingMs: 60_000 })).attempts).toBe(1);
    await W.crank(); await W.checkpoint(); await W.checkpoint();
    await A.sync();
    const exitPlan = A.planPayment({ to: { kind: 'address', address: Keypair.generate().publicKey.toBase58() }, amountLamports: 250_000_000n });
    expect(exitPlan.guard.verdict).toBe('send');
    expect((await A.send(await A.prepare(exitPlan, { confirmExactExit: true }), { waitLandingMs: 120_000 })).attempts).toBe(1);

    const flows = W.shim.landed.slice(before).filter((l) => l.kind !== undefined);
    // per-flow buffers: each flow's tx A made its own buffer and receipts, and no lease was taken
    expect(flows.filter((l) => l.kind!.startsWith('system.0+init_buffer')).length).toBeGreaterThanOrEqual(1);
    expect(flows.some((l) => l.kind!.startsWith('lease'))).toBe(false);
    const verify = flows.filter((l) => l.kind === 'verify_fragment' || l.kind === 'verify_phase2_part');
    expect(verify.length).toBe(2 * RECEIPTS);
    // D12: each flow aggregated its receipts once, under the aggregation's limit (checked with the others below)
    expect(flows.filter((l) => l.kind === 'aggregate_receipts').length).toBe(2);
    for (const l of flows) {
      expect(l.ok, `${l.kind} ${l.err ?? ''}`).toBe(true);
      if (l.kind! in CU_LIMITS) {
        expect(l.limit, l.kind).toBe(CU_LIMITS[l.kind!]);
        expect(l.cu, l.kind).toBeLessThanOrEqual(CU_LIMITS[l.kind!]);
      }
    }
    for (const k of ['verify_fragment', 'verify_phase2_part']) {
      const cu = verify.filter((l) => l.kind === k).map((l) => l.cu!);
      console.log(`FIX8-PERFLOW ${k}: n ${cu.length}, cu ${Math.min(...cu)} to ${Math.max(...cu)}, limit ${CU_LIMITS[k]} (was ${VERIFY_CU})`);
    }
  }, 900_000);
});
