/**
 * WP10f item 4 (forensics pass 2, section 5): two live redemptions used 239,424 and 239,426 CU against 239,380 to
 * 239,413 for four payments and links. Measured here on the real programs (litesvm), n >= 20 of each: immediate
 * request payments, link payments and their redemptions. The pool transaction of each (the one naming zk_shielded,
 * vp_vjs + finalize) is read from the landed logs: the outer zk_shielded consumption. The bands must overlap.
 * Writes the per-transaction rows to P01_WP10F_CU_OUT when set (scripts/bench/wp10f/litesvm-cu.sh).
 * Measured 2026-10-07 on the WP10d gate deploy builds, three runs of n = 20 each (logs/v2f-wp10f c04, c05, c06):
 * payments 227,897 to 239,230 CU, links 227,922 to 239,227, redemptions 227,976 to 239,206. Every kind spans the same
 * two bands (about 228,000 and about 239,000): the redemption CU is not a tell, and no program change was made.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { Keypair } from '@solana/web3.js';
import { createStyxWallet } from '../../src/wallet.js';
import { createProverClient, inlineBackend } from '../../src/prover/client.js';
import { handleMirror, handleRelay } from '../../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../../src/vault.js';
import { pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { w } from '../fixture.js';
import { ERA, startWorld, type World } from './world.js';

let W: World;
const SOL = 1_000_000_000n;
const N = Number(process.env.P01_WP10F_CU_N ?? 20);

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
const blind = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));

/** the outer zk_shielded consumption of the last pool transaction landed since `from` */
function poolCu(from: number): { cu: number; sig: string } {
  const tx = W.shim.landed.slice(from).filter((l) => l.ok && l.keys.includes(ZK_SHIELDED.toBase58())).at(-1);
  if (!tx) throw new Error('no pool transaction landed');
  const zk = ZK_SHIELDED.toBase58();
  const lines = tx.logs.filter((x) => x.startsWith(`Program ${zk} consumed `));
  const cu = Number(/consumed (\d+) of/.exec(lines.at(-1) ?? '')?.[1]);
  if (!Number.isFinite(cu)) throw new Error('no consumption line');
  return { cu, sig: tx.sig };
}

beforeAll(async () => { W = await startWorld({ alt: true, claims: true }); }, 120_000);
afterAll(async () => { await W?.close(); });

describe('WP10f item 4: redemption CU against payment CU on the real programs', () => {
  it(`n = ${N} of each: request payments, link payments and their redemptions; the CU bands overlap`, async () => {
    const A = wallet(); const B = wallet(); const H = wallet();
    await A.create(); await B.create(); await H.create();
    // A's money: several 5 SOL doors, each from its own one-time address
    for (let i = 0; i < 4; i++) {
      const k = await fund(6_000_000_000);
      await A.deposit(5n * SOL, { address: k.publicKey.toBase58(), sendDeposit: (door, x) => W.depositAs(k, door, x) });
      await A.vault().restoreTest();
    }
    // a crowd after A (point 82: a send never waits for it; it keeps the pool's shape like the live runs)
    for (let i = 0; i < 61; i++) { await W.warp(8); await W.depositAs(await fund(1_000_000_000), 500_000_000n, blind()); }
    await W.crank();
    await W.checkpoint(); await W.checkpoint(); await W.checkpoint();
    await A.sync(); await B.sync(); await H.sync();
    await A.vault().restoreTest();
    const rows: { kind: 'payment' | 'link' | 'redemption'; cu: number; sig: string; amount: string; order: number }[] = [];
    const amountOf = () => 10_000_000n + (BigInt(randomBytes(platformCsprng, 2)[0]) * 1_000_000n);
    const step = async () => {
      await W.crank(); await W.checkpoint();
      await A.sync(); await B.sync(); await H.sync();
      await A.vault().restoreTest(); await B.vault().restoreTest(); await H.vault().restoreTest();
    };
    // interleaved in time (a payment, a link, the redemption of the previous link), so that the pool's growth over
    // the run weighs on every kind alike
    let pending: string | null = null;
    for (let i = 0; i <= N; i++) {
      if (i < N) for (const kind of ['payment', 'link'] as const) {
        const amount = amountOf();
        const to = kind === 'payment' ? { kind: 'request' as const, text: (await B.createRequest({ amountLamports: amount })).text } : { kind: 'claim' as const };
        const plan = A.planPayment({ to, amountLamports: amount });
        expect(plan.guard.verdict).toBe('send');
        const from = W.shim.landed.length;
        const res = await A.send(await A.prepare(plan), { waitLandingMs: 120_000 });
        rows.push({ kind, ...poolCu(from), amount: amount.toString(), order: rows.length });
        await step();
        if (kind === 'link') {
          if (pending) {
            const f2 = W.shim.landed.length;
            await H.claim(pending, { waitLandingMs: 120_000 });
            rows.push({ kind: 'redemption', ...poolCu(f2), amount: '', order: rows.length });
            await step();
          }
          pending = res.claimLink!;
        }
      }
      if (i === N && pending) {
        await W.checkpoint(); await H.sync();
        const f2 = W.shim.landed.length;
        await H.claim(pending, { waitLandingMs: 120_000 });
        rows.push({ kind: 'redemption', ...poolCu(f2), amount: '', order: rows.length });
      }
    }
    const band = (k: string) => { const xs = rows.filter((r) => r.kind === k).map((r) => r.cu); return { n: xs.length, min: Math.min(...xs), max: Math.max(...xs), mean: xs.reduce((a, b) => a + b, 0) / xs.length }; };
    const out = { payment: band('payment'), link: band('link'), redemption: band('redemption'), rows };
    console.log(`[wp10f-cu] ${JSON.stringify({ payment: out.payment, link: out.link, redemption: out.redemption })}`);
    if (process.env.P01_WP10F_CU_OUT) writeFileSync(process.env.P01_WP10F_CU_OUT, JSON.stringify(out, null, 1));
    expect(out.payment.n).toBeGreaterThanOrEqual(N);
    expect(out.redemption.n).toBeGreaterThanOrEqual(N);
    const pay = { min: Math.min(out.payment.min, out.link.min), max: Math.max(out.payment.max, out.link.max) };
    // the bands overlap: the redemptions are not above (or below) every payment
    expect(out.redemption.min).toBeLessThanOrEqual(pay.max);
    expect(out.redemption.max).toBeGreaterThanOrEqual(pay.min);
  }, 3_600_000);
});
