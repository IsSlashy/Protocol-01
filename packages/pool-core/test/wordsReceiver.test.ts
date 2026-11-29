/**
 * Words mode, the adversarial receiver (wallet-2026-11-04; the principal promise: the receiver can never link the
 * sender). A balance opened with the 24 words alone, no wallet, makes its deposits from one-time keys of its words
 * (option d), then pays a words-mode receiver by a request and by a claim link; the receiver claims the link and later
 * restores from its own words on a new device. What the receiver holds and syncs names nothing of the payer: not its
 * words, its master secret, its local key, its store or its one-time keys; and no receiver attacker on the public
 * deposits (adversary.ts) puts either key in a set of fewer than 20 addresses. The one hop back to the key's funder
 * is checked on the real programs (litesvm/oneTime.test.ts), and here for two keys one wallet funded (merge-2026-11-08
 * repair): a payment their doors make together is one the payer is told about before it pays.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createRelayer } from '../src/relayer/index.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { handleMirror, handleRelay, handleStatus } from '../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryStore } from '../src/vault.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { DEFAULT_POOL_PARAMS, PROFILE_V61 } from '../src/constants.js';
import { toHex } from '../src/felt.js';
import { depositKeySeed } from '../src/keys.js';
import { openWordsBalance, wordsSession, type WordsSession } from '../src/easy.js';
import { attackReceiverView, type ViewDeposit } from '../src/adversary.js';
import { sumMatches } from '../src/guard.js';
import type { DepositSigner, OneTimeKeys } from '../src/wallet/types.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();
const DOOR = 500_000_000n;

function world() {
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
  let clock = sim.unixTs;
  const deps = {
    w, mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
    prover: createProverClient(inlineBackend(w)), chain: { ...sim.chain(), params: async () => DEFAULT_POOL_PARAMS },
    pool: { config: sim.config, deployment: sim.deployment }, now: () => clock,
  };
  // the public deposits, exactly as anyone bulk-downloads them: the depositing key, the door, the second; and one hop
  // back (merge-2026-11-08 repair), each deposit under its key's first funder, as the fix 6 windows carry it
  const pub: ViewDeposit[] = [];
  const hop: ViewDeposit[] = [];
  const land = sim.deposit.bind(sim);
  sim.deposit = (feePayer: Uint8Array, door: bigint, x: Uint8Array, funder?: Uint8Array) => {
    pub.push({ address: new PublicKey(feePayer).toBase58(), door, time: sim.unixTs, g: 0 });
    hop.push({ address: new PublicKey(funder ?? feePayer).toBase58(), door, time: sim.unixTs, g: 0 });
    return land(feePayer, door, x, funder);
  };
  // option d on this pool: the core draws the key from the words and binds it; the key "funded" deposits at once
  const keys: OneTimeKeys = {
    bind: (k) => ({ address: k.address, oneTime: { index: k.index }, sendDeposit: async (door, x) => sim.deposit(new PublicKey(k.address).toBytes(), door, x) }),
  };
  const oneTime: DepositSigner = { address: '', oneTimeKeys: keys, sendDeposit: async () => { throw new Error('never signs'); } };
  // keys funded by wallet `p`: the windows show p as their first funder, and the wallet reads p after each funding
  const fundedBy = (p: PublicKey): DepositSigner => ({
    address: '',
    oneTimeKeys: { bind: (k) => ({ address: k.address, oneTime: { index: k.index }, funders: async () => [p.toBase58()], sendDeposit: async (door, x) => sim.deposit(new PublicKey(k.address).toBytes(), door, x, p.toBytes()) }) },
    sendDeposit: async () => { throw new Error('never signs'); },
  });
  const crowd = (n = 25, door = DOOR) => { for (let i = 0; i < n; i++) sim.deposit(randomBytes(platformCsprng, 32), door, randomBytes(platformCsprng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b))); };
  // the wallet's clock and the chain's move together (a deposit an hour later is an hour later on chain too)
  const wait = (s: number) => { sim.unixTs += s; clock = sim.unixTs; };
  return { sim, deps, pub, hop, oneTime, fundedBy, crowd, wait, setClock: (t: number) => { clock = t; } };
}

/** every way the payer could be named: its words, secret, local key, store and one-time keys */
function payerMarks(s: WordsSession, keys: string[]): string[] {
  return [...keys, s.words.join(' '), toHex(s.ms), toHex(s.localKey), s.storeName, ...keys.map((k) => toHex(new PublicKey(k).toBytes()))];
}

const json = (x: unknown) => JSON.stringify(x, (_k, v) => (v instanceof Uint8Array ? toHex(v) : typeof v === 'bigint' ? v.toString() : v));

describe('words mode: the adversarial receiver', () => {
  it('a words-mode payer pays a words-mode receiver by a request and by a claim link; the receiver, and the receiver restored from its words, hold nothing of the payer, and no attacker set under 20 holds its keys', async () => {
    const W = world();
    const sa = wordsSession();
    const sb = wordsSession();
    const A = await openWordsBalance({ deps: W.deps, storage: new MemoryStore(), session: sa });
    const storeB = new MemoryStore();
    const B = await openWordsBalance({ deps: W.deps, storage: storeB, session: sb });
    expect(A.created && B.created).toBe(true);
    await A.sync(); await B.sync();

    // two one-time deposits of the payer, an hour apart: each from a fresh key of its words (index 0, then 1)
    await A.wallet.deposit(DOOR, W.oneTime);
    W.wait(3_601);
    await A.wallet.deposit(DOOR, W.oneTime);
    const keyOf = (i: bigint) => new PublicKey(ed25519.getPublicKey(depositKeySeed(sa.ms, i))).toBase58();
    const keys = [keyOf(0n), keyOf(1n)];
    expect(W.pub.map((d) => d.address)).toEqual(keys);
    W.sim.endEpoch();
    W.crowd();
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.sync(); await B.sync();
    expect(A.wallet.balance().v2.ready).toBe(2n * DOOR);

    // 1. by a request
    const amount1 = 370_000_000n;
    const req = await B.wallet.createRequest({ amountLamports: amount1 });
    const plan1 = A.wallet.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: amount1 });
    const res1 = await A.wallet.send(await A.wallet.prepare(plan1), { waitLandingMs: 30_000 });
    const t1 = W.sim.unixTs;
    expect(res1.attempts).toBe(1);
    W.sim.endEpoch();
    await A.sync();

    // 2. by a claim link, claimed by the receiver
    const amount2 = 250_000_000n;
    const plan2 = A.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: amount2 });
    const res2 = await A.wallet.send(await A.wallet.prepare(plan2), { waitLandingMs: 30_000 });
    const t2 = W.sim.unixTs;
    expect(res2.claimLink).toMatch(/^styx-claim:/);
    W.sim.endEpoch(); W.sim.endEpoch();
    await B.sync();
    await B.wallet.claim(res2.claimLink!, { waitLandingMs: 30_000 });
    W.sim.endEpoch();
    await B.sync();
    const got = amount1 + amount2 - DEFAULT_POOL_PARAMS.F;
    expect(B.wallet.balance().v2.lamports).toBe(got);

    // the receiver's records, its storage as kept on the device, and its open balance name nothing of the payer
    const marks = payerMarks(sa, keys);
    const heldB = json(B.wallet.vault().all()) + json([...storeB.m.values()]) + json(B.wallet.notes());
    for (const m of marks) expect(heldB.includes(m), m.slice(0, 16)).toBe(false);

    // the attackers on the public deposits, at each landing, for the amount the receiver saw and with the fee
    const m = DEFAULT_POOL_PARAMS.maturitySeconds;
    for (const [amount, T] of [[amount1, t1], [amount2, t2]] as const) {
      // not vacuous: both keys are mature deposits the attackers read
      const mature = W.pub.filter((d) => d.time <= T - m).map((d) => d.address);
      for (const k of keys) expect(mature).toContain(k);
      for (const a of [amount, amount + DEFAULT_POOL_PARAMS.F]) {
        const sets = attackReceiverView({ amount: a, landingTime: T, g: 0, kind: 'internal', poolDeposits: W.pub, params: DEFAULT_POOL_PARAMS });
        expect(sets.length).toBeGreaterThan(0);
        const links = sets.filter((s) => s.addresses.length < 20 && keys.some((k) => s.addresses.includes(k)));
        expect(links, JSON.stringify(links.map((l) => l.attacker))).toEqual([]);
      }
    }
    B.close();

    // the receiver restored from its typed words on a new device: the same balance, and still nothing of the payer
    const storeB2 = new MemoryStore();
    const B2 = await openWordsBalance({ deps: W.deps, storage: storeB2, session: wordsSession({ words: sb.words }) });
    expect(B2.created).toBe(false);
    await B2.sync();
    expect(B2.wallet.balance().v2.lamports).toBe(got);
    const heldB2 = json(B2.wallet.vault().all()) + json([...storeB2.m.values()]) + json(B2.wallet.notes());
    for (const mk of marks) expect(heldB2.includes(mk), mk.slice(0, 16)).toBe(false);
    B2.close();

    // the payer's own side: each deposit names its own key, never the other one (no key is drawn twice)
    const deps = A.wallet.vault().all().filter((e) => e.type === 'deposit');
    expect(deps.map((e) => e.data.address).sort()).toEqual([...keys].sort());
    expect(deps.map((e) => e.data.otk).sort()).toEqual(['0', '1']);
    A.close();
  }, 1_800_000);

  it('merge-2026-11-08 repair (review): two one-time keys one wallet funded, and a payment their doors make together: one hop back the receiver would find that wallet, so the payer is told before it pays', async () => {
    const W = world();
    const A = await openWordsBalance({ deps: W.deps, storage: new MemoryStore(), session: wordsSession() });
    await A.sync();
    const P = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wallet.deposit(DOOR, W.fundedBy(P));
    W.wait(3_601);
    await A.wallet.deposit(DOOR, W.fundedBy(P));
    const keys = W.pub.map((d) => d.address);
    expect(keys).toHaveLength(2);
    // 25 wallets of 0.5 SOL (their pairs make the sum, by address), then 25 of 2 SOL (the crowd and the timing)
    W.crowd(25, DOOR);
    W.crowd(25, 2_000_000_000n);
    W.sim.endEpoch(); W.sim.endEpoch(); W.sim.endEpoch();
    const now = W.sim.unixTs + 400;
    W.setClock(now);
    await A.sync();
    expect(A.wallet.balance().v2.ready).toBe(2n * DOOR);
    const amount = 800_000_000n;
    // not vacuous: the two doors pay R(a + F) together
    expect(sumMatches(2n * DOOR, amount, DEFAULT_POOL_PARAMS)).toBe(true);
    const plan = A.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: amount });
    // the receiver at the landing the guard assumed (now + 5 s), by key and one hop back
    const linked = (view: ViewDeposit[], who: string[]) => [amount, amount + DEFAULT_POOL_PARAMS.F].some((a) =>
      attackReceiverView({ amount: a, landingTime: now + 5, g: 0, kind: 'internal', poolDeposits: view, params: DEFAULT_POOL_PARAMS })
        .some((s) => s.addresses.length < 20 && who.some((k) => s.addresses.includes(k))));
    expect(linked(W.hop, [P.toBase58()])).toBe(true);
    // a link exists, so the payer is told (Point 82: a send to others never waits, the hold is the notice)
    expect(plan.guard).toMatchObject({ verdict: 'send', notice: true });
    expect(plan.guard.reasons.find((r) => r.code === 'top-up-sum')).toMatchObject({ blocking: true, crowd: 1 });
    // by key alone nothing links: the notice comes from the view one hop back
    expect(linked(W.pub, keys)).toBe(false);
    A.close();
  }, 600_000);
});
