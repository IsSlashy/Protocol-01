/**
 * restore-attempts 2026-10-16 (verify4 F5): the attempt index of a VJS is a per-note counter up to 255 (R2,
 * MAX_ATTEMPT_INDEX), and a restore from the 24 words looked for an own change, and for a link payment's claim
 * record, at the indices 0 to 15 only. A change made at a later attempt stayed on chain, invisible to the restored
 * wallet. Here the slot-1 counter is set as if the earlier attempts had been handed over and refused.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createRelayer } from '../src/relayer/index.js';
import { handleMirror, handleRelay, handleStatus } from '../src/server/handlers.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryStore } from '../src/vault.js';
import type { StyxWallet } from '../src/wallet.js';
import { crowd } from './world.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { DEFAULT_POOL_PARAMS, PROFILE_V61 } from '../src/constants.js';
import { toHex } from '../src/felt.js';
import { decodeClaimLink } from '../src/claim.js';
import { localKeyFromSignature, openPrivateBalance } from '../src/easy.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();
const SOL = 1_000_000_000n;
const P = DEFAULT_POOL_PARAMS;
const KEY_A = localKeyFromSignature(new Uint8Array(64).fill(1), 'WalletA');
const KEY_B = localKeyFromSignature(new Uint8Array(64).fill(2), 'WalletB');

function setting() {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V61),
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), sleep: async () => {}, relayerKey: new PublicKey(SUBMITTER), log: () => {},
    claimOk: (s) => claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, sim.deployment, SUBMITTER, PROFILE_V61)),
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

/** the slot-1 counter of `noteId` as if `attempts` attempts on it had been handed over and refused (R2: never reused) */
async function attemptsMade(wallet: StyxWallet, noteId: string, attempts: number) {
  await wallet.vault().writePending([{ id: `slot1:${noteId}`, type: 'slot1', value: '0', clear: { kind: 'never' }, data: { state: JSON.stringify({ noteId, dummy: null, attempts }) } }]);
}

/** a funded plug-and-play balance whose only note has been tried `attempts` times already */
async function funded(S: ReturnType<typeof setting>, windows: MemoryStore, attempts: number) {
  const pb = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
  await pb.sync();
  await pb.wallet.deposit(SOL, S.depositor());
  S.mature();
  await pb.sync();
  const [note] = pb.wallet.notes().filter((n) => n.state === 'ready');
  await attemptsMade(pb.wallet, note.id, attempts);
  return pb;
}

/** a cleared browser: the 24 words only, on the same pool */
async function restored(S: ReturnType<typeof setting>, windows: MemoryStore, words: string[]) {
  const back = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A, retryMs: [] });
  await back.sync();
  await back.restore(words);
  await back.sync();
  expect(back.syncState()).toMatchObject({ phase: 'synced', error: null });
  return back;
}

describe('a restore from the words finds an own change at every attempt index (restore-attempts 2026-10-16)', () => {
  for (const i of [16, 255]) {
    it(`a change made at attempt index ${i} comes back from the words`, async () => {
      const S = setting();
      const windows = new MemoryStore();
      const pb = await funded(S, windows, i);
      const exitTo = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
      const plan = pb.wallet.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: 250_000_000n });
      await pb.wallet.send(await pb.wallet.prepare(plan, { confirmExactExit: true }), { waitLandingMs: 30_000 });
      expect(pb.wallet.vault().get(`attempt:${plan.id}:${i}`)).toBeDefined();
      S.mature();
      await pb.sync();
      const change = pb.wallet.notes().filter((n) => n.state !== 'spent');
      expect(change).toHaveLength(1);
      const words = await pb.words();
      pb.close();
      const back = await restored(S, windows, words);
      expect(back.wallet.notes().filter((n) => n.state !== 'spent').map((n) => [toHex(n.cm!), n.v])).toEqual([[toHex(change[0].cm!), change[0].v]]);
      expect(back.wallet.balance().totalLamports).toBe(change[0].v);
      back.close();
    }, 600_000);
  }

  it('two changes in a row, each at attempt index 16: the second comes back too (the spend of the first is known in the same pass)', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const pb = await funded(S, windows, 16);
    const exit = async () => {
      const to = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
      await pb.wallet.send(await pb.wallet.prepare(pb.wallet.planPayment({ to: { kind: 'address', address: to }, amountLamports: 250_000_000n }), { confirmExactExit: true }), { waitLandingMs: 30_000 });
      S.mature();
      await pb.sync();
    };
    await exit();
    const [first] = pb.wallet.notes().filter((n) => n.state === 'ready');
    await attemptsMade(pb.wallet, first.id, 16);
    await exit();
    const change = pb.wallet.notes().filter((n) => n.state !== 'spent');
    expect(change).toHaveLength(1);
    const words = await pb.words();
    pb.close();
    const back = await restored(S, windows, words);
    expect(back.wallet.notes().filter((n) => n.state !== 'spent').map((n) => toHex(n.cm!))).toEqual([toHex(change[0].cm!)]);
    expect(back.wallet.balance().totalLamports).toBe(change[0].v);
    back.close();
  }, 600_000);

  it('a link payment made at attempt index 20 comes back from the words with its change and its link', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const pb = await funded(S, windows, 20);
    const plan = pb.wallet.planPayment({ to: { kind: 'claim', expiresInSlots: 1 }, amountLamports: 150_000_000n });
    const sent = await pb.wallet.send(await pb.wallet.prepare(plan), { waitLandingMs: 30_000 });
    S.mature();
    await pb.sync();
    const made = pb.wallet.claimRefunds();
    const total = pb.wallet.balance().totalLamports;
    const words = await pb.words();
    pb.close();
    const back = await restored(S, windows, words);
    expect(back.wallet.balance().totalLamports).toBe(total);
    expect(back.wallet.claimRefunds()).toEqual([expect.objectContaining({ id: made[0].id, lamports: 150_000_000n, link: sent.claimLink, landed: true, claimed: false, refunded: false })]);
    back.close();
  }, 600_000);

  it('a take-back made at attempt index 16 comes back from the words as taken back, with its note', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const pb = await funded(S, windows, 0);
    await pb.wallet.send(await pb.wallet.prepare(pb.wallet.planPayment({ to: { kind: 'claim', expiresInSlots: 1 }, amountLamports: 150_000_000n })), { waitLandingMs: 30_000 });
    S.sim.endEpoch();
    await pb.sync();
    S.mature();
    await pb.sync();
    const [link] = pb.wallet.claimRefunds();
    // the take-back's slot 1 is the link's note, under the payer's refund opening
    await attemptsMade(pb.wallet, link.id, 16);
    const res = await pb.wallet.refundClaim(link.id, { waitLandingMs: 30_000 });
    S.mature();
    await pb.sync();
    const total = pb.wallet.balance().totalLamports;
    const words = await pb.words();
    pb.close();
    const back = await restored(S, windows, words);
    expect(back.wallet.balance().totalLamports).toBe(total);
    expect(back.wallet.notes().some((n) => n.state !== 'spent' && toHex(n.cm!) === toHex(res.cm[0]))).toBe(true);
    expect(back.wallet.claimRefunds()).toEqual([expect.objectContaining({ id: link.id, refunded: true, claimed: false })]);
    back.close();
  }, 600_000);

  it('a wallet paid only at its static address (one scan pass from the words): its take-back at attempt index 16 comes back', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await pb.sync();
    const at = (await pb.wallet.staticAddress()).text;
    const payer = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_B });
    await payer.sync();
    await payer.wallet.deposit(SOL, S.depositor());
    S.mature();
    await payer.sync();
    await payer.wallet.send(await payer.wallet.prepare(payer.wallet.planPayment({ to: { kind: 'static', text: at }, amountLamports: 400_000_000n })), { waitLandingMs: 30_000 });
    payer.close();
    S.mature();
    await pb.sync();
    // no deposit and no request: the words find nothing by an index, so the restore scans the pool once
    await pb.wallet.send(await pb.wallet.prepare(pb.wallet.planPayment({ to: { kind: 'claim', expiresInSlots: 1 }, amountLamports: 150_000_000n })), { waitLandingMs: 30_000 });
    S.sim.endEpoch();
    await pb.sync();
    S.mature();
    await pb.sync();
    const [link] = pb.wallet.claimRefunds();
    await attemptsMade(pb.wallet, link.id, 16);
    const res = await pb.wallet.refundClaim(link.id, { waitLandingMs: 30_000 });
    S.mature();
    await pb.sync();
    const total = pb.wallet.balance().totalLamports;
    const words = await pb.words();
    pb.close();
    const back = await restored(S, windows, words);
    expect(back.wallet.notes().some((n) => n.state !== 'spent' && toHex(n.cm!) === toHex(res.cm[0]))).toBe(true);
    expect(back.wallet.balance().totalLamports).toBe(total);
    expect(back.wallet.claimRefunds()).toEqual([expect.objectContaining({ id: link.id, refunded: true })]);
    back.close();
  }, 600_000);

  it('a link redemption is never made at an attempt index the words do not search (16 or more): refused before any hand-over', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const payer = await funded(S, windows, 0);
    const sent = await payer.wallet.send(await payer.wallet.prepare(payer.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: 150_000_000n })), { waitLandingMs: 30_000 });
    S.sim.endEpoch();
    await payer.sync();
    const holder = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_B });
    await holder.sync();
    // its slot 1 is the link's note: the words of the holder cannot name it, so its index must stay below 16
    await attemptsMade(holder.wallet, `claim:${toHex(decodeClaimLink(sent.claimLink!).cm)}`, 16);
    await expect(holder.wallet.claim(sent.claimLink!, { waitLandingMs: 30_000 })).rejects.toThrow(/16/);
    expect(holder.wallet.vault().all().filter((e) => e.type === 'vjs-attempt')).toEqual([]);
    payer.close();
    holder.close();
  }, 600_000);
});
