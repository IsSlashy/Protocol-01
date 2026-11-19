/**
 * The integration of the classic /app with the real client core (founder 2026-10-04 points 4, 7, 8, 21, 22, 23):
 * lib/v2/live/adapter.ts over createStyxWallet with the real v2 wasm prover and verifier, our relayer and mirror
 * behind their HTTP handlers, and an in-process pool (pool-core test/simpool.ts). Real proofs throughout.
 */
import { describe, expect, it, vi } from 'vitest';

// Test setup only, a stopgap of the pool-core lane "hold" (finding F12, founder D39 to D49), KEPT by hold part 2
// (2026-11-19): this suite deposits and pays in one go through ten flows (the scheduled send, the moves of v1 notes,
// the quiet-pool notice), which the wallet now holds for up to 40 other deposits and 7 days. Several of its tests state
// what the hold changes on purpose ("leaves at once with the notice"), so moving it to the real hold means writing
// those tests again, with real proofs, not adding a force to each send; it is on the debt list of
// reports/run2-hold.md (B8 and part 2). Until then it runs with the hold pinned open (count draw 0, time draw 0, the
// plain request rule), as packages/pool-core/test/setupLegacyHold.ts does. Nothing shipped changes; the core has no
// such switch. vaultIds.test.ts beside it no longer has this mock: it runs the real hold and forces its sends.
vi.mock('../../../../../packages/pool-core/src/constants', async (orig) => ({
  ...(await orig<Record<string, unknown>>()), HOLD_COUNT_MIN: 0, HOLD_COUNT_SPREAD: 0, HOLD_SPREAD_SECONDS: 1, HOLD_AFTER_REQUEST: 'as-any-deposit',
}));
import { Keypair, PublicKey } from '@solana/web3.js';
import nacl from 'tweetnacl';
import { createProverClient, inlineBackend } from '../../../../../packages/pool-core/src/prover/client';
import { createStyxWallet, type StyxEvent } from '../../../../../packages/pool-core/src/wallet';
import { createRelayer } from '../../../../../packages/pool-core/src/relayer/index';
import { handleMigrate, handleMirror, handleRelay } from '../../../../../packages/pool-core/src/server/handlers';
import { claimSigOk } from '../../../../../packages/pool-core/src/relayer/claimSig';
import { httpMirror, httpRelayer, type FetchLike } from '../../../../../packages/pool-core/src/transport/http';
import { MemoryStore } from '../../../../../packages/pool-core/src/vault';
import { platformCsprng, randomBytes } from '../../../../../packages/pool-core/src/rng';
import { u64le } from '../../../../../packages/pool-core/src/felt';
import { PROFILE_V61 } from '../../../../../packages/pool-core/src/constants';
import { SUBMISSION_BYTES, decodeSubmission } from '../../../../../packages/pool-core/src/relayer/submission';
import { decodeStatement } from '../../../../../packages/pool-core/src/vjs';
import { topUpChoices } from '../../../../../packages/pool-core/src/topup';
import { h, w } from '../../../../../packages/pool-core/test/fixture';
import { SimPool } from '../../../../../packages/pool-core/test/simpool';
import { fakeV1Prover } from '../../../../../packages/pool-core/test/v1fake';
import { liveWallet } from '@/lib/v2/live/adapter';
import { chosenMedium } from '@/lib/v2/live/backupMedia';
import type { RawStore } from '@/lib/v2/live/idbStore';
import { checkFreeAmount } from '@/lib/pay-v2/amount';
import { attackReceiverView } from '../../../../../packages/pool-core/src/adversary';
import { toHex } from '../../../../../packages/pool-core/src/felt';
import { depositPieces, missingFor, scheduleSend, type ScheduleState } from '@/lib/pay-v2/scheduled';
import { sumMatches } from '../../../../../packages/pool-core/src/guard';
import type { DepositSigner } from '@/lib/pay-v2/core';

const SUBMITTER = new PublicKey(new Uint8Array(32).fill(21)).toBytes();
const SOL = 1_000_000_000n;

function rawStore(): RawStore {
  const m = new Map<string, unknown>();
  return {
    getAny: async (k) => m.get(k),
    putAny: async (k, v) => void m.set(k, v),
    get: async (k) => (m.get(k) instanceof Uint8Array ? (m.get(k) as Uint8Array) : undefined),
    put: async (k, v) => void m.set(k, v.slice()),
    delete: async (k) => void m.delete(k),
    keys: async () => [...m.keys()],
  };
}

/** a File System Access file in memory (what showSaveFilePicker hands back) */
function memoryPicker() {
  const file = { bytes: null as Uint8Array | null, writes: 0 };
  const handle = {
    createWritable: async () => {
      const parts: Uint8Array[] = [];
      return { write: async (d: BufferSource) => void parts.push(new Uint8Array(d as ArrayBuffer)), close: async () => { file.bytes = parts[0] ?? null; file.writes++; } };
    },
    getFile: async () => new Blob([file.bytes ? file.bytes.slice().buffer : new ArrayBuffer(0)]),
  };
  return { file, win: { showSaveFilePicker: async () => handle, document: {} } };
}

function world() {
  const sim = new SimPool(w, h);
  const relayer = createRelayer({
    endpoints: ['https://rpc-a.example'], transport: sim.transport(SUBMITTER), view: async () => sim.view(),
    verifyProof: (s) => w.vjs_verify(s.proof, s.statement, sim.deployment, SUBMITTER, PROFILE_V61),
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), sleep: async () => {}, relayerKey: new PublicKey(SUBMITTER), log: () => {},
    claimOk: (s) => claimSigOk(s, (x) => w.vjs_digest(x.proof, x.statement, sim.deployment, SUBMITTER, PROFILE_V61)),
  });
  const mirror = sim.mirror();
  const bodies: Uint8Array[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    if (init?.body) bodies.push(init.body);
    const u = new URL(url);
    const r = u.pathname === '/api/v2/relay'
      ? await handleRelay(relayer, SUBMITTER, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
      : u.pathname === '/api/v2/migrate'
        ? await handleMigrate(relayer, { method: init?.method ?? 'GET', ip: '203.0.113.9', body: init?.body })
        : await handleMirror(mirror, u.searchParams);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(new TextDecoder().decode(b)) };
  };
  let clock = sim.unixTs;
  async function mk(o: { v1?: { id: string; lamports: bigint }[] } = {}) {
    const store = rawStore();
    const picker = memoryPicker();
    const medium = chosenMedium(store, picker.win as never);
    const events: StyxEvent[] = [];
    const core = createStyxWallet({
      w, storage: store, media: [medium], mirror: httpMirror('https://styx.test', fetchFn), relayer: httpRelayer('https://styx.test', fetchFn),
      prover: createProverClient(inlineBackend(w)), chain: sim.chain(), pool: { config: sim.config, deployment: sim.deployment }, now: () => clock,
      // the v1 store keeps listing a moved note (it only learns of the spend later): the core must not count or move it twice
      v1Notes: o.v1 ? () => o.v1! : undefined,
      v1Prover: o.v1 ? fakeV1Prover(() => o.v1!) : undefined,
    });
    core.on((e) => events.push(e));
    const live = await liveWallet({ core, chainParams: await sim.chain().params(), medium, store });
    return { core, live, store, picker, events };
  }
  /** the one-time deposit address the sim credits */
  const signerFor = (sim2: SimPool): DepositSigner => {
    const addr = new PublicKey(randomBytes(platformCsprng, 32));
    return { address: addr.toBase58(), sendDeposit: async (door, x) => sim2.deposit(addr.toBytes(), door, x) };
  };
  const crowd = (n = 25) => { for (let i = 0; i < n; i++) sim.deposit(randomBytes(platformCsprng, 32), 500_000_000n, randomBytes(platformCsprng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b))); };
  // WP10d point 57: the guard counts only the funders that could have paid the amount; the tests that pay up to
  // 10 SOL add funders holding 5 + 5 + 1 SOL each
  const richCrowd = (n = 25) => {
    for (let i = 0; i < n; i++) {
      const who = randomBytes(platformCsprng, 32);
      for (const door of [5_000_000_000n, 5_000_000_000n, 1_000_000_000n]) sim.deposit(who, door, randomBytes(platformCsprng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b)));
    }
  };
  const mature = (o: { rich?: boolean } = {}) => { sim.endEpoch(); crowd(); if (o.rich) richCrowd(); sim.endEpoch(); sim.endEpoch(); clock = sim.unixTs + 400; };
  return { sim, bodies, mk, signer: () => signerFor(sim), crowd, mature, setClock: (t: number) => { clock = t; }, clock: () => clock };
}

/**
 * The adversarial receiver (principal goal (d)) on exactly what the receiver's wallet synced: the amount it got, the
 * landing time, and every deposit of the pool with its public funding address, amount and time. A link = a candidate
 * set below the guard threshold (20) that holds one of the sender's deposit addresses. Also (a): none of the sender's
 * addresses appears in anything the receiver holds.
 */
function receiverLinks(B: { core: ReturnType<typeof createStyxWallet> }, amount: bigint, sender: string[]): { links: number; inVault: number } {
  const evs = B.core.replica.events;
  const deps = evs.filter((e) => e.kind === 'deposit').map((e) => e.kind === 'deposit' ? { address: e.log.migrated ? `mig:${toHex(e.log.x)}` : new PublicKey(e.meta.feePayer).toBase58(), door: e.log.door, time: e.meta.unixTs, g: e.log.tree } : null!);
  const vjs = evs.filter((e) => e.kind === 'vjs');
  const last = vjs[vjs.length - 1];
  if (!last || last.kind !== 'vjs') throw new Error('no payment synced');
  const sets = attackReceiverView({ amount, landingTime: last.meta.unixTs, g: 0, kind: 'internal', poolDeposits: deps, params: B.core.poolParams() });
  const links = sets.filter((c) => c.addresses.length < 20 && c.addresses.some((a) => sender.includes(a))).length;
  const held = JSON.stringify(B.core.vault().all(), (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  return { links, inVault: sender.filter((a) => held.includes(a)).length };
}

describe('the classic /app on the real client core (lib/v2/live)', () => {
  it('first send: setup none, create, the backup written to the picked file and read back, then ready; the static address exists once open', async () => {
    const W = world();
    const A = await W.mk();
    expect(A.live.setup.state()).toBe('none');
    expect(A.live.setup.media().map((m) => m.id)).toEqual(['file', 'download']);
    expect(() => A.live.view().balance()).toThrow();
    const { words } = await A.live.setup.create({ mode: 'everlasting' });
    expect(words.length).toBe(24);
    expect(A.live.setup.state()).toBe('none');
    // before a medium is chosen the core refuses the deposit (nothing irreversible without a backup)
    await expect(A.core.deposit(SOL, W.signer())).rejects.toThrow();
    await A.live.setup.writeBackup('file');
    expect(A.live.setup.state()).toBe('ready');
    expect(A.picker.file.writes).toBeGreaterThan(0);
    expect(A.live.view().address!()).toMatch(/^[A-Za-z0-9_-]{1000,}$/);
    expect(await A.store.getAny('v2:static-address')).toBe(A.live.view().address!());
  }, 120_000);

  it('one amount field, every send through v2 with the amount hidden: 0.1, 1 and 3.7 SOL land; 10.01 SOL is refused in the field and by the core; 10 SOL from door notes alone (5 SOL max) is refused before any proof', async () => {
    const W = world();
    const A = await W.mk(); const B = await W.mk();
    for (const x of [A, B]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
    const v = A.live.view();
    const senderAddrs: string[] = [];
    for (let i = 0; i < 4; i++) { const sg = W.signer(); senderAddrs.push(sg.address); await v.deposit(5n * SOL, sg); }
    W.mature({ rich: true });
    await A.live.sync();
    await A.core.vault().restoreTest();
    expect(v.balance().v2.ready).toBe(20n * SOL);
    const params = v.poolParams();
    // 10.01 SOL: refused in the field before any proof, and by the core's routing
    const field = checkFreeAmount('10.01', { fee: params.F, min: params.V_min, spendable: v.balance().v2.ready });
    expect(field.ok).toBe(false);
    expect(v.planPayment({ to: { kind: 'request', text: (await B.live.view().createRequest({})).text }, amountLamports: 10_010_000_000n, source: 'auto' }).route).toMatchObject({ route: 'refused', reason: 'above-cap' });
    // exactly 10 SOL needs inputs of 10 SOL + F in at most two notes of one tree; door notes are at most 5 SOL and
    // consolidation merges are deferred to v2.1 (founder 2026-10-04 point 25): refused before any proof
    const open10 = (await B.live.view().createRequest({})).text;
    expect(() => v.planPayment({ to: { kind: 'request', text: open10 }, amountLamports: 10n * SOL, source: 'auto' })).toThrow(/not enough ready value in one tree/);
    for (const amount of [100_000_000n, SOL, 3_700_000_000n]) {
      const req = await B.live.view().createRequest({ amountLamports: amount });
      const plan = v.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: amount, source: 'auto' });
      expect(plan.route.route).toBe('v2');
      expect(plan.guard.verdict).not.toBe('hold');
      const before = W.bodies.length;
      const res = await v.send(await v.prepare(plan), { mode: plan.guard.verdict === 'discreet' ? 'discreet' : 'immediate' });
      expect(res.slot).toBeGreaterThan(0n);
      // the amount never travels in clear in what the client hands over
      const le = u64le(amount);
      for (const b of W.bodies.slice(before)) expect(Buffer.from(b).indexOf(Buffer.from(le))).toBe(-1);
      W.sim.endEpoch(); W.crowd(); W.sim.endEpoch();
      W.setClock(W.sim.unixTs + 400);
      await A.live.sync(); await B.live.sync();
      expect(B.core.notes().some((n) => n.v === amount)).toBe(true);
      // the adversarial receiver on what B synced: no link to A's deposit addresses, none of them in B's vault
      expect(receiverLinks(B, amount, senderAddrs)).toEqual({ links: 0, inVault: 0 });
      // what the chain shows for this payment carries no amount out (an internal payment: v_out = 0)
      const last = A.core.replica.events.filter((e) => e.kind === 'vjs').at(-1)!;
      expect(last.kind === 'vjs' && last.meta.vOut).toBe(0n);
    }
  }, 900_000);

  it('a held v1 note of each pool (0.1, 1, 10 SOL) pays through migrate_v1: nothing moves before the click, then the move, the maturity and the guarded send', async () => {
    for (const D of [100_000_000n, SOL, 10n * SOL]) {
      const W = world();
      const v1 = [{ id: `v1-${D}`, lamports: D }];
      const A = await W.mk({ v1 }); const B = await W.mk();
      for (const x of [A, B]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
      W.mature({ rich: true });
      await A.live.sync();
      const v = A.live.view();
      expect(v.balance().v1.lamports).toBe(D);
      const amount = D / 2n;
      const req = await B.live.view().createRequest({ amountLamports: amount });
      const plan = v.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: amount, source: 'auto' });
      expect(plan.route.route).toBe('v2');
      expect(plan.route.migration).toBeTruthy();
      const pp = await v.prepare(plan);
      expect(W.sim.migrations.length).toBe(0);
      const sending = v.send(pp, { mode: 'immediate' });
      for (let i = 0; i < 200 && W.sim.migrations.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(W.sim.migrations.map((m) => m.denomination)).toEqual([D]);
      expect(await A.store.getAny('v2:scheduled-send')).toBeTruthy();
      W.mature({ rich: true });
      await A.live.sync();
      const res = await sending;
      expect(res.slot).toBeGreaterThan(0n);
      W.sim.endEpoch();
      await B.live.sync();
      expect(B.core.notes().some((n) => n.v === amount)).toBe(true);
      expect(v.balance().v1.lamports).toBe(0n);
      for (let i = 0; i < 50 && (await A.store.getAny('v2:scheduled-send')); i++) await new Promise((r) => setTimeout(r, 10));
      expect(await A.store.getAny('v2:scheduled-send')).toBeUndefined();
    }
  }, 900_000);

  it('exactly 10 SOL in the one field: a held 10 SOL v1 note moves on the click, a 0.5 SOL door note joins it, the 10 SOL payment lands with the amount hidden', async () => {
    const W = world();
    const v1 = [{ id: 'v1-10', lamports: 10n * SOL }];
    const A = await W.mk({ v1 }); const B = await W.mk();
    for (const x of [A, B]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
    const v = A.live.view();
    await v.deposit(500_000_000n, W.signer());
    W.mature({ rich: true });
    await A.live.sync();
    const req = await B.live.view().createRequest({ amountLamports: 10n * SOL });
    const plan = v.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 10n * SOL, source: 'auto' });
    expect(plan.route).toMatchObject({ route: 'v2', migration: { v1NoteIds: ['v1-10'] } });
    const before = W.bodies.length;
    const sending = v.send(await v.prepare(plan), { mode: 'immediate' });
    for (let i = 0; i < 200 && W.sim.migrations.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    W.mature({ rich: true });
    await A.live.sync();
    const res = await sending;
    expect(res.slot).toBeGreaterThan(0n);
    const le = Buffer.from(u64le(10n * SOL));
    // the v1 move names its pool (10 SOL, public by construction); the v2 payment's submission never carries 10 SOL
    const submissions = W.bodies.slice(before).filter((b) => b.length === SUBMISSION_BYTES);
    expect(submissions.length).toBeGreaterThan(0);
    for (const b of submissions) {
      // 10 SOL is also the note cap C_note, a public parameter every statement carries (felt 23): that is the only place
      const st = decodeStatement(decodeSubmission(b).statement);
      expect(st.cNote).toBe(10n * SOL);
      expect(st.vOut).toBe(0n);
      const at: number[] = [];
      for (let i = Buffer.from(b).indexOf(le); i !== -1; i = Buffer.from(b).indexOf(le, i + 1)) at.push(i);
      expect(at).toEqual([4 + 8 * 23]);
    }
    W.sim.endEpoch();
    await B.live.sync();
    expect(B.core.notes().some((n) => n.v === 10n * SOL)).toBe(true);
  }, 900_000);

  it('send by link through the classic screens: the link is bound to the payee wallet; another wallet is refused; the bound wallet claims; the payer list shows it claimed', async () => {
    const W = world();
    const A = await W.mk(); const B = await W.mk();
    for (const x of [A, B]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
    const v = A.live.view();
    await v.deposit(SOL, W.signer());
    W.mature();
    await A.live.sync();
    const plan = v.planPayment({ to: { kind: 'claim' }, amountLamports: 250_000_000n, source: 'auto' });
    expect(plan.route.route).toBe('v2');
    const res = await v.send(await v.prepare(plan), { mode: 'immediate' });
    expect(res.claimLink).toMatch(/^styx-claim:/);
    W.sim.endEpoch(); W.sim.endEpoch();
    await A.live.sync(); await B.live.sync();
    // WP10e point 63: a bearer link; the holder's view claims it with the link alone
    await B.live.view().claim!(res.claimLink!);
    W.sim.endEpoch();
    await A.live.sync(); await B.live.sync();
    expect(B.core.notes().some((n) => n.v === 250_000_000n - 650_000n)).toBe(true);
    expect(v.claimRefunds!()).toEqual([expect.objectContaining({ lamports: 250_000_000n, link: res.claimLink, claimed: true })]);
  }, 600_000);

  it('WP10d point 55: every guard decision goes to the local flow record (plan, send, re-check) with its numbers, and no request carries it', async () => {
    const W = world();
    const A = await W.mk(); const B = await W.mk();
    for (const x of [A, B]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
    const v = A.live.view();
    await v.deposit(SOL, W.signer());
    W.mature();
    await A.live.sync(); await B.live.sync();
    const req = await B.live.view().createRequest({ amountLamports: 300_000_000n });
    const plan = v.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n, source: 'auto' });
    expect(plan.guard.verdict).not.toBe('hold');
    const before = W.bodies.length;
    await v.send(await v.prepare(plan), { mode: plan.guard.verdict === 'discreet' ? 'discreet' : 'immediate' });
    const rec = (await v.flowRecord()).filter((r) => r.planId === plan.id);
    expect(rec.map((r) => r.phase)).toEqual(['plan', 'send', 'recheck']);
    for (const r of rec) {
      expect(r.verdict).toBe(plan.guard.verdict);
      expect(r.crowd).toBe(plan.guard.crowd);
      expect(r.threshold).toBe(20);
      expect(r.reasons.map((x) => x.code)).toContain('crowd');
      expect(typeof r.at).toBe('number');
    }
    // the record never leaves: no body sent to the relayer or the mirror holds its words
    const sent = W.bodies.slice(before).map((b) => Buffer.from(b).toString('latin1'));
    for (const b of sent) for (const word of ['guardDecision', 'crowd', 'threshold', plan.id]) expect(b.includes(word)).toBe(false);
    // a quiet pool (point 82): the send is not held; the small crowd is recorded with its blocking reasons and the notice
    const quiet = world();
    const Q = await quiet.mk(); const R = await quiet.mk();
    for (const x of [Q, R]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
    await Q.live.view().deposit(SOL, quiet.signer());
    quiet.sim.endEpoch(); quiet.sim.endEpoch(); quiet.sim.endEpoch(); quiet.setClock(quiet.sim.unixTs + 400);
    await Q.live.sync();
    const req2 = await R.live.view().createRequest({ amountLamports: 300_000_000n });
    const held = Q.live.view().planPayment({ to: { kind: 'request', text: req2.text }, amountLamports: 300_000_000n, source: 'auto' });
    expect(held.guard).toMatchObject({ verdict: 'send', notice: true });
    const hrec = (await Q.live.view().flowRecord()).filter((r) => r.planId === held.id);
    expect(hrec).toHaveLength(1);
    expect(hrec[0]).toMatchObject({ phase: 'plan', verdict: 'send', threshold: 20 });
    expect(hrec[0].crowd).toBeLessThan(20);
    expect(hrec[0].reasons.some((x) => x.blocking)).toBe(true);
  }, 300_000);

  it('a plan that must move a v1 note first still carries the real guard verdict: in a quiet pool, the notice (point 82)', async () => {
    const W = world();
    const A = await W.mk({ v1: [{ id: 'v1-q', lamports: SOL }] }); const B = await W.mk();
    for (const x of [A, B]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
    W.sim.endEpoch(); W.sim.endEpoch(); W.setClock(W.sim.unixTs + 400);
    await A.live.sync();
    const req = await B.live.view().createRequest({ amountLamports: 300_000_000n });
    const plan = A.live.view().planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n, source: 'auto' });
    expect(plan.route.migration).toBeTruthy();
    expect(plan.guard).toMatchObject({ verdict: 'send', notice: true });
    expect(plan.guard.crowd).toBeLessThan(plan.guard.threshold);
  }, 120_000);

  it('scheduled send: the deposit, a wait on maturity (the core answers refused-insufficient), then the guarded send; a reload resumes it with no deposit', async () => {
    const W = world();
    const A = await W.mk(); const B = await W.mk();
    for (const x of [A, B]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
    const v = A.live.view();
    const req = await B.live.view().createRequest({ amountLamports: 400_000_000n });
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: v, signer: W.signer(), to: { kind: 'request', text: req.text }, amountLamports: 400_000_000n, pieces: [500_000_000n], onState: (s) => states.push(s), recheckMs: 20 });
    for (let i = 0; i < 200 && !states.some((s) => s.phase === 'waiting'); i++) await new Promise((r) => setTimeout(r, 10));
    expect(states.some((s) => s.phase === 'waiting')).toBe(true);
    expect(states.some((s) => s.phase === 'failed')).toBe(false);
    // "reload": the first schedule is cancelled while waiting; a resumed one (pieces []) completes it
    run.cancel();
    await run.done;
    W.mature();
    await A.live.sync();
    const resumed: ScheduleState[] = [];
    const again = scheduleSend({ wallet: v, signer: { address: '', sendDeposit: async () => { throw new Error('no deposit on resume'); } }, to: { kind: 'request', text: req.text }, amountLamports: 400_000_000n, pieces: [], onState: (s) => resumed.push(s), recheckMs: 20 });
    await again.done;
    expect(resumed.at(-1)?.phase).toBe('sent');
    W.sim.endEpoch();
    await B.live.sync();
    expect(B.core.notes().some((n) => n.v === 400_000_000n)).toBe(true);
  }, 600_000);

  // WP10f item 2 (founder points 75 to 77 and 83; forensics pass 2: 10M + 50M doors from one wallet in the same second
  // published the amount): this replaces the single approval for all the doors of founder point 22
  it('scheduled send of several doors: ONE door now, the next one only after a random wait of 1 to 6 hours, never several at once (WP10f item 2)', async () => {
    const W = world();
    const A = await W.mk(); const B = await W.mk();
    for (const x of [A, B]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
    const v = A.live.view();
    const req = await B.live.view().createRequest({ amountLamports: 600_000_000n });
    const addr = new PublicKey(randomBytes(platformCsprng, 32));
    const single: bigint[] = [];
    const batches: number[] = [];
    const signer: DepositSigner = {
      address: addr.toBase58(),
      sendDeposit: async (door, x) => { single.push(door); return W.sim.deposit(addr.toBytes(), door, x); },
      sendDeposits: async (items) => { batches.push(items.length); return items.map((it) => W.sim.deposit(addr.toBytes(), it.door, it.x)); },
    };
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: v, signer, to: { kind: 'request', text: req.text }, amountLamports: 600_000_000n, pieces: [500_000_000n, 200_000_000n], onState: (st) => states.push(st), recheckMs: 20 });
    for (let i = 0; i < 300 && !states.some((st) => st.phase === 'depositing' && st.n === 2 && st.nextInSeconds !== undefined); i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 200));
    expect(batches).toEqual([]);
    expect(single).toEqual([500_000_000n]);
    const wait = states.find((st) => st.phase === 'depositing' && st.n === 2 && st.nextInSeconds !== undefined) as { nextInSeconds: number } | undefined;
    expect(wait?.nextInSeconds).toBeGreaterThanOrEqual(3_600);
    expect(wait?.nextInSeconds).toBeLessThanOrEqual(6 * 3_600);
    // the core refuses two doors from one wallet at once whatever the caller does
    await expect(v.depositMany!([10_000_000n, 5_000_000n], signer)).rejects.toThrow(/several doors/);
    run.cancel();
    await run.done;
    expect(single).toEqual([500_000_000n]);
  }, 300_000);

  it('a quiet pool (point 82): the scheduled send leaves at once with the notice; the user\'s own withdrawal is held and nothing of it reaches the relayer', async () => {
    const W = world();
    const A = await W.mk(); const B = await W.mk();
    for (const x of [A, B]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
    const v = A.live.view();
    await v.deposit(SOL, W.signer());
    W.sim.endEpoch(); W.sim.endEpoch(); W.sim.endEpoch(); W.setClock(W.sim.unixTs + 400);
    await A.live.sync();
    const req = await B.live.view().createRequest({ amountLamports: 300_000_000n });
    const plan = v.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n, source: 'auto' });
    expect(plan.guard).toMatchObject({ verdict: 'send', notice: true });
    // the user's own withdrawal (to the connected wallet) keeps the exit guard: held, nothing of it is sent
    const own = new PublicKey(randomBytes(platformCsprng, 32)).toBase58();
    A.core.connect(own);
    const exit = v.planPayment({ to: { kind: 'address', address: own }, amountLamports: 300_000_000n, source: 'auto' });
    expect(exit.guard.verdict).toBe('hold');
    const before = W.bodies.length;
    await expect(v.prepare(exit, { confirmExactExit: true })).rejects.toThrow(/guard/);
    expect(W.bodies.length).toBe(before);
    // the send to the request: the scheduled send leaves at once, no wait for the crowd
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: v, signer: W.signer(), to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n, pieces: [], onState: (s) => states.push(s), recheckMs: 20 });
    await run.done;
    expect(states.some((s) => s.phase === 'waiting')).toBe(false);
    expect(states.at(-1)?.phase).toBe('sent');
  }, 300_000);

  // verify:integrate r1: the first send from an empty private balance takes its top-up from the very call the screen
  // makes (depositPieces of missingFor), never from hand-picked pieces. A VJS spends at most two notes of one tree, so
  // the top-up is at most two doors; a top-up that adds up to the payment (SD 9) leaves only once the crowd shows it.
  const FIRST: [string, bigint[]][] = [['0.4', [SOL]], ['3.7', [5n * SOL]], ['7', [5n * SOL, 5n * SOL]]];
  for (const [sol, expected] of FIRST) it(`first send of ${sol} SOL from an empty private balance: the screen's own top-up (at most two doors) makes it feasible and it leaves through the guard, with no receiver link`, async () => {
    const amount = BigInt(Math.round(Number(sol) * 1e9));
    const W = world();
    const A = await W.mk(); const B = await W.mk();
    for (const x of [A, B]) { await x.live.setup.create({ mode: 'everlasting' }); await x.live.setup.writeBackup('file'); }
    const v = A.live.view();
    const to = { kind: 'request' as const, text: (await B.live.view().createRequest({ amountLamports: amount })).text };
    const p = A.core.poolParams();
    const pieces = depositPieces(v, missingFor({ amount, fee: p.F, ready: 0n, maturing: 0n }), { amountLamports: amount });
    // privacy-2026-11 fix 2: the top-up is drawn among the core's quiet choices; the smallest is still the one above
    const choices = topUpChoices({ amountLamports: amount, params: p, notes: [] });
    expect(choices![0]).toEqual(expected);
    expect(choices).toContainEqual(pieces);
    const sum = pieces!.reduce((s, d) => s + d, 0n);
    expect(sum).toBeGreaterThanOrEqual(amount + p.F);
    const telling = sumMatches(sum, amount, p) || pieces!.some((d) => sumMatches(d, amount, p));
    const signer = W.signer();
    const states: ScheduleState[] = [];
    // WP10f item 2: the second door goes 1 to 6 hours after the first (the core refuses it sooner); here the wait is
    // shortened in real time and the wallet clock moved on by the hour the core asks for
    const sv = { ...v, depositSpreadSeconds: () => 0.05, deposit: async (d: bigint, sg: DepositSigner) => { const r = await v.deposit(d, sg); W.setClock(W.clock() + 3_700); return r; } };
    const run = scheduleSend({ wallet: sv, signer, to, amountLamports: amount, pieces: pieces!, onState: (s) => states.push(s), recheckMs: 20 });
    for (let i = 0; i < 300 && !states.some((s) => s.phase === 'waiting' || s.phase === 'failed'); i++) await new Promise((r) => setTimeout(r, 10));
    expect(states.some((s) => s.phase === 'failed')).toBe(false);
    // (WP10d point 57: a top-up that does not tell needs funders able to pay the amount; a telling one waits for the
    // 22 funders below, who show the same sum and can pay it)
    W.mature({ rich: !telling }); await A.live.sync();
    await A.core.vault().restoreTest();
    // point 82: even a top-up that adds up to the payment (only two doors cover it) no longer waits for other funders
    // to show the same sum: the plan carries the notice and leaves once a checkpoint holds the deposit
    if (telling) expect(v.planPayment({ to, amountLamports: amount, source: 'auto' }).guard).toMatchObject({ verdict: 'send', notice: true });
    const done = await Promise.race([run.done.then(() => 'done'), new Promise((r) => setTimeout(() => r('timeout'), 120_000))]);
    run.cancel();
    expect(done).toBe('done');
    expect(states.at(-1)?.phase).toBe('sent');
    W.sim.endEpoch();
    await B.live.sync();
    expect(B.core.notes().some((n) => n.v === amount)).toBe(true);
    // with a crowd able to pay it the receiver finds no link; a telling top-up in a small crowd is the residual point
    // 82 accepts (the notice said so)
    if (!telling) expect(receiverLinks(B, amount, [signer.address])).toEqual({ links: 0, inVault: 0 });
  }, 600_000);
});
