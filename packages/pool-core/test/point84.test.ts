/**
 * Founder decision 84 (2026-10-07): the user's OWN withdrawal waits at most about 10 minutes. The exit guard (the
 * deposit crowd, the exit crowd after a received payment) and the shifted amount stay; the withdrawal leaves at the
 * latest at a time limit after the click, drawn per withdrawal in [OWN_EXIT_CAP_MIN_SECONDS, OWN_EXIT_CAP_MAX_SECONDS]
 * (the CSPRNG), so it is not a fixed tell. Constants of the core: no caller sets them.
 */
import { describe, expect, it } from 'vitest';
import { OWN_EXIT_CAP_MAX_SECONDS, OWN_EXIT_CAP_MIN_SECONDS } from '../src/constants.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

/** A with one 1 SOL deposit held by a checkpoint and NO crowd: its own withdrawal is held by the guard */
async function lone(W: W, A: M) {
  await A.wal.create();
  const dep = fresh();
  await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
  W.sim.endEpoch(); W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}

const relays = (W: W, from: number) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));
const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));

describe('point 84: the user\'s own withdrawal leaves at the latest about 10 minutes after the click', () => {
  it('the time limit constants of the core: 8 to 12 minutes', () => {
    expect(OWN_EXIT_CAP_MIN_SECONDS).toBe(8 * 60);
    expect(OWN_EXIT_CAP_MAX_SECONDS).toBe(12 * 60);
  });

  it('before the click the held plan says it waits at most the longest limit; nothing starts', async () => {
    const W = world();
    const A = W.mk();
    await lone(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 300_000_000n });
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.waitSeconds).not.toBeNull();
    expect(plan.guard.waitSeconds!).toBeLessThanOrEqual(OWN_EXIT_CAP_MAX_SECONDS);
  }, 600_000);

  it('held with no crowd: nothing is handed over before the limit; past it the withdrawal is proved, sent and lands', async () => {
    const W = world();
    const A = W.mk();
    await lone(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const t0 = W.clock();
    const before = W.requests.length;
    let leavesBy = 0;
    // (0.3 SOL is not a standard size: the user confirmed that warning, as the screen asks)
    const run = A.wal.withdraw({ address: own, amountLamports: 300_000_000n, confirmExactExit: true, pollMs: 20, waitLandingMs: 30_000, onHold: (h) => { leavesBy = h.leavesBy; } });
    let out: unknown = null;
    void run.then((r) => { out = r; }, (e) => { out = e; });
    await tick();
    expect(leavesBy - t0).toBeGreaterThanOrEqual(OWN_EXIT_CAP_MIN_SECONDS);
    expect(leavesBy - t0).toBeLessThanOrEqual(OWN_EXIT_CAP_MAX_SECONDS);
    expect(relays(W, before)).toHaveLength(0);
    expect(A.events.some((e) => e.kind === 'proofStarted')).toBe(false);
    W.setClock(leavesBy - 1);
    await tick();
    expect(relays(W, before)).toHaveLength(0);
    expect(out).toBeNull();
    W.setClock(leavesBy);
    const r = await run;
    expect(r.slot).toBeGreaterThan(0n);
    expect(relays(W, before).length).toBeGreaterThan(0);
    // the decision that let it go is recorded locally like every guard decision: a send at the time limit
    const d = A.events.filter((e) => e.kind === 'guardDecision' && e.payment === 'exit').at(-1);
    expect(d && d.kind === 'guardDecision' && d.verdict).toBe('send');
  }, 600_000);

  it('the limit is drawn per withdrawal, not a fixed value', async () => {
    const W = world();
    const A = W.mk();
    await lone(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const caps = new Set<number>();
    for (let i = 0; i < 12; i++) {
      const ctl = new AbortController();
      const t0 = W.clock();
      const run = A.wal.withdraw({ address: own, amountLamports: 300_000_000n, pollMs: 20, signal: ctl.signal, onHold: (h) => { caps.add(h.leavesBy - t0); ctl.abort(); } });
      await expect(run).rejects.toMatchObject({ code: 'cancelled' });
    }
    for (const c of caps) { expect(c).toBeGreaterThanOrEqual(OWN_EXIT_CAP_MIN_SECONDS); expect(c).toBeLessThanOrEqual(OWN_EXIT_CAP_MAX_SECONDS); }
    expect(caps.size).toBeGreaterThan(4);
  }, 600_000);

  it('a cancelled withdrawal hands nothing over, and a new click starts a new limit from its own moment', async () => {
    const W = world();
    const A = W.mk();
    await lone(W, A);
    const own = fresh().toBase58();
    A.wal.connect(own);
    const before = W.requests.length;
    const ctl = new AbortController();
    const run = A.wal.withdraw({ address: own, amountLamports: 300_000_000n, pollMs: 20, signal: ctl.signal });
    await tick();
    ctl.abort();
    await expect(run).rejects.toMatchObject({ code: 'cancelled' });
    W.setClock(W.clock() + OWN_EXIT_CAP_MAX_SECONDS + 60);
    // the old click is gone: the plan holds again until a new click and its own limit
    expect(A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 300_000_000n }).guard.verdict).toBe('hold');
    expect(relays(W, before)).toHaveLength(0);
  }, 600_000);

  it('a send to someone else\'s address through withdraw leaves at once (point 82: a send never waits)', async () => {
    const W = world();
    const A = W.mk();
    await lone(W, A);
    const r = await A.wal.withdraw({ address: fresh().toBase58(), amountLamports: 300_000_000n, pollMs: 20, waitLandingMs: 30_000 });
    expect(r.slot).toBeGreaterThan(0n);
  }, 600_000);
});

describe('point 84: the parts of a withdrawal in standard parts wait at most their time limit too', () => {
  it('a part held on the exit crowd, with no other withdrawal at all, is handed over once its limit passed', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const dep = fresh();
    await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); W.sim.endEpoch(); W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    W.sim.endEpoch(); W.sim.slot -= 700n; W.setClock(W.sim.unixTs);
    await B.wal.sync();
    const before = W.requests.length;
    const holds: string[] = [];
    B.wal.on((e) => { if (e.kind === 'guardHold') holds.push(e.reasons.join('|')); });
    const to = fresh().toBase58();
    B.wal.connect(to);
    let start = 0;
    const run = B.wal.exitDiluted({ address: to, amountLamports: 369_300_000n, onSchedule: (at) => { start = at[0]; W.setClock(at[0]); }, pollMs: 50, waitLandingMs: 2_000, discreetWaitMs: 2_000, discreetPollMs: 50, queueWaitMs: 2_000 }).catch((e) => e);
    await tick(1_500);
    expect(relays(W, before)).toHaveLength(0);
    expect(holds.some((x) => /withdrawals to other wallets/.test(x))).toBe(true);
    W.sim.endEpoch(); W.sim.slot -= 700n;
    W.setClock(Math.max(W.sim.unixTs, start + OWN_EXIT_CAP_MAX_SECONDS));
    for (let i = 0; i < 600 && relays(W, before).length === 0; i++) await tick(100);
    expect(relays(W, before).length).toBeGreaterThan(0);
    await run;
  }, 600_000);
});
