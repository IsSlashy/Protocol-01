/**
 * framedesign-2026-10-20 (the owner saw "the payment could not be built" in the Loofta frame: PlanError 'relation'):
 * the frame's whole path with real proofs. The user's own balance (the funding tab) deposits, chained or not, and pays
 * the partner balance's open request; the partner balance (the frame) is opened again as a new frame would be, and pays
 * claim links: after an amount change (a prepared proof dropped, another made), and again from its change.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createRelayer } from '../src/relayer/index.js';
import { handleMirror, handleRelay, handleStatus } from '../src/server/handlers.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryStore } from '../src/vault.js';
import { crowd } from './world.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { DEFAULT_POOL_PARAMS, PROFILE_V48 } from '../src/constants.js';
import { localKeyFromSignature, openPrivateBalance } from '../src/easy.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();
const KEY_A = localKeyFromSignature(new Uint8Array(64).fill(1), 'WalletA');
const KEY_B = localKeyFromSignature(new Uint8Array(64).fill(2), 'WalletB');
const P = { ...DEFAULT_POOL_PARAMS, depositFeeBps: 100n };

function setting() {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V48),
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), sleep: async () => {}, relayerKey: new PublicKey(SUBMITTER), log: () => {},
    claimOk: (s) => claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, sim.deployment, SUBMITTER, PROFILE_V48)),
  });
  const mirror = sim.mirror();
  const fetchFn: FetchLike = async (url, init) => {
    const u = new URL(url);
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(relayer, SUBMITTER, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : u.pathname === '/api/v2/status'
        ? handleStatus(relayer, u.searchParams)
        : await handleMirror(mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  const clock = { t: sim.unixTs };
  const deps = {
    w, mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: { ...sim.chain(), params: async () => P },
    pool: { config: sim.config, deployment: sim.deployment }, now: () => clock.t,
  };
  const depositor = () => {
    const a = new PublicKey(randomBytes(platformCsprng, 32));
    return { address: a.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => sim.deposit(a.toBytes(), door, x) };
  };
  const mature = () => { sim.endEpoch(); crowd(sim); sim.endEpoch(); sim.endEpoch(); clock.t = sim.unixTs + 400; };
  return { sim, deps, depositor, clock, mature };
}

describe('the frame path with real proofs (framedesign-2026-10-20, the owner\'s "relation")', () => {
  it('chained deposits fund the partner balance; a reopened frame pays a link after an amount change, then again from its change', async () => {
    const S = setting();
    const main = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_A });
    await main.sync();
    // the tab: two doors back to back (one chained funding), each its own deposit
    const d = S.depositor();
    await main.wallet.deposit(50_000_000n, d, { chain: 'a'.repeat(32) });
    await main.wallet.deposit(20_000_000n, d, { chain: 'a'.repeat(32) });
    S.mature();
    await main.sync();
    // the frame's balance asks with an open request; the tab pays the amount the user chose from both deposits
    const fStore = new MemoryStore();
    const frame1 = await openPrivateBalance({ deps: S.deps, storage: fStore, localKey: KEY_B });
    await frame1.sync();
    const req = await frame1.wallet.createRequest({});
    frame1.close();
    const fund = main.wallet.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 60_000_000n, source: 'auto' });
    await main.wallet.send(await main.wallet.prepare(fund), { waitLandingMs: 30_000 });
    S.mature();
    // a new frame on the same site storage (the demo mounts one per payment)
    const frame2 = await openPrivateBalance({ deps: S.deps, storage: fStore, localKey: KEY_B });
    await frame2.sync();
    expect(frame2.wallet.balance().v2.ready).toBe(60_000_000n);
    // proved for 0.025, the partner changes it to 0.03: the first proof dropped, another made and sent
    const p1 = await frame2.wallet.prepare(frame2.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: 25_000_000n }));
    p1.cancel();
    const p2 = await frame2.wallet.prepare(frame2.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: 30_000_000n }));
    const r1 = await frame2.wallet.send(p2, { waitLandingMs: 30_000 });
    expect(r1.claimLink).toBeTruthy();
    frame2.close();
    S.mature();
    // and again, from its change, in another new frame
    const frame3 = await openPrivateBalance({ deps: S.deps, storage: fStore, localKey: KEY_B });
    await frame3.sync();
    const left = frame3.wallet.balance().v2.ready;
    expect(left).toBe(60_000_000n - 30_000_000n - P.F);
    const r2 = await frame3.wallet.send(await frame3.wallet.prepare(frame3.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: 20_000_000n })), { waitLandingMs: 30_000 });
    expect(r2.claimLink).toBeTruthy();
    frame3.close();
    main.close();
  }, 900_000);

  it('the payer opens its own link in the same browser (the demo /r frame opens the same balance): claimed back, no relation', async () => {
    const S = setting();
    const main = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_A });
    await main.sync();
    await main.wallet.deposit(100_000_000n, S.depositor());
    S.mature();
    await main.sync();
    const r = await main.wallet.send(await main.wallet.prepare(main.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: 30_000_000n })), { waitLandingMs: 30_000 });
    S.mature();
    await main.sync();
    const before = main.wallet.balance().v2.lamports;
    await main.wallet.claim(r.claimLink!, { waitLandingMs: 30_000 });
    S.mature();
    await main.sync();
    expect(main.wallet.balance().v2.lamports).toBe(before + 30_000_000n - P.F);
    main.close();
  }, 900_000);

  it('the same open request paid twice (two fundings): the frame pays with both notes in one VJS', async () => {
    const S = setting();
    const main = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), localKey: KEY_A });
    await main.sync();
    await main.wallet.deposit(100_000_000n, S.depositor());
    S.mature();
    await main.sync();
    const fStore = new MemoryStore();
    const frame1 = await openPrivateBalance({ deps: S.deps, storage: fStore, localKey: KEY_B });
    await frame1.sync();
    const req = await frame1.wallet.createRequest({});
    frame1.close();
    for (const a of [30_000_000n, 25_000_000n]) {
      await main.wallet.send(await main.wallet.prepare(main.wallet.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: a, source: 'auto' })), { waitLandingMs: 30_000 });
      S.mature();
      await main.sync();
    }
    const frame2 = await openPrivateBalance({ deps: S.deps, storage: fStore, localKey: KEY_B });
    await frame2.sync();
    expect(frame2.wallet.balance().v2.ready).toBe(55_000_000n);
    const r = await frame2.wallet.send(await frame2.wallet.prepare(frame2.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: 40_000_000n })), { waitLandingMs: 30_000 });
    expect(r.claimLink).toBeTruthy();
    frame2.close();
    main.close();
  }, 900_000);
});
