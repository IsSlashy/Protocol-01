/**
 * End to end in one process: two wallets, our relayer and our mirror behind
 * their HTTP handlers, the real v2 wasm prover and verifier, an in-process pool.
 * Deposit, maturity, request, guard, proof before the click, send, landing,
 * receipt by the payee; M10 network hygiene over every request made; cancel.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend, type ProverClient } from '../src/prover/client.js';
import { createStyxWallet, type StyxEvent } from '../src/wallet.js';
import { createRelayer } from '../src/relayer/index.js';
import { decodeSubmission, encodeSubmission, type Submission } from '../src/relayer/submission.js';
import { handleMigrate, handleMirror, handleRelay, handleStatus, handleSweep } from '../src/server/handlers.js';
import { decodeSweep, type V1Prover } from '../src/migrate.js';
import { claimSigOk } from '../src/relayer/claimSig.js';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import { fakeV1Prover } from './v1fake.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../src/vault.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { toHex } from '../src/felt.js';
import { CLAIM_EXPIRY_GRID_SLOTS, CLAIM_LIFETIME_SLOTS, decodeClaimLink } from '../src/claim.js';
import { createLinkStore } from '../src/server/links.js';
import { linkIdHex } from '../src/shortLink.js';
import { shortLinkClient } from '../src/transport/shortLink.js';
import { lockClaimLink, newLockDraft, readLockedLink, unlockClaimLink } from '../src/xlock.js';
import { betaStatic, msFromWords } from '../src/keys.js';
import { PROFILE_V61 } from '../src/constants.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';
import type { PoolChain } from '../src/wallet/types.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();

function world() {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example', 'https://rpc-b.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V61),
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), sleep: async () => {}, relayerKey: new PublicKey(SUBMITTER), log: (l) => { if (process.env.P01_RELAYER_LOG) console.log('[relayer]', l); },
    claimOk: (s) => claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, sim.deployment, SUBMITTER, PROFILE_V61)),
  });
  const mirror = sim.mirror();
  const requests: { url: string; body?: Uint8Array; at: number }[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    requests.push({ url, body: init?.body, at: performance.now() });
    const u = new URL(url);
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(relayer, SUBMITTER, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : u.pathname === '/api/v2/migrate'
        ? await handleMigrate(relayer, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
        : u.pathname === '/api/v2/sweep'
          ? await handleSweep(relayer, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
          : u.pathname === '/api/v2/status'
            ? handleStatus(relayer, u.searchParams)
            : await handleMirror(mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  let clock = sim.unixTs;
  const mk = (o: { noRow?: boolean; prover?: ProverClient; v1Notes?: () => { id: string; lamports: bigint }[]; v1Prover?: V1Prover; wrapRelayer?: (r: ReturnType<typeof httpRelayer>) => ReturnType<typeof httpRelayer>; wrapChain?: (c: PoolChain) => PoolChain } = {}) => {
    const events: StyxEvent[] = [];
    const medium = new MemoryMedium('usb');
    const wal = createStyxWallet({
      w, storage: new MemoryStore(), media: [medium], mirror: httpMirror('https://styx.test', fetchFn),
      relayer: (o.wrapRelayer ?? ((r) => r))(httpRelayer('https://styx.test', fetchFn)), prover: o.prover ?? createProverClient(inlineBackend(w)), chain: (o.wrapChain ?? ((c) => c))(o.noRow ? { ...sim.chain(), checkpointRow: undefined } : sim.chain()),
      pool: { config: sim.config, deployment: sim.deployment }, now: () => clock, v1Notes: o.v1Notes, v1Prover: o.v1Prover,
    });
    wal.on((e) => events.push(e));
    return { wal, events, medium };
  };
  return { sim, requests, mk, setClock: (t: number) => { clock = t; } };
}

/** 25 distinct foreign depositors, then epochs close so every deposit is mature. */
function crowd(sim: SimPool, n = 25, door = 500_000_000n) {
  for (let i = 0; i < n; i++) sim.deposit(randomBytes(platformCsprng, 32), door, randomBytes(platformCsprng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b)));
}

describe('end to end: deposit, request, guard, prove before the click, send, receive', () => {
  it('a 0.37 SOL internal payment lands and the payee finds the note; M10 holds over every request', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    const fundingSignature = await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    expect(A.wal.depositStatus(fundingSignature)).toEqual({ state: 'submitted', credited: 1_000_000_000n });
    expect(B.wal.depositStatus(fundingSignature)).toBeNull();
    W.sim.endEpoch();
    crowd(W.sim);
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    expect(A.wal.balance().v2.ready).toBe(1_000_000_000n);
    expect(A.wal.depositStatus(fundingSignature)).toEqual({ state: 'ready', credited: 1_000_000_000n });

    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    // founder 2026-10-16: an unpaid request's short link is kept
    expect(B.wal.shortLinksDone()).toEqual([]);
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n });
    expect(plan.route.route).toBe('v2');
    expect(plan.guard.verdict).toBe('send');
    const pp = await A.wal.prepare(plan); // proving starts before the click (reading (b))
    const res = await A.wal.send(pp, { waitLandingMs: 30_000 });
    expect(res.attempts).toBe(1);
    const kinds = A.events.map((e) => e.kind);
    for (const k of ['depositSent', 'signatureGiven', 'depositConfirmed', 'proofStarted', 'proofComputed', 'backupWritten', 'transactionSent', 'confirmed'] as const) expect(kinds).toContain(k);
    expect(kinds.indexOf('backupWritten', kinds.indexOf('proofComputed'))).toBeLessThan(kinds.indexOf('transactionSent'));

    W.sim.endEpoch();
    await A.wal.sync(); await B.wal.sync();
    expect(B.wal.balance().v2.lamports).toBe(370_000_000n);
    expect(A.wal.depositStatus(fundingSignature)).toEqual({ state: 'spent', credited: 1_000_000_000n });
    expect(A.wal.balance().v2.lamports).toBe(1_000_000_000n - 370_000_000n - plan.fee - plan.abandonLamports);
    // founder 2026-10-16: paid, the request's text is given back (the same text) so the app deletes its short link
    expect(B.wal.shortLinksDone()).toEqual([{ kind: 'request', text: req.text }]);
    // verify3 F7: a new session gives nothing back before its first sync verified against the chain
    B.wal.lock();
    await B.wal.unlock();
    expect(B.wal.syncVerified()).toBe(false);
    expect(B.wal.shortLinksDone()).toEqual([]);
    await B.wal.sync();
    expect(B.wal.syncVerified()).toBe(true);
    expect(B.wal.shortLinksDone()).toEqual([{ kind: 'request', text: req.text }]);

    // M10: every request is a fixed window by epoch, the last-epoch query, the relayer key, or the submission itself
    const own = new Set<string>();
    for (const n of [...A.wal.notes(), ...B.wal.notes()]) own.add(toHex(n.cm!));
    for (const l of W.sim.landed) own.add(l.nf1);
    own.add(oneTime.toBase58());
    let posts = 0;
    for (const r of W.requests) {
      const u = new URL(r.url);
      if (r.body) { posts++; expect(u.pathname).toBe('/api/v2/relay'); continue; } // the submission, excluded explicitly
      const ok = (u.pathname === '/api/v2/relay' && u.search === '') || (u.pathname === '/api/v2/mirror' && /^\?(last=1|epoch=\d+)$/.test(u.search));
      expect(ok, r.url).toBe(true);
      for (const o of own) expect(r.url.includes(o)).toBe(false);
    }
    expect(posts).toBe(1);
    // both wallets asked for the same windows (the same bytes for every wallet)
    const wins = W.requests.filter((r) => r.url.includes('epoch=')).map((r) => r.url);
    expect(new Set(wins).size).toBe(4);
  }, 600_000);

  it('point 86: the core tells the chain when it awaits a landing (a polled feed reads only then), and the landing still resolves', async () => {
    const W = world();
    let awaiting: (() => boolean) | null = null;
    const seen: boolean[] = [];
    const A = W.mk({
      wrapChain: (c) => ({ ...c, onLogs: (cb, active) => { awaiting = active ?? null; return c.onLogs(cb); } }),
      wrapRelayer: (r) => ({ ...r, submit: async (body: Uint8Array) => { seen.push(awaiting!()); return r.submit(body); } }),
    });
    const B = W.mk();
    await A.wal.create(); await B.wal.create();
    expect(awaiting).not.toBeNull();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    expect(awaiting!()).toBe(false); // open, synced, nothing in flight: a polled feed reads nothing
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    const res = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
    expect(res.attempts).toBe(1);
    expect(seen).toEqual([true]); // at the hand-over the landing was awaited
    expect(awaiting!()).toBe(false); // and no longer once it landed
  }, 600_000);

  it('perf-2026-10-10: a landing that comes with its slot resolves with that slot and reads no clock after it', async () => {
    const W = world();
    let sent = false; let clockAfter = 0;
    const A = W.mk({
      wrapChain: (c) => ({
        ...c,
        clock: async () => { if (sent) clockAfter++; return c.clock(); },
        onLogs: (cb, active) => c.onLogs((evs) => cb(evs, 777_777n), active),
      }),
      wrapRelayer: (r) => ({ ...r, submit: async (body: Uint8Array) => { sent = true; return r.submit(body); } }),
    });
    const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    const res = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
    expect(res.slot).toBe(777_777n);
    expect(clockAfter).toBe(0);
  }, 600_000);

  it('WP10 devnet finding: a second payment in the same epoch does not reuse the note the first one spent', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    // WP10f item 2: two doors from one wallet go an hour apart at least
    for (let k = 0; k < 2; k++) { await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) }); W.sim.unixTs += 3_600; W.setClock(W.sim.unixTs); }
    W.sim.endEpoch();
    crowd(W.sim);
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    expect(A.wal.balance().v2.ready).toBe(2_000_000_000n);
    for (let k = 0; k < 2; k++) {
      // no epoch ends between the two payments: the synced windows do not show the first landing yet
      await A.wal.sync(); await B.wal.sync();
      const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
      const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n });
      const res = await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 5_000 });
      expect(res.attempts, `payment ${k}`).toBe(1);
    }
    expect(new Set(W.sim.landed.map((l) => l.nf1)).size).toBe(2);
  }, 600_000);

  it('verify:wp10:r3 V15: a landing marks BOTH inputs spent; the next payment in the same epoch does not pick the second one (nf2)', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    // WP10f item 2: doors from one wallet go an hour apart at least
    for (let k = 0; k < 3; k++) { await A.wal.vault().restoreTest().then(() => A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) })); W.sim.unixTs += 3_600; W.setClock(W.sim.unixTs); }
    W.sim.endEpoch();
    crowd(W.sim, 25, 2_000_000_000n); // WP10d point 57: a 1.2 SOL payment hides only among depositors who could pay it
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    await A.wal.vault().restoreTest();
    expect(A.wal.balance().v2.ready).toBe(3_000_000_000n);
    // 1.2 SOL needs two 1 SOL notes (their 2 SOL sum is not R(1.2 SOL + F) = 1.5 SOL, so the guard lets it go): nf1 and nf2 are both real inputs
    const req1 = await B.wal.createRequest({ amountLamports: 1_200_000_000n });
    const res1 = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req1.text }, amountLamports: 1_200_000_000n })), { waitLandingMs: 5_000 });
    expect(res1.attempts).toBe(1);
    // no epoch ends: the synced windows do not show the landing, only the landing itself marked the inputs
    const spent = A.wal.notes().filter((n) => n.state === 'spent' && n.v === 1_000_000_000n);
    expect(spent.length).toBe(2);
    const left = A.wal.notes().filter((n) => n.state === 'ready');
    expect(left.map((n) => n.v)).toEqual([1_000_000_000n]);
    const before = W.sim.nullifiers.size;
    await A.wal.vault().restoreTest(); await B.wal.vault().restoreTest();
    const req2 = await B.wal.createRequest({ amountLamports: 370_000_000n });
    const res2 = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req2.text }, amountLamports: 370_000_000n })), { waitLandingMs: 5_000 });
    expect(res2.attempts).toBe(1);
    expect(W.sim.nullifiers.size).toBe(before + 2);
    expect(A.wal.notes().filter((n) => n.state === 'spent' && n.v === 1_000_000_000n).length).toBe(3);
  }, 600_000);

  it('cancel discards the proof on the device: nothing reaches the relayer', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 120_000_000n });
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 120_000_000n });
    const pp = await A.wal.prepare(plan);
    pp.cancel();
    await expect(A.wal.send(pp)).rejects.toThrow(/cancelled/);
    expect(W.requests.some((r) => r.body)).toBe(false);
    expect(W.sim.landed.length).toBe(0);
  }, 600_000);

  it('a quiet pool (point 82): a send carries the notice and is not held; the user\'s own withdrawal holds and nothing is sent', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim, 3); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 120_000_000n });
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 120_000_000n });
    expect(plan.guard).toMatchObject({ verdict: 'send', notice: true });
    const own = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    A.wal.connect(own);
    const exit = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 120_000_000n });
    expect(exit.guard.verdict).not.toBe('send');
    await expect(A.wal.prepare(exit, { confirmExactExit: true }).then((pp) => A.wal.send(pp))).rejects.toThrow(/guard/);
    expect(W.requests.some((r) => r.body)).toBe(false);
    expect(A.events.some((e) => e.kind === 'guardHold')).toBe(true);
  }, 600_000);
  it('an exit of 0.25 SOL to a fresh address lands on the grid; a retry after a dropped flow repeats both nullifiers (R1) with fresh records', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const to = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    const plan = A.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 250_000_000n });
    expect(plan.route.route).toBe('v2');
    expect(plan.guard.verdict).toBe('send');
    // the first flow is dropped by the chain side (sent and failed): the wallet retries on its own
    const orig = W.sim.landVjs.bind(W.sim);
    const seen: { nf1: string; nf2: string; rec: string }[] = [];
    let drop = 1;
    W.sim.landVjs = (sub, k) => {
      seen.push({ nf1: toHex(sub.statement.slice(32, 64)), nf2: toHex(sub.statement.slice(64, 96)), rec: toHex(sub.records[0].slice(0, 16)) });
      if (drop-- > 0) throw new Error('dropped');
      return orig(sub, k);
    };
    const res = await A.wal.send(await A.wal.prepare(plan, { confirmExactExit: true }), { waitLandingMs: 3_000 });
    expect(res.attempts).toBe(2);
    expect(seen.length).toBe(2);
    expect(seen[0].nf1).toBe(seen[1].nf1);
    expect(seen[0].nf2).toBe(seen[1].nf2);
    expect(seen[0].rec).not.toBe(seen[1].rec);
    expect(A.events.filter((e) => e.kind === 'failed').length).toBe(1);
    W.sim.endEpoch();
    await A.wal.sync();
    expect(A.wal.balance().v2.lamports).toBe(1_000_000_000n - 250_000_000n - plan.fee - plan.abandonLamports);
  }, 600_000);
  it('WP10 devnet finding (run-live-3a): a retry syncs first and names the newest checkpoint, not the one of the failed attempt', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const to = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    const plan = A.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 250_000_000n });
    const orig = W.sim.landVjs.bind(W.sim);
    const tLo: bigint[] = [];
    let drop = 1;
    W.sim.landVjs = (sub, k) => {
      tLo.push(new DataView(sub.statement.buffer, sub.statement.byteOffset).getBigUint64(8 * 26, true));
      // the first flow fails while the chain moves on one checkpoint
      if (drop-- > 0) { W.sim.endEpoch(); throw new Error('dropped'); }
      return orig(sub, k);
    };
    const res = await A.wal.send(await A.wal.prepare(plan, { confirmExactExit: true }), { waitLandingMs: 3_000 });
    expect(res.attempts).toBe(2);
    expect(tLo.length).toBe(2);
    expect(tLo[1]).toBeGreaterThan(tLo[0]);
  }, 600_000);

  it('WP10 devnet finding (run-live-6d): a discreet send waits for a checkpoint fresh enough instead of handing over a late one', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    // the newest visible checkpoint is E = 750 slots old here: the relayer refuses a discreet statement on it
    const lateSlot = W.sim.slot - 750n;
    const plan = A.wal.planPayment({ to: { kind: 'address', address: new PublicKey(randomBytes(platformCsprng, 32)).toBase58() }, amountLamports: 250_000_000n });
    const tLos: bigint[] = [];
    const pp = await A.wal.prepare(plan, { confirmExactExit: true });
    // a moment later a fresh checkpoint is visible and the clock sits early in its epoch
    setTimeout(() => { W.sim.endEpoch(); W.sim.slot -= 700n; }, 300);
    await A.wal.send(pp, { mode: 'discreet', waitLandingMs: 200, discreetPollMs: 100, via: async (b) => {
      const st = decodeSubmission(b).statement;
      tLos.push(new DataView(st.buffer, st.byteOffset).getBigUint64(8 * 26, true));
    } }).catch(() => null);
    expect(tLos.length).toBeGreaterThan(0);
    expect(tLos[0]).toBeGreaterThan(lateSlot);
  }, 600_000);

  it('verify:wp10:r3 V16: a discreet hand-over that would fall within the margin before t_lo + E waits and re-proves', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    // the newest visible checkpoint sits at slot cp; the clock is 20 slots before cp + E: still inside the window,
    // but within the 40-slot margin, so the statement could reach the relayer after t_lo + E
    const cp = W.sim.slot - 750n;
    W.sim.slot = cp + 730n;
    const plan = A.wal.planPayment({ to: { kind: 'address', address: new PublicKey(randomBytes(platformCsprng, 32)).toBase58() }, amountLamports: 250_000_000n });
    const tLos: bigint[] = [];
    const pp = await A.wal.prepare(plan, { confirmExactExit: true });
    setTimeout(() => { W.sim.endEpoch(); W.sim.slot -= 700n; }, 300);
    await A.wal.send(pp, { mode: 'discreet', waitLandingMs: 200, discreetPollMs: 100, via: async (b) => {
      const st = decodeSubmission(b).statement;
      tLos.push(new DataView(st.buffer, st.byteOffset).getBigUint64(8 * 26, true));
    } }).catch(() => null);
    expect(tLos.length).toBeGreaterThan(0);
    expect(tLos[0]).toBeGreaterThan(cp);
  }, 600_000);

  it('a pending attempt is kept until the synced windows pass its t_hi, whatever the clock says (no deletion of a note that may have landed)', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const plan = A.wal.planPayment({ to: { kind: 'address', address: new PublicKey(randomBytes(platformCsprng, 32)).toBase58() }, amountLamports: 250_000_000n });
    W.sim.landVjs = () => { throw new Error('dropped'); };
    const sentEvents = () => A.events.filter((e) => e.kind === 'transactionSent').length;
    await expect(A.wal.send(await A.wal.prepare(plan, { confirmExactExit: true }), { waitLandingMs: 500 })).rejects.toThrow(/ask the user/);
    // the first attempt and at most two automatic retries: three submissions, never a fourth
    expect(sentEvents()).toBe(3);
    expect(W.requests.filter((r) => r.body && r.url.includes('/api/v2/relay')).length).toBe(3);
    const pending = () => A.wal.vault().all().filter((e) => e.status === 'pending' && (e.type === 'vjs-attempt' || e.id.startsWith('out:'))).length;
    const before = pending();
    expect(before).toBeGreaterThan(0);
    W.sim.slot += 100_000n; // the clock runs far past t_hi, the mirror has no new completed window
    await A.wal.sync();
    expect(pending()).toBe(before);
    W.sim.endEpoch(); W.sim.endEpoch(); W.sim.endEpoch();
    await A.wal.sync();
    expect(pending()).toBe(0);
  }, 600_000);
  it('a discreet verdict is never sent immediately; the discreet send goes out marked discreet', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 120_000_000n });
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 120_000_000n });
    plan.guard = { ...plan.guard, verdict: 'discreet' };
    // the clock early in the newest checkpoint's epoch, where the relayer accepts a discreet statement (t_lo + E)
    W.sim.slot -= 700n;
    const pp = await A.wal.prepare(plan);
    await expect(A.wal.send(pp)).rejects.toThrow(/guard/);
    expect(W.requests.some((r) => r.body)).toBe(false);
    // (WP10d: a held discreet job is followed until its t_hi; the sim never releases it, so the wait is bounded here)
    const sent = A.wal.send(pp, { mode: 'discreet', waitLandingMs: 200, queueWaitMs: 1_000 }).catch(() => null);
    await sent;
    const posts = W.requests.filter((r) => r.body);
    expect(posts.length).toBeGreaterThan(0);
    for (const p of posts) expect(p.body![1]).toBe(1); // mode byte: discreet
  }, 600_000);
  it('M19 at the wallet: a failed local backup write stops the deposit signature, the request and the handoff', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    let signed = 0;
    const signer = { address: oneTime.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => { signed++; return W.sim.deposit(oneTime.toBytes(), door, x); } };
    A.medium.fail = true;
    await expect(A.wal.deposit(1_000_000_000n, signer)).rejects.toThrow();
    expect(signed).toBe(0);
    A.medium.fail = false;
    await A.wal.deposit(1_000_000_000n, signer);
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    B.medium.fail = true;
    await expect(B.wal.createRequest({ amountLamports: 120_000_000n })).rejects.toThrow();
    B.medium.fail = false;
    const req = await B.wal.createRequest({ amountLamports: 120_000_000n });
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 120_000_000n });
    const pp = await A.wal.prepare(plan);
    A.medium.fail = true;
    await expect(A.wal.send(pp, { waitLandingMs: 200 })).rejects.toThrow();
    expect(W.requests.some((r) => r.body)).toBe(false);
  }, 600_000);
  it('M19 ordering: with a slow backup medium, every submission leaves only after its backup write completed', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 120_000_000n });
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 120_000_000n });
    const pp = await A.wal.prepare(plan);
    const done: number[] = [];
    const orig = A.medium.write.bind(A.medium);
    A.medium.write = async (b: Uint8Array) => { await new Promise((r) => setTimeout(r, 300)); await orig(b); done.push(performance.now()); };
    await A.wal.send(pp, { waitLandingMs: 30_000 });
    const post = W.requests.find((r) => r.body)!;
    expect(done.length).toBeGreaterThan(0);
    expect(Math.min(...done)).toBeLessThan(post.at);
  }, 600_000);
  it('a live pool: a sync while a VJS sits in the open epoch succeeds; a forged checkpoint is refused', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 120_000_000n });
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 120_000_000n })), { waitLandingMs: 30_000 });
    await expect(B.wal.sync()).resolves.toBeDefined(); // the VJS is on chain, its epoch not completed yet
    W.sim.endEpoch();
    await B.wal.sync();
    expect(B.wal.balance().v2.lamports).toBe(120_000_000n);
    // a mirror showing more VJS than the pool accumulator is refused
    const E = W.mk(); await E.wal.create();
    W.sim.accIndex -= 1n;
    await expect(E.wal.sync()).rejects.toThrow(/accumulator/);
    W.sim.accIndex += 1n;
    // a mirror that forges the next checkpoint's root is caught against the chain's checkpoint table
    const C = W.mk(); await C.wal.create();
    W.sim.endEpoch();
    const last = W.sim.epochs.get(W.sim.epoch - 1n)!;
    const ck = last[last.length - 1];
    ck.set(new Uint8Array(32).fill(5), ck.length - 32);
    await expect(C.wal.sync()).rejects.toThrow(/checkpoint/);
    // without the chain's table, the synced leaves alone still refuse the forged root
    const D = W.mk({ noRow: true }); await D.wal.create();
    await expect(D.wal.sync()).rejects.toThrow(/synced leaves/);
  }, 600_000);

  it('a cancel that lands while the proof is computing discards it: nothing reaches the relayer (X12)', async () => {
    const W = world();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const inner = createProverClient(inlineBackend(w));
    // a worker that finishes its proof even though the cancel came first (the race the wallet must handle)
    const gated: ProverClient = { start(req) { const j = inner.start(req); return { id: j.id, done: gate.then(() => j.done), cancel: () => {}, get cancelled() { return false; } }; } };
    const A = W.mk({ prover: gated }); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 120_000_000n });
    const pp = await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 120_000_000n }));
    const sending = A.wal.send(pp, { waitLandingMs: 2_000 });
    await new Promise((r) => setTimeout(r, 20));
    pp.cancel();
    release();
    await expect(sending).rejects.toThrow(/cancelled/);
    expect(W.requests.some((r) => r.body)).toBe(false);
    expect(W.sim.landed.length).toBe(0);
  }, 600_000);

  it('more than 1 SOL of unbacked notes blocks new notes until a restore test passes (X14)', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = async (door: bigint) => {
      const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
      return A.wal.deposit(door, { address: oneTime.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(oneTime.toBytes(), d, x) });
    };
    await dep(1_000_000_000n);
    expect(A.wal.balance().backup.blockNewNotes).toBe(false);
    await dep(500_000_000n);
    expect(A.wal.balance().backup.blockNewNotes).toBe(true);
    await expect(dep(500_000_000n)).rejects.toThrow(/back up/);
    await expect(A.wal.createRequest({ amountLamports: 10_000_000n })).rejects.toThrow(/back up/);
    await A.wal.vault().restoreTest();
    expect(A.wal.balance().backup.blockNewNotes).toBe(false);
    await dep(500_000_000n);
  }, 120_000);

  it('migrate_v1 of a held v1 note of 0.1, 1 and 10 SOL: residual first, backup before the v1 proof and the handoff, the note lands in v2; the moved 1 SOL note pays with a real proof', async () => {
    for (const D of [100_000_000n, 1_000_000_000n, 10_000_000_000n]) {
      const W = world();
      const v1 = [{ id: `v1-${D}`, lamports: D }];
      const seen: { recipient: PublicKey; at: number }[] = [];
      let writesAtProve = -1;
      let A!: ReturnType<typeof W.mk>;
      A = W.mk({ v1Notes: () => v1, v1Prover: fakeV1Prover(() => v1, seen, () => { writesAtProve = A.medium.writes.length; }) });
      const B = W.mk();
      await A.wal.create(); await B.wal.create();
      await expect(A.wal.migrate(v1[0].id, { residualShown: false })).rejects.toThrow(/residual/);
      // a failed backup write stops the move before the v1 proof is made or handed over
      A.medium.fail = true;
      await expect(A.wal.migrate(v1[0].id, { residualShown: true })).rejects.toThrow();
      A.medium.fail = false;
      expect(seen.length).toBe(0);
      expect(W.requests.some((r) => r.url.includes('/api/v2/migrate'))).toBe(false);
      const before = A.medium.writes.length;
      const noteId = await A.wal.migrate(v1[0].id, { residualShown: true });
      expect(writesAtProve).toBeGreaterThan(before);
      expect(A.events.some((e) => e.kind === 'migrationSent' && e.lamports === D)).toBe(true);
      expect(W.requests.filter((r) => r.url.includes('/api/v2/migrate')).length).toBe(1);
      for (let i = 0; i < 50 && W.sim.migrations.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(W.sim.migrations).toEqual([{ denomination: D, x: noteId.slice(4) }]);
      W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
      W.setClock(W.sim.unixTs + 400);
      await A.wal.sync();
      const moved = A.wal.notes().filter((n) => n.state === 'ready');
      expect(moved.map((n) => n.v)).toEqual([D]);
      expect(A.wal.balance().v2.ready).toBe(D);
      // the moved note leaves the v1 balance even while the v1 list still names it: never counted or moved twice
      expect(A.wal.balance().v1.lamports).toBe(0n);
      expect(A.wal.balance().totalLamports).toBe(D);
      if (D !== 1_000_000_000n) continue;
      const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
      const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n });
      expect(plan.guard.verdict).toBe('send');
      const res = await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
      expect(res.attempts).toBe(1);
      W.sim.endEpoch();
      await B.wal.sync();
      expect(B.wal.notes().some((n) => n.v === 370_000_000n)).toBe(true);
    }
  }, 900_000);

  it('a claim payment (WP10e: a bearer link): the payer pays a note owned by a one-time key the link carries; the holder claims it into its own note (real proofs, signature checked by the pool)', async () => {
    const W = world();
    // B's first hand-over carries a wrong signature (the right PK): the relayer refuses it, nothing lands
    let corrupt = true;
    const A = W.mk(); const B = W.mk({ wrapRelayer: (r) => ({ ...r, submit: async (body: Uint8Array) => { if (!corrupt) return r.submit(body); corrupt = false; return r.submit(encodeSubmission({ ...decodeSubmission(body), claimSig: new Uint8Array(64).fill(9) })); } }) });
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const plan = A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 250_000_000n });
    expect(plan.guard.verdict).toBe('send');
    const res = await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    expect(res.claimLink).toMatch(/^styx-claim:/);
    // the refund opening was backed up with the handoff
    expect(A.wal.vault().all().some((e) => e.type === 'claim-refund' && e.value === '250000000')).toBe(true);
    W.sim.endEpoch(); W.sim.endEpoch();
    await B.wal.sync();
    // a wrong signature with the right public key never lands (the relayer refuses it before any upload)
    await expect(B.wal.claim(res.claimLink!, { waitLandingMs: 500 })).rejects.toThrow(/did not land/);
    expect(corrupt).toBe(false);
    const landedBefore = W.sim.landed.length;
    // WP10d point 60 (a), a measured residual: from its own link and the public landing data alone (idx, tree g, era)
    // the payer computes the claim note's nullifier S_264(L || 0^12 || rho || psi || idx || g || era), so it sees the
    // redemption land whatever key signs it; only a payee secret committed before the payment can change that
    const lk = decodeClaimLink(res.claimLink!);
    const payerGuesses = Array.from({ length: W.sim.tree.size }, (_, i) => toHex(h.nullifierOfLeaf(lk.cm, lk.rho, lk.psi, BigInt(i), 0n, 0n)));
    expect(payerGuesses.some((g) => W.sim.nullifiers.has(g))).toBe(false);
    const got = await B.wal.claim(res.claimLink!, { waitLandingMs: 30_000 });
    // privacy-2026-11 fix 10: the result says what reached the balance, the link's amount less the fee
    expect(got.credited).toBe(250_000_000n - 650_000n);
    expect(W.sim.landed.length).toBe(landedBefore + 1);
    expect(payerGuesses.filter((g) => W.sim.nullifiers.has(g))).toEqual([W.sim.landed[W.sim.landed.length - 1].nf1]);
    // no wallet signature of the holder: the link's one-time key signs inside the wallet
    expect(B.events.some((e) => e.kind === 'signatureGiven')).toBe(false);
    W.sim.endEpoch();
    await B.wal.sync();
    // the claimed value, less the fee, is now a Styx note of B's own
    expect(B.wal.notes().some((n) => n.v === 250_000_000n - 650_000n && toHex(n.cm!) === toHex(got.cm[0]))).toBe(true);
  }, 900_000);
  it('link payments at the wallet level: claimRefunds() lists them; a claimed link shows claimed; an unclaimed one is refused before expiry and taken back after it, once (real proofs)', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    // link 1 (default expiry), claimed by B
    const planSlot = W.sim.slot;
    const p1 = A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 200_000_000n });
    const r1 = await A.wal.send(await A.wal.prepare(p1), { waitLandingMs: 30_000 });
    // founder 2026-10-16: its short link, on a worker's store (the sealed route itself is tested in shortLink.test.ts)
    const store = createLinkStore({ store: new MemoryStore() });
    const links = shortLinkClient({ origin: 'https://styx.test', post: (b) => store.apply(b), read: (s) => store.get(linkIdHex(s)) });
    const short1 = A.wal.shortLinkSecrets('claim', r1.claimLink!);
    expect(await links.share({ kind: 'claim', text: r1.claimLink!, secrets: short1 })).not.toBeNull();
    W.sim.endEpoch(); crowd(W.sim, 5); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    await B.wal.claim(r1.claimLink!, { waitLandingMs: 30_000 });
    // link 2 (expires one slot past its maturity), which nobody claims
    const p2 = A.wal.planPayment({ to: { kind: 'claim', expiresInSlots: 1 }, amountLamports: 150_000_000n });
    expect(p2.guard.verdict).toBe('send');
    const r2 = await A.wal.send(await A.wal.prepare(p2), { waitLandingMs: 30_000 });
    const short2 = A.wal.shortLinkSecrets('claim', r2.claimLink!);
    expect(await links.share({ kind: 'claim', text: r2.claimLink!, secrets: short2 })).not.toBeNull();
    W.sim.endEpoch();
    await A.wal.sync();
    const list = A.wal.claimRefunds();
    expect(list.length).toBe(2);
    const l1 = list.find((x) => x.lamports === 200_000_000n)!;
    const l2 = list.find((x) => x.lamports === 150_000_000n)!;
    // each entry gives the payer its own bearer link back (to share again), never a wallet of the payee
    expect(l1).toMatchObject({ link: r1.claimLink, landed: true, claimed: true, refunded: false });
    expect(l2).toMatchObject({ link: r2.claimLink, claimed: false, refunded: false });
    // sdkv2-2026-10-17: the default link lives 7 days past its maturity, on the hour grid (claim.ts claimExpiry)
    expect(l1.tExp % CLAIM_EXPIRY_GRID_SLOTS).toBe(0n);
    expect(l1.tExp - planSlot).toBeGreaterThanOrEqual(CLAIM_LIFETIME_SLOTS);
    expect(l1.tExp - planSlot).toBeLessThanOrEqual(CLAIM_LIFETIME_SLOTS + 2_250n + CLAIM_EXPIRY_GRID_SLOTS);
    expect(decodeClaimLink(r1.claimLink!).tExp).toBe(l1.tExp);
    // founder 2026-10-16: the claimed link is done and the wallet deletes its short link; the unclaimed one is kept
    expect(A.wal.shortLinksDone()).toEqual([{ kind: 'claim', text: r1.claimLink }]);
    for (const d of A.wal.shortLinksDone()) expect(await links.remove(A.wal.shortLinkSecrets(d.kind, d.text))).toBe('deleted');
    expect(await links.open(short1.s)).toEqual({ error: 'gone' });
    expect(await links.open(short2.s)).toEqual({ payload: r2.claimLink });
    // sdkv2-2026-10-17, the hard rule, the RECEIVER's view (B claimed link 1): the link, its short link's record and
    // everything the pool shows. Nothing in them names A's public wallet or A's Styx address, and nothing repeats
    // across A's two links, so two receivers comparing their links cannot tell they came from one payer
    {
      const has = (hay: Uint8Array, needle: Uint8Array) => {
        outer: for (let i = 0; i + needle.length <= hay.length; i++) {
          for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
          return true;
        }
        return false;
      };
      const linkBytes = (t: string) => Uint8Array.from(Buffer.from(t.slice('styx-claim:'.length), 'base64url'));
      const wallet = oneTime.toBytes();
      const styxAddress = Uint8Array.from(Buffer.from((await A.wal.staticAddress()).text, 'base64url'));
      const k1 = decodeClaimLink(r1.claimLink!);
      const k2 = decodeClaimLink(r2.claimLink!);
      for (const f of ['oRef', 'key', 'pkB', 'psi', 'r', 'cm', 'rho'] as const) expect(toHex(k1[f]!), f).not.toBe(toHex(k2[f]!));
      const sr1 = A.wal.shortLinkSecrets('claim', r1.claimLink!).r;
      const sr2 = A.wal.shortLinkSecrets('claim', r2.claimLink!).r;
      for (let i = 0; i + 8 <= 32; i++) expect(has(sr2, sr1.subarray(i, i + 8))).toBe(false);
      for (const seen of [linkBytes(r1.claimLink!), linkBytes(r2.claimLink!), sr1, sr2, await store.get(linkIdHex(short2.s))]) {
        expect(has(seen, wallet)).toBe(false);
        expect(has(seen, styxAddress.subarray(5, 37))).toBe(false);
        expect(has(seen, styxAddress.subarray(37, 69))).toBe(false);
      }
      // the public pool data: A's wallet only in its own deposit's transaction; the link payment's creation (found by
      // its cm, as the receiver finds it) is paid and signed by our relayer, to no wallet
      const events = [...W.sim.epochs.values()].flat();
      const ascii = (e: Uint8Array) => String.fromCharCode(...e.subarray(0, 7));
      const withWallet = events.map((e, i) => (has(e, wallet) ? i : -1)).filter((i) => i >= 0);
      expect(withWallet.length).toBeGreaterThan(0);
      for (const i of withWallet) {
        if (ascii(events[i]) === 'P1V2DPR') {
          expect(ascii(events[i - 1])).toBe('P1V2TXS');
          expect(events[i].slice(39, 71)).toEqual(wallet);
          expect(ascii(events[i + 1])).toBe('P1V2DEP');
        } else {
          expect(ascii(events[i])).toBe('P1V2TXS');
          expect(events[i].slice(23, 55)).toEqual(wallet);
          const deposit = ascii(events[i + 1]) === 'P1V2DPR' ? i + 2 : i + 1;
          expect(ascii(events[deposit])).toBe('P1V2DEP');
        }
      }
      const at = events.findIndex((e) => ascii(e) === 'P1V2VJS' && has(e, k1.cm));
      expect(at).toBeGreaterThan(0);
      expect(has(events[at - 1], SUBMITTER)).toBe(true);
      expect(has(events[at - 1], wallet)).toBe(false);
      expect(has(events[at - 1], styxAddress.subarray(5, 37))).toBe(false);
    }
    // before the expiry the wallet refuses the take-back, nothing reaches the relayer
    expect(l2.landed).toBe(true);
    const before = W.requests.length;
    await expect(A.wal.refundClaim(l2.id)).rejects.toThrow(/wait for the expiry/);
    expect(W.requests.length).toBe(before);
    W.sim.endEpoch(); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    // past its expiry no holder can claim link 2 any more (only the take-back works): it is done before the take-back
    expect(A.wal.shortLinksDone().map((x) => x.text).sort()).toEqual([r1.claimLink, r2.claimLink].sort());
    const readyBefore = A.wal.balance().v2.ready + A.wal.balance().v2.maturing.reduce((s, n) => s + n.v, 0n);
    await A.wal.vault().restoreTest();
    const landedBefore = W.sim.landed.length;
    const back = await A.wal.refundClaim(l2.id, { waitLandingMs: 30_000 });
    expect(back.credited).toBe(150_000_000n - 650_000n);
    expect(W.sim.landed.length).toBe(landedBefore + 1);
    W.sim.endEpoch();
    await A.wal.sync();
    expect(A.wal.notes().some((n) => n.v === 150_000_000n - 650_000n && toHex(n.cm!) === toHex(back.cm[0]))).toBe(true);
    const after = A.wal.balance().v2.ready + A.wal.balance().v2.maturing.reduce((s, n) => s + n.v, 0n);
    expect(after - readyBefore).toBe(150_000_000n - 650_000n);
    expect(A.wal.claimRefunds().find((x) => x.id === l2.id)).toMatchObject({ refunded: true, claimed: false });
    expect(A.wal.shortLinksDone().map((x) => x.text).sort()).toEqual([r1.claimLink, r2.claimLink].sort());
    await expect(A.wal.refundClaim(l2.id)).rejects.toThrow(/already taken back/);
    // a holder can no longer claim it after the expiry and the take-back: nothing lands
    const C = W.mk(); await C.wal.create(); await C.wal.sync();
    const landedNow = W.sim.landed.length;
    await expect(C.wal.claim(r2.claimLink!, { waitLandingMs: 500 })).rejects.toThrow();
    expect(W.sim.landed.length).toBe(landedNow);
  }, 900_000);
  it('verify3 F7: a mirror that puts a future slot in its checkpoint is refused, and no unclaimed link is done; the honest windows after it verify again (real proofs)', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    expect(A.wal.syncVerified()).toBe(true);
    const r = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 200_000_000n })), { waitLandingMs: 30_000 });
    W.sim.endEpoch();
    await A.wal.sync();
    expect(A.wal.claimRefunds()).toMatchObject([{ link: r.claimLink, landed: true, claimed: false, refunded: false }]);
    expect(A.wal.shortLinksDone()).toEqual([]);
    // the mirror's checkpoint says a slot far past the link's expiry; the chain's row says the real one
    W.sim.endEpoch({ forgedSlot: W.sim.slot + 10_000_000n });
    await expect(A.wal.sync()).rejects.toThrow(/checkpoint does not match the chain/);
    expect(A.wal.syncVerified()).toBe(false);
    expect(A.wal.shortLinksDone()).toEqual([]);
    // the next honest window verifies again, and the link is still not done (unclaimed, unexpired)
    W.sim.endEpoch();
    await A.wal.sync();
    expect(A.wal.syncVerified()).toBe(true);
    expect(A.wal.shortLinksDone()).toEqual([]);
  }, 900_000);
  it('xlock2: a link payment locked to an X account: its draft joins the take-back entry, the vault gives out the locked text only (the same one), claimed or cancelled its short link is done; only a link payment takes a draft (real proofs)', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    // link 1, locked, claimed by B once K2 came back (here: the draft's own K2)
    const d1 = newLockDraft('loofta', platformCsprng);
    const r1 = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 200_000_000n })), { waitLandingMs: 30_000, xLock: d1 });
    expect(r1.lockedLink).toBe(lockClaimLink(r1.claimLink!, d1));
    expect(unlockClaimLink(readLockedLink(r1.lockedLink!)!, d1.k2)).toBe(r1.claimLink);
    W.sim.endEpoch();
    await A.wal.sync();
    const [c1] = A.wal.claimRefunds();
    // the free link is never given out again for a locked payment; the locked text is, the same as at the send
    expect(c1.link).toBeNull();
    expect(c1.locked).toMatchObject({ text: r1.lockedLink, integrator: 'loofta', cancelled: false });
    expect(toHex(c1.locked!.lockId)).toBe(toHex(d1.lockId));
    expect(A.wal.shortLinksDone()).toEqual([]);
    W.sim.endEpoch(); crowd(W.sim, 5); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    await B.wal.claim(unlockClaimLink(readLockedLink(c1.locked!.text)!, d1.k2)!, { waitLandingMs: 30_000 });
    W.sim.endEpoch();
    await A.wal.sync();
    expect(A.wal.claimRefunds()[0]).toMatchObject({ claimed: true, link: null });
    expect(A.wal.shortLinksDone()).toEqual([{ kind: 'claim', text: r1.lockedLink }]);
    // link 2, locked, its lock cancelled: its short link is done at once (nobody can claim it), the free one never was
    const d2 = newLockDraft('loofta', platformCsprng);
    const r2 = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 150_000_000n })), { waitLandingMs: 30_000, xLock: d2 });
    W.sim.endEpoch();
    await A.wal.sync();
    const c2 = A.wal.claimRefunds().find((c) => c.lamports === 150_000_000n)!;
    expect(c2.locked).toMatchObject({ text: r2.lockedLink, cancelled: false });
    await A.wal.xLockCancelled(c2.id);
    expect(A.wal.claimRefunds().find((c) => c.id === c2.id)!.locked!.cancelled).toBe(true);
    expect(A.wal.shortLinksDone().map((x) => x.text).sort()).toEqual([r1.lockedLink, r2.lockedLink].sort());
    for (const d of A.wal.shortLinksDone()) expect(d.text).not.toContain('styx-claim:');
    await expect(A.wal.xLockCancelled('refund:00')).rejects.toThrow(/no such locked link payment/);
    // a payment to a request takes no draft: refused before anything leaves
    const req = await B.wal.createRequest({ amountLamports: 100_000_000n });
    const landed = W.sim.landed.length;
    const pp = await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 100_000_000n }));
    await expect(A.wal.send(pp, { waitLandingMs: 2_000, xLock: newLockDraft('loofta', platformCsprng) })).rejects.toThrow(/only a link payment/);
    expect(W.sim.landed.length).toBe(landed);
    pp.cancel();
  }, 900_000);
  it('send re-runs the guard before the handoff: a deposit made between plan and send is checked, and holds the user\'s own withdrawal (gate r1 item 6, point 82)', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const one = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: one.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(one.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const own = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    A.wal.connect(own);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 120_000_000n });
    expect(plan.guard.verdict).toBe('send');
    const pp = await A.wal.prepare(plan, { confirmExactExit: true });
    // between the plan and the click: a new deposit of the sender lands and matures, nobody else enters
    const two = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.vault().restoreTest(); // X14: more than 1 SOL unbacked blocks new notes until a restore test passes
    await A.wal.deposit(1_000_000_000n, { address: two.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(two.toBytes(), door, x) });
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    await expect(A.wal.send(pp, { waitLandingMs: 5_000 })).rejects.toThrow(/guard/);
    expect(W.requests.some((r) => r.body && new URL(r.url).pathname === '/api/v2/relay')).toBe(false);
    expect(W.sim.landed.length).toBe(0);
    expect(A.events.filter((e) => e.kind === 'guardHold').length).toBe(1);
  }, 600_000);

  it('the guard runs again after the click, right before the handoff: a deposit landing while the proof runs holds the user\'s own withdrawal (r4, mutant W17, point 82)', async () => {
    const W = world();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const base = createProverClient(inlineBackend(w));
    const prover: ProverClient = { start(req) { const j = base.start(req); return { ...j, done: j.done.then(async (r) => { await held; return r; }) }; } };
    const A = W.mk({ prover });
    await A.wal.create();
    const one = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: one.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(one.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const own = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    A.wal.connect(own);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 120_000_000n });
    expect(plan.guard.verdict).toBe('send');
    const pp = await A.wal.prepare(plan, { confirmExactExit: true });
    const sending = A.wal.send(pp, { waitLandingMs: 5_000 }); // the click: the first guard check passes
    sending.catch(() => {});
    // while the proof runs: a new deposit of the sender lands and matures, nobody else enters
    const two = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.vault().restoreTest();
    await A.wal.deposit(1_000_000_000n, { address: two.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(two.toBytes(), door, x) });
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    release();
    await expect(sending).rejects.toThrow(/guard/);
    expect(W.requests.some((r) => r.body && new URL(r.url).pathname === '/api/v2/relay')).toBe(false);
    expect(W.sim.landed.length).toBe(0);
  }, 600_000);

  it('a declared exchange inflow reaches the guard: an exit of the same amount (within F) holds (gate r1 item 6)', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const one = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: one.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(one.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const to = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    A.wal.connect(to); // point 82: the guard holds the user's own withdrawal
    expect(A.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 250_000_000n }).guard.verdict).toBe('send');
    await A.wal.declareInflow({ amountLamports: 250_000_000n, time: W.sim.unixTs - 3_600 });
    const held = A.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 250_000_000n });
    expect(held.guard.verdict).toBe('hold');
    expect(held.guard.reasons.map((r) => r.code)).toContain('exchange-inflow');
  }, 600_000);
});

describe('M19 (iii) and (iv): a static X-Wing address (real proofs)', () => {
  it('a failed backup write refuses the address; kill after the address is shown, pay it, restore: the words alone detect it, the backed-up beta_d spends it', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create();
    const { words } = await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    // (iv) a failed backup write refuses the address as it refuses a note
    B.medium.fail = true;
    await expect(B.wal.staticAddress()).rejects.toThrow();
    B.medium.fail = false;
    expect(B.wal.vault().all().some((e) => e.type === 'static')).toBe(false);
    const addr = await B.wal.staticAddress();
    expect(B.events.some((e) => e.kind === 'backupWritten')).toBe(true);
    // everlasting mode: beta_d is fresh, never derived from the words
    expect(B.wal.vault().get(`static:${addr.d}`)!.data.beta).not.toBe(toHex(betaStatic(msFromWords(words), addr.d)));
    const backup = (await B.medium.read())!;
    // the device dies right after the address is shown: B is dropped here
    const plan = A.wal.planPayment({ to: { kind: 'static', text: addr.text }, amountLamports: 370_000_000n });
    expect(plan.route.route).toBe('v2');
    expect(plan.guard.verdict).toBe('send');
    const res = await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    expect(res.attempts).toBe(1);
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);

    // the words alone detect the payment but cannot spend it (positive control of the fund-loss statement)
    const C = W.mk();
    await C.wal.restore({ words });
    await C.wal.sync();
    const det = C.wal.vault().all().filter((e) => e.type === 'static-detected');
    expect(det.map((e) => BigInt(e.data.v))).toEqual([370_000_000n]);
    expect(C.wal.balance().v2.lamports).toBe(0n);
    // the backed-up beta_d makes the detected payment a note
    await C.wal.restore({ words, backups: [backup] });
    await C.wal.sync();
    expect(C.wal.balance().v2.lamports).toBe(370_000_000n);

    // words plus the latest backup: the payment is found and spent with a real proof
    const D = W.mk();
    await D.wal.restore({ words, backups: [backup] });
    await D.wal.sync();
    expect(D.wal.balance().v2.ready).toBe(370_000_000n);
    await A.wal.vault().restoreTest(); // A holds more than 1 SOL unbacked: new notes wait for a checked backup
    const back = await A.wal.createRequest({ amountLamports: 100_000_000n });
    const p2 = D.wal.planPayment({ to: { kind: 'request', text: back.text }, amountLamports: 100_000_000n });
    expect(p2.guard.verdict).toBe('send');
    const r2 = await D.wal.send(await D.wal.prepare(p2), { waitLandingMs: 30_000 });
    expect(r2.attempts).toBe(1);
    W.sim.endEpoch();
    await A.wal.sync();
    expect(A.wal.notes().some((n) => n.v === 100_000_000n)).toBe(true);
  }, 900_000);
});

describe('self-submission when our relayer refuses (SD 8 "Refusal", real proofs)', () => {
  it('after the relayer drops every attempt, the wallet shows the four costs, backs up and funds a fresh key, re-proves with it as submitter and lands the payment itself', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const orig = W.sim.landVjs.bind(W.sim);
    W.sim.landVjs = () => { throw new Error('refused by our relayer'); };
    const req1 = await B.wal.createRequest({ amountLamports: 370_000_000n });
    const p1 = A.wal.planPayment({ to: { kind: 'request', text: req1.text }, amountLamports: 370_000_000n });
    await expect(A.wal.send(await A.wal.prepare(p1), { waitLandingMs: 300 })).rejects.toThrow(/ask the user/);
    W.sim.landVjs = orig;

    const costs = A.wal.selfSubmitCosts();
    expect(costs.lines.length).toBe(4);
    expect(costs.fundLamports).toBe(1_240_648_680n);
    const req2 = await B.wal.createRequest({ amountLamports: 370_000_000n });
    const p2 = A.wal.planPayment({ to: { kind: 'request', text: req2.text }, amountLamports: 370_000_000n });
    const order: string[] = [];
    const fund = async (key: string, lamports: bigint) => {
      order.push('fund');
      expect(A.wal.vault().get(`selfkey:${key}`)).toBeDefined(); // backed up before it is funded
      expect(lamports).toBe(costs.fundLamports);
    };
    let signer: Keypair | null = null;
    const run = async (sub: Parameters<typeof W.sim.landVjs>[0], kp: Keypair) => { order.push('run'); signer = kp; return W.sim.landVjs(sub, kp.publicKey.toBytes()); };
    await expect(A.wal.selfSubmit(p2, { costsShown: false, fund, run })).rejects.toThrow(/four costs/);
    expect(order).toEqual([]);
    const relayed = W.requests.filter((r) => r.url.includes('/api/v2/relay')).length;
    const res = await A.wal.selfSubmit(p2, { costsShown: true, fund, run, waitLandingMs: 30_000 });
    expect(res.attempts).toBe(1);
    expect(order).toEqual(['fund', 'run']);
    // nothing went through our relayer; the proof binds the fresh key (the sim verifies the digest under it)
    expect(W.requests.filter((r) => r.url.includes('/api/v2/relay')).length).toBe(relayed);
    expect(signer).not.toBeNull();
    W.sim.endEpoch();
    await B.wal.sync();
    expect(B.wal.notes().some((n) => n.v === 370_000_000n)).toBe(true);
  }, 900_000);
});

describe('sweep_migrate: the wallet call (founder 2026-10-04 point 25)', () => {
  it('each pending move hands over the era stored with it and its own X, once; a landed move asks for nothing', async () => {
    const W = world();
    const v1 = [{ id: 'v1-s', lamports: 1_000_000_000n }];
    const A = W.mk({ v1Notes: () => v1, v1Prover: fakeV1Prover(() => v1) });
    await A.wal.create();
    const id = await A.wal.migrate('v1-s', { residualShown: true });
    expect(A.wal.vault().get(id)!.data.era).toBe('0');
    // a pending move recorded under another era (SD 7.5: a PDA of an era that an emergency era replaced)
    const xOld = 'ab'.repeat(32).replace(/^ab/, '01');
    await A.wal.vault().writePending([{ id: `mig:${xOld}`, type: 'migration', value: '100000000', clear: { kind: 'never' }, data: { x: xOld, era: '7', door: '100000000', address: `mig:${xOld}` } }]);
    const asked = await A.wal.sweepMigrations();
    expect(asked.sort()).toEqual([id, `mig:${xOld}`].sort());
    const bodies = W.requests.filter((r) => r.url.endsWith('/api/v2/sweep')).map((r) => decodeSweep(r.body!));
    expect(bodies.map((b) => [b.era, Buffer.from(b.x).toString('hex')]).sort()).toEqual([[0n, id.slice(4)], [7n, xOld]].sort());
    expect(A.events.filter((e) => e.kind === 'sweepRequested').length).toBe(2);
    expect(A.events.some((e) => e.kind === 'routeNotice')).toBe(true);
    // the first move lands (simpool lands vp_migrate_v1) and the next sync finds it: only the other one stays pending
    for (let i = 0; i < 50 && W.sim.migrations.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    W.sim.endEpoch();
    await A.wal.sync();
    expect(await A.wal.sweepMigrations()).toEqual([`mig:${xOld}`]);
  }, 120_000);
});

// WP10f item 2 (founder points 75 to 77; forensics pass 2: 10M + 50M doors from one wallet in the same second
// published the amount): this replaces the single approval for several doors of founder point 22
describe('one door per deposit action (WP10f item 2, replaces point 22)', () => {
  it('depositMany of several doors is refused before any secret is written or the signer asked; one door is a deposit', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    let asked = 0;
    const before = A.wal.vault().all().length;
    const err = await A.wal.depositMany([500_000_000n, 200_000_000n, 50_000_000n], {
      address: oneTime.toBase58(),
      sendDeposit: async () => { asked++; return 'x'; },
      sendDeposits: async (items) => { asked++; return items.map(() => 'x'); },
    }).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe('deposit-split');
    expect(asked).toBe(0);
    expect(A.wal.vault().all().length).toBe(before);
    const sigs = await A.wal.depositMany([500_000_000n], { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    expect(sigs.length).toBe(1);
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    expect(A.wal.balance().v2.ready).toBe(500_000_000n);
    // a door outside the list is refused before anything is written
    await expect(A.wal.depositMany([3_000_000n], { address: oneTime.toBase58(), sendDeposit: async () => 'x' })).rejects.toThrow(/doors/);
  }, 120_000);

  it('a single-door depositMany refuses before any signature with more than 1 SOL unbacked (M19, X14)', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    const second = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.depositMany([2_000_000_000n], { address: oneTime.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(oneTime.toBytes(), d, x) });
    expect(A.wal.balance().backup.blockNewNotes).toBe(true);
    let asked = 0;
    const before = A.wal.vault().all().length;
    const err = await A.wal.depositMany([500_000_000n], { address: second.toBase58(), sendDeposit: async () => { asked++; return 'x'; } }).catch((e: unknown) => e);
    expect((err as { name?: string }).name).toBe('PlanError');
    expect((err as { code?: string }).code).toBe('backup');
    expect(asked).toBe(0);
    expect(A.wal.vault().all().length).toBe(before);
  }, 120_000);
});

describe('WP10c: the wallet follows its job on the worker (the live flood of 2026-10-06)', () => {
  async function ready() {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const to = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    const plan = A.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 250_000_000n });
    return { W, A, plan };
  }
  it('a job queued longer than the landing wait is waited for (no second proof while the worker says queued or running), with its position shown', async () => {
    const { W, A, plan } = await ready();
    const orig = W.sim.landVjs.bind(W.sim);
    let flows = 0;
    W.sim.landVjs = ((sub: Submission, k: Uint8Array) => { flows++; return new Promise<string>((ok) => setTimeout(() => ok(orig(sub, k)), 2_500)); }) as unknown as typeof W.sim.landVjs;
    const res = await A.wal.send(await A.wal.prepare(plan, { confirmExactExit: true }), { waitLandingMs: 500, statusPollMs: 100 });
    expect(res.attempts).toBe(1);
    expect(flows).toBe(1);
    expect(A.events.some((e) => e.kind === 'queued')).toBe(true);
  }, 600_000);
  it('a job the worker refuses or fails is proved again at once, not after the whole landing wait', async () => {
    const { W, A, plan } = await ready();
    const orig = W.sim.landVjs.bind(W.sim);
    let drop = 1;
    W.sim.landVjs = (sub, k) => { if (drop-- > 0) throw new Error('flow cut'); return orig(sub, k); };
    const t0 = Date.now();
    const res = await A.wal.send(await A.wal.prepare(plan, { confirmExactExit: true }), { waitLandingMs: 120_000, statusPollMs: 100 });
    expect(res.attempts).toBe(2);
    expect(Date.now() - t0).toBeLessThan(60_000);
  }, 600_000);
});
