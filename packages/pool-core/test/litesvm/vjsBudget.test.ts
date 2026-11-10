/**
 * run2 lane relayer, task 4 (2026-11-09; ops-2 finding 5) on the real programs (litesvm): a vp_config_apply of
 * P_CULIM and P_CUPRICE in the middle of a run. vp_vjs requires exactly the config's budget (value_pool/ix.rs
 * compute_budget, 9133 otherwise); the relayer reads it from the config (chain/ix.ts VjsBudget, relayer/runner.ts).
 *
 * Three payments on one relayer process, P_DELAY 1 s in this era so the change applies within the test:
 * 1. before any change: the pool transaction names 1,400,000 and no price (the launch values);
 * 2. the change is proposed, then applied by the test at the moment the relayer sends the second pool transaction,
 *    after its budget read: that transaction fails with 9133 (it names the old budget), the runner reads the config
 *    again and sends it once more with the new budget, and the payment lands;
 * 3. after the change: the pool transaction names the new budget at once, no failure.
 * Every landed pool transaction names the budget the config held when it landed, the same for every flow.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ComputeBudgetProgram } from '@solana/web3.js';
import { disc, pdas, ZK_SHIELDED } from '../../src/chain/ix.js';
import { readConfigParams, vpConfigApply, vpConfigPropose } from '../../src/chain/admin.js';
import { parseConfig } from '../../src/relayer/chainView.js';
import { decodeSubmission } from '../../src/relayer/submission.js';
import { jobIdOf } from '../../src/relayer/index.js';
import { handleRelay } from '../../src/server/handlers.js';
import type { RpcLike } from '../../src/relayer/runner.js';
import type { Service } from '../../src/relayer/service.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { ERA, startWorld, type World } from './world.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';

let W: World;
const log = (s: string) => console.log(`[vjsBudget] ${s}`);
const until = async (f: () => boolean | Promise<boolean>, ms = 10_000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 25)); } };
const jobOf = (body: Uint8Array) => jobIdOf(decodeSubmission(body).statement);
const rk = () => W.relayerKey.publicKey.toBase58();
const BUDGET = ComputeBudgetProgram.programId.toBase58();
/** the compute budget a landed transaction named: its limit and its price (0 when it names none) */
function budgetOf(l: { ixs?: { p: string; d: string }[] }): { limit: number | null; price: bigint } {
  let limit: number | null = null; let price = 0n;
  for (const ix of l.ixs ?? []) {
    if (ix.p !== BUDGET) continue;
    const d = Buffer.from(ix.d, 'base64');
    if (d[0] === 2) limit = d.readUInt32LE(1);
    if (d[0] === 3) price = d.readBigUInt64LE(1);
  }
  return { limit, price };
}
const vjsDisc = Buffer.from(disc('vp_vjs'));
const isVjsTx = (l: { ixs?: { p: string; d: string }[] }) => (l.ixs ?? []).some((ix) => ix.p === ZK_SHIELDED.toBase58() && Buffer.from(ix.d, 'base64').subarray(0, 8).equals(vjsDisc));

async function crowd(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const k = await fund(W, 1_000_000_000);
    await W.depositAs(k, 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));
  }
}
async function settle(): Promise<void> { await crowd(25); await W.crank(); await W.checkpoint(); await W.checkpoint(); await W.checkpoint(); }

/** one payment of `amount` to a fresh receiver, relayed by `S`; resolves once the relayer is idle */
async function pay(S: Service, amount: bigint, ip: string) {
  const bodies: Uint8Array[] = [];
  const A = await walletWithNote(W, 1_000_000_000n, { svc: () => S, onRelay: (b) => { bodies.push(b); return false; } });
  const B = makeWallet(W); await B.create();
  await settle(); await A.sync();
  const req = await B.createRequest({ amountLamports: amount });
  const pp = await A.prepare(A.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: amount }));
  void A.send(pp, { waitLandingMs: 100 }).catch(() => {});
  await until(() => bodies.length > 0);
  const from = W.shim.landed.length;
  await handleRelay(S.relayer, S.submitter, { method: 'POST', ip, body: bodies[0] });
  await S.relayer.idle();
  return { body: bodies[0], B, txs: W.shim.landed.slice(from).filter((l) => l.keys[0] === rk()) };
}

beforeAll(async () => {
  // claims on (review 2026-11-09): the second test claims a link after the config holds a price
  W = await startWorld({ delay: 1n, claims: true });
  await crowd(20);
}, 300_000);
afterAll(async () => { await W?.close(); });

describe('task 4: P_CULIM and P_CUPRICE read from the config (litesvm, real programs)', () => {
  it('a vp_config_apply of the pool transaction budget in the middle of a run: one refused pool transaction at the switch, then the new values for every flow', async () => {
    const cfg = async () => (await W.bridge.get(pdas.config(ERA)))!.data;
    // the hook applies a proposed change just before the relayer's next pool transaction reaches the chain
    let applyAtVjs: (() => Promise<void>) | null = null;
    const hook = (r: RpcLike): RpcLike => ({
      name: r.name,
      sendRaw: async (tx) => {
        if (applyAtVjs && Buffer.from(tx).indexOf(vjsDisc) >= 0) { const f = applyAtVjs; applyAtVjs = null; await f(); }
        return r.sendRaw(tx);
      },
      confirmed: (s, l) => r.confirmed(s, l), status: r.status ? (s) => r.status!(s) : undefined, latestBlockhash: () => r.latestBlockhash(),
    });
    const S = W.newService({ wrapRpc: hook, reapEveryMs: 0 });
    expect(parseConfig(await cfg()).vjsBudget).toEqual({ cuLimit: 1_400_000, cuPrice: 0n });

    // 1. before any change
    const p1 = await pay(S, 100_000_000n, '203.0.113.21');
    expect(S.relayer.status(jobOf(p1.body)).state).toBe('landed');
    const v1 = p1.txs.filter(isVjsTx);
    expect(v1.map((l) => [l.ok, budgetOf(l)])).toEqual([[true, { limit: 1_400_000, price: 0n }]]);

    // 2. the change: proposed now, applied by the hook at the relayer's next pool transaction (P_DELAY 1 s)
    const NEW = { cuLimit: 600_000, cuPrice: 2n };
    const live = readConfigParams(await cfg());
    const params = live.params.slice();
    params[17] = BigInt(NEW.cuLimit); params[18] = NEW.cuPrice;
    await W.must([vpConfigPropose(W.operator.publicKey, ERA, params, live.treasuryShare, live.depositFeeBps)], 'vp_config_propose');
    applyAtVjs = async () => {
      W.unix += 2;
      await W.bridge.call('clock_set', { slot: W.slot, unix: W.unix });
      await W.must([vpConfigApply(W.operator.publicKey, ERA)], 'vp_config_apply');
      log('applied: P_CULIM 600,000, P_CUPRICE 2');
    };
    const p2 = await pay(S, 110_000_000n, '203.0.113.22');
    expect(applyAtVjs).toBeNull();
    expect(parseConfig(await cfg()).vjsBudget).toEqual(NEW);
    expect(S.relayer.status(jobOf(p2.body)).state).toBe('landed');
    const v2 = p2.txs.filter(isVjsTx);
    expect(v2.map((l) => [l.ok, budgetOf(l)])).toEqual([[false, { limit: 1_400_000, price: 0n }], [true, { limit: 600_000, price: 2n }]]);
    expect(v2[0].err).toMatch(/Custom\(9133\)/);
    expect(W.relayerLog.some((x) => /pool: compute budget now 600000 CU at 2 micro-lamports/.test(x))).toBe(true);

    // 3. after the change: the new values at once, no refused transaction
    const p3 = await pay(S, 120_000_000n, '203.0.113.23');
    expect(S.relayer.status(jobOf(p3.body)).state).toBe('landed');
    const v3 = p3.txs.filter(isVjsTx);
    expect(v3.map((l) => [l.ok, budgetOf(l)])).toEqual([[true, { limit: 600_000, price: 2n }]]);
    // the flows' other transactions did not fail
    expect(p1.txs.filter((l) => !l.ok).length + p3.txs.filter((l) => !l.ok).length).toBe(0);
    expect(p2.txs.filter((l) => !l.ok).length).toBe(1);
    // each payee holds its payment
    await W.crank(); await W.checkpoint();
    for (const [p, v] of [[p1, 100_000_000n], [p2, 110_000_000n], [p3, 120_000_000n]] as const) { await p.B.sync(); expect(p.B.balance().v2.lamports).toBe(v); }
    for (const l of [...v1, ...v2, ...v3].filter((x) => x.ok)) expect(l.cu ?? 0).toBeLessThanOrEqual(budgetOf(l).limit ?? 0);
    log(`pool transactions: ${[...v1, ...v2, ...v3].map((l) => `${l.ok ? 'ok' : 'refused'} ${budgetOf(l).limit}/${budgetOf(l).price} ${l.cu} CU`).join(', ')}`);
    S.stop();
  }, 900_000);

  // Review 2026-11-09: a claim's pool transaction carries the Ed25519 precompile instruction between the limit and the
  // price ([limit, Ed25519, price, vp_vjs], runner.ts poolIxs); no test sent one with a price above 0. The config
  // holds 600,000 CU at 2 micro-lamports from the first test.
  it('a claim after the change: its pool transaction names the limit, the precompile, the price and vp_vjs, lands, and fits the packet', async () => {
    const cfg = async () => (await W.bridge.get(pdas.config(ERA)))!.data;
    expect(parseConfig(await cfg()).vjsBudget).toEqual({ cuLimit: 600_000, cuPrice: 2n });
    const S = W.newService({ reapEveryMs: 0 });
    const A = await walletWithNote(W, 1_000_000_000n, { svc: () => S });
    const B = makeWallet(W, { svc: () => S }); await B.create();
    await A.vault().restoreTest();
    await settle(); await A.sync(); await B.sync();
    await A.vault().restoreTest();
    const plan = A.planPayment({ to: { kind: 'claim' }, amountLamports: 250_000_000n });
    const sent = await A.send(await A.prepare(plan), { waitLandingMs: 120_000 });
    expect(sent.claimLink).toMatch(/^styx-claim:/);
    await W.crank(); await W.checkpoint(); await W.checkpoint();
    await A.sync(); await B.sync();
    const from = W.shim.landed.length;
    const c = await B.claim(sent.claimLink!, { waitLandingMs: 60_000 });
    expect(c.attempts).toBe(1);
    const ED = 'Ed25519SigVerify111111111111111111111111111';
    const pool = W.shim.landed.slice(from).filter((l) => l.keys[0] === rk() && isVjsTx(l));
    expect(pool.length).toBe(1);
    const tx = pool[0];
    expect(tx.ok).toBe(true);
    expect(budgetOf(tx)).toEqual({ limit: 600_000, price: 2n });
    // the order the runner sends: the limit, the precompile, the price, vp_vjs
    const order = (tx.ixs ?? []).map((ix) => (ix.p === BUDGET ? `budget.${Buffer.from(ix.d, 'base64')[0]}` : ix.p === ED ? 'ed25519' : ix.p === ZK_SHIELDED.toBase58() ? 'vp_vjs' : 'other'));
    expect(order).toEqual(['budget.2', 'ed25519', 'budget.3', 'vp_vjs']);
    expect(tx.bytes ?? 0).toBeGreaterThan(0);
    expect(tx.bytes ?? 0).toBeLessThanOrEqual(1_232);
    expect(tx.cu ?? 0).toBeLessThanOrEqual(600_000);
    log(`claim with a price: ${tx.bytes} bytes of 1,232, ${tx.cu} CU of 600,000, instructions ${order.join(', ')}`);
    await W.crank(); await W.checkpoint();
    await B.sync();
    expect(B.balance().v2.lamports).toBe(250_000_000n - plan.fee);
    S.stop();
  }, 900_000);
});
