/**
 * End to end in one process: two wallets, our relayer and our mirror behind
 * their HTTP handlers, the real v2 wasm prover and verifier, an in-process pool.
 * Deposit, maturity, request, guard, proof before the click, send, landing,
 * receipt by the payee; M10 network hygiene over every request made; cancel.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { createProverClient, inlineBackend } from '../src/prover/client.js';
import { createStyxWallet, type StyxEvent } from '../src/wallet.js';
import { createRelayer } from '../src/relayer/index.js';
import { handleMirror, handleRelay } from '../src/server/handlers.js';
import { httpMirror, httpRelayer, type FetchLike } from '../src/transport/http.js';
import { MemoryMedium, MemoryStore } from '../src/vault.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { toHex } from '../src/felt.js';
import { PROFILE_V48 } from '../src/constants.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();

function world() {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example', 'https://rpc-b.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V48),
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), sleep: async () => {},
  });
  const mirror = sim.mirror();
  const requests: { url: string; body?: Uint8Array; at: number }[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    requests.push({ url, body: init?.body, at: performance.now() });
    const u = new URL(url);
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(relayer, SUBMITTER, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : await handleMirror(mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  let clock = sim.unixTs;
  const mk = (o: { noRow?: boolean } = {}) => {
    const events: StyxEvent[] = [];
    const medium = new MemoryMedium('usb');
    const wal = createStyxWallet({
      w, storage: new MemoryStore(), media: [medium], mirror: httpMirror('https://styx.test', fetchFn),
      relayer: httpRelayer('https://styx.test', fetchFn), prover: createProverClient(inlineBackend(w)), chain: o.noRow ? { ...sim.chain(), checkpointRow: undefined } : sim.chain(),
      pool: { config: sim.config, deployment: sim.deployment }, now: () => clock,
    });
    wal.on((e) => events.push(e));
    return { wal, events, medium };
  };
  return { sim, requests, mk, setClock: (t: number) => { clock = t; } };
}

/** 25 distinct foreign depositors, then epochs close so every deposit is mature. */
function crowd(sim: SimPool, n = 25) {
  for (let i = 0; i < n; i++) sim.deposit(randomBytes(platformCsprng, 32), 500_000_000n, randomBytes(platformCsprng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b)));
}

describe('end to end: deposit, request, guard, prove before the click, send, receive', () => {
  it('a 0.37 SOL internal payment lands and the payee finds the note; M10 holds over every request', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch();
    crowd(W.sim);
    W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    expect(A.wal.balance().v2.ready).toBe(1_000_000_000n);

    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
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
    expect(A.wal.balance().v2.lamports).toBe(1_000_000_000n - 370_000_000n - plan.fee - plan.abandonLamports);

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

  it('a quiet pool: the guard holds and nothing is sent (principal goal (b))', async () => {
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
    expect(plan.guard.verdict).not.toBe('send');
    await expect(A.wal.prepare(plan).then((pp) => A.wal.send(pp))).rejects.toThrow(/guard/);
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
    const res = await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 3_000 });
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
    await expect(A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 500 })).rejects.toThrow(/ask the user/);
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
    const pp = await A.wal.prepare(plan);
    await expect(A.wal.send(pp)).rejects.toThrow(/guard/);
    expect(W.requests.some((r) => r.body)).toBe(false);
    const sent = A.wal.send(pp, { mode: 'discreet', waitLandingMs: 200 }).catch(() => null);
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
});
