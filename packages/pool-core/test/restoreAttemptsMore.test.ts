/**
 * verify4 2026-10-16 (restore-attempts 5e33096a, checked): own outputs at a late attempt index that the words must still
 * find. A change at index 100; a change whose input the restore finds only in its second pass; a change of a note
 * received at the static address (one pass); a take-back made by another device after this one was restored (the link
 * payment known from the words, the take-back in a later sync); and a link refused at index 16 stays claimable.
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
import { toHex, utf8 } from '../src/felt.js';
import { decodeClaimLink } from '../src/claim.js';
import { localKeyFromSignature, openPrivateBalance, sealedStorage } from '../src/easy.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(25)).toBytes();
const SOL = 1_000_000_000n;
const P = DEFAULT_POOL_PARAMS;
const KEY_A = localKeyFromSignature(new Uint8Array(64).fill(7), 'WalletA');
const KEY_B = localKeyFromSignature(new Uint8Array(64).fill(8), 'WalletB');
const KEY_C = localKeyFromSignature(new Uint8Array(64).fill(9), 'WalletC');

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
  const exit = async (pb: { wallet: StyxWallet; sync(): Promise<void> }, amount: bigint) => {
    const to = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    const plan = pb.wallet.planPayment({ to: { kind: 'address', address: to }, amountLamports: amount });
    await pb.wallet.send(await pb.wallet.prepare(plan, { confirmExactExit: true }), { waitLandingMs: 30_000 });
    mature();
    await pb.sync();
    return plan;
  };
  return { sim, deps, depositor, clock, mature, exit };
}

async function attemptsMade(wallet: StyxWallet, noteId: string, attempts: number) {
  await wallet.vault().writePending([{ id: `slot1:${noteId}`, type: 'slot1', value: '0', clear: { kind: 'never' }, data: { state: JSON.stringify({ noteId, dummy: null, attempts }) } }]);
}

async function restored(S: ReturnType<typeof setting>, windows: MemoryStore, words: string[], key = KEY_A) {
  const back = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: key, retryMs: [] });
  await back.sync();
  await back.restore(words);
  await back.sync();
  expect(back.syncState()).toMatchObject({ phase: 'synced', error: null });
  return back;
}

const unspent = (wallet: StyxWallet) => wallet.notes().filter((n) => n.state !== 'spent').map((n) => toHex(n.cm!)).sort();

describe('own outputs at a late attempt index are found again from the words (verify4 2026-10-16)', () => {
  it('a change made at attempt index 100 comes back', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await pb.sync();
    await pb.wallet.deposit(SOL, S.depositor());
    S.mature();
    await pb.sync();
    const [note] = pb.wallet.notes().filter((n) => n.state === 'ready');
    await attemptsMade(pb.wallet, note.id, 100);
    const plan = await S.exit(pb, 250_000_000n);
    expect(pb.wallet.vault().get(`attempt:${plan.id}:100`)).toBeDefined();
    const want = unspent(pb.wallet);
    const total = pb.wallet.balance().totalLamports;
    const words = await pb.words();
    pb.close();
    const back = await restored(S, windows, words);
    expect(unspent(back.wallet)).toEqual(want);
    expect(back.wallet.balance().totalLamports).toBe(total);
    back.close();
  }, 600_000);

  it('a change at index 16 whose input the restore finds only in its second pass (a deposit at index 60) comes back', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const storage = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage, windows, localKey: KEY_A });
    await pb.sync();
    // the indices handed out: 30 for a small deposit (found in the first pass, window 0..39), 60 for the one spent
    // (found only once the window has moved past 30)
    await sealedStorage(storage, KEY_A).put('wallet:depctr', utf8('30'));
    await pb.wallet.deposit(100_000_000n, S.depositor());
    await sealedStorage(storage, KEY_A).put('wallet:depctr', utf8('60'));
    await pb.wallet.deposit(SOL, S.depositor());
    S.mature();
    await pb.sync();
    for (const n of pb.wallet.notes().filter((x) => x.state === 'ready')) await attemptsMade(pb.wallet, n.id, 16);
    await S.exit(pb, 250_000_000n);
    const want = unspent(pb.wallet);
    expect(want).toHaveLength(2);
    const total = pb.wallet.balance().totalLamports;
    const words = await pb.words();
    pb.close();
    const back = await restored(S, windows, words);
    expect(unspent(back.wallet)).toEqual(want);
    expect(back.wallet.balance().totalLamports).toBe(total);
    back.close();
  }, 600_000);

  it('a wallet paid only at its static address spends that note at index 16: its change comes back (one pass)', async () => {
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
    const [got] = pb.wallet.notes().filter((n) => n.state === 'ready');
    await attemptsMade(pb.wallet, got.id, 16);
    await S.exit(pb, 200_000_000n);
    const want = unspent(pb.wallet);
    expect(want).toHaveLength(1);
    const total = pb.wallet.balance().totalLamports;
    const words = await pb.words();
    pb.close();
    const back = await restored(S, windows, words);
    expect(unspent(back.wallet)).toEqual(want);
    expect(back.wallet.balance().totalLamports).toBe(total);
    back.close();
  }, 600_000);

  it('a device restored from the words sees, in a later sync, a take-back the first device made at index 16', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const a = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await a.sync();
    await a.wallet.deposit(SOL, S.depositor());
    S.mature();
    await a.sync();
    await a.wallet.send(await a.wallet.prepare(a.wallet.planPayment({ to: { kind: 'claim', expiresInSlots: 1 }, amountLamports: 150_000_000n })), { waitLandingMs: 30_000 });
    S.sim.endEpoch();
    await a.sync();
    S.mature();
    await a.sync();
    const b = await restored(S, windows, await a.words());
    expect(b.wallet.claimRefunds()).toEqual([expect.objectContaining({ refunded: false, claimed: false })]);
    const [link] = a.wallet.claimRefunds();
    await attemptsMade(a.wallet, link.id, 16);
    const res = await a.wallet.refundClaim(link.id, { waitLandingMs: 30_000 });
    S.mature();
    await a.sync();
    await b.sync();
    expect(b.wallet.notes().some((n) => n.state !== 'spent' && toHex(n.cm!) === toHex(res.cm[0]))).toBe(true);
    expect(b.wallet.balance().totalLamports).toBe(a.wallet.balance().totalLamports);
    expect(b.wallet.claimRefunds()).toEqual([expect.objectContaining({ refunded: true })]);
    a.close();
    b.close();
  }, 600_000);

  it('the device that made a link sees a take-back made at index 16 by another device restored from its words', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const a = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await a.sync();
    await a.wallet.deposit(SOL, S.depositor());
    S.mature();
    await a.sync();
    await a.wallet.send(await a.wallet.prepare(a.wallet.planPayment({ to: { kind: 'claim', expiresInSlots: 1 }, amountLamports: 150_000_000n })), { waitLandingMs: 30_000 });
    S.sim.endEpoch();
    await a.sync();
    S.mature();
    await a.sync();
    const b = await restored(S, windows, await a.words());
    const [link] = b.wallet.claimRefunds();
    await attemptsMade(b.wallet, link.id, 16);
    const res = await b.wallet.refundClaim(link.id, { waitLandingMs: 30_000 });
    S.mature();
    await b.sync();
    await a.sync();
    // 5e33096a: the handoff's take-back opening held no nullifier, so this device searched that take-back at 16 only
    expect(a.wallet.notes().some((n) => n.state !== 'spent' && toHex(n.cm!) === toHex(res.cm[0]))).toBe(true);
    expect(a.wallet.balance().totalLamports).toBe(b.wallet.balance().totalLamports);
    expect(a.wallet.claimRefunds()).toEqual([expect.objectContaining({ refunded: true, claimed: false })]);
    a.close();
    b.close();
  }, 600_000);

  it('a link refused at index 16 from one wallet stays claimable from another', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const payer = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_A });
    await payer.sync();
    await payer.wallet.deposit(SOL, S.depositor());
    S.mature();
    await payer.sync();
    const sent = await payer.wallet.send(await payer.wallet.prepare(payer.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: 150_000_000n })), { waitLandingMs: 30_000 });
    S.sim.endEpoch();
    await payer.sync();
    const one = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_B });
    await one.sync();
    await attemptsMade(one.wallet, `claim:${toHex(decodeClaimLink(sent.claimLink!).cm)}`, 16);
    await expect(one.wallet.claim(sent.claimLink!, { waitLandingMs: 30_000 })).rejects.toMatchObject({ code: 'attempts' });
    const two = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY_C });
    await two.sync();
    const got = await two.wallet.claim(sent.claimLink!, { waitLandingMs: 30_000 });
    expect(got.slot).toBeGreaterThan(0n);
    S.mature();
    await payer.sync();
    expect(payer.wallet.claimRefunds()).toEqual([expect.objectContaining({ claimed: true, refunded: false })]);
    payer.close();
    one.close();
    two.close();
  }, 600_000);
});
