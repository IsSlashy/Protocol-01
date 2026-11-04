/**
 * verify10-2026-10-18: a link payment locked to an X account, then the wallet opened again from its 24 words alone (a
 * partner balance paired on a second browser, or after its storage was cleared). The take-back entry comes back from
 * the chain without the lock's draft (it is not on chain), so the wallet cannot tell a locked payment from a free one:
 * the entry must say so (lockUnknown), so that a screen that may have locked links never hands out its free link.
 * The device that made the payment still knows: its entries are never lockUnknown.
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
import { DEFAULT_POOL_PARAMS, PROFILE_V61 } from '../src/constants.js';
import { localKeyFromSignature, openPrivateBalance } from '../src/easy.js';
import { newLockDraft } from '../src/xlock.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(23)).toBytes();
const SOL = 1_000_000_000n;
const KEY = localKeyFromSignature(new Uint8Array(64).fill(3), 'WalletX');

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
    prover: createProverClient(inlineBackend(w)), chain: { ...sim.chain(), params: async () => DEFAULT_POOL_PARAMS },
    pool: { config: sim.config, deployment: sim.deployment }, now: () => clock.t,
  };
  const depositor = () => {
    const a = new PublicKey(randomBytes(platformCsprng, 32));
    return { address: a.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => sim.deposit(a.toBytes(), door, x) };
  };
  const mature = () => { sim.endEpoch(); crowd(sim); sim.endEpoch(); sim.endEpoch(); clock.t = sim.unixTs + 400; };
  return { deps, depositor, mature };
}

describe('a locked link payment after a restore from the 24 words alone (verify10)', () => {
  it('the entry rebuilt from the chain says its lock state is unknown; the device that paid still knows it', async () => {
    const S = setting();
    const windows = new MemoryStore();
    const pb = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY });
    await pb.sync();
    await pb.wallet.deposit(SOL, S.depositor());
    S.mature();
    await pb.sync();
    const draft = newLockDraft('test', platformCsprng);
    const locked = await pb.wallet.send(await pb.wallet.prepare(pb.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: 150_000_000n })), { waitLandingMs: 30_000, xLock: draft });
    S.mature();
    await pb.sync();
    const free = await pb.wallet.send(await pb.wallet.prepare(pb.wallet.planPayment({ to: { kind: 'claim' }, amountLamports: 120_000_000n })), { waitLandingMs: 30_000 });
    S.mature();
    await pb.sync();
    const here = pb.wallet.claimRefunds();
    const lockedHere = here.find((c) => c.lamports === 150_000_000n)!;
    const freeHere = here.find((c) => c.lamports === 120_000_000n)!;
    // the paying device: the locked one locked only, the free one free, both known
    expect(lockedHere).toMatchObject({ link: null, locked: { text: locked.lockedLink }, lockUnknown: false });
    expect(freeHere).toMatchObject({ link: free.claimLink, locked: null, lockUnknown: false });
    const words = await pb.words();
    pb.close();

    const back = await openPrivateBalance({ deps: S.deps, storage: new MemoryStore(), windows, localKey: KEY, retryMs: [] });
    await back.sync();
    await back.restore(words);
    await back.sync();
    const again = back.wallet.claimRefunds();
    expect(again).toHaveLength(2);
    // the draft is not on chain: the locked payment comes back with no lock, so neither entry can say which it was
    for (const c of again) expect(c).toMatchObject({ locked: null, lockUnknown: true, landed: true, claimed: false, refunded: false });
    // its free link exists in the entry (the money stays the sender's: the take-back after expiry is unchanged)
    expect(again.find((c) => c.id === lockedHere.id)!.link).toBe(locked.claimLink);
    back.close();
  }, 900_000);
});
