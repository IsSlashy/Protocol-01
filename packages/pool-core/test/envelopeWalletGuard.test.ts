import { describe, expect, it, vi } from 'vitest';
import { ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope.js';
import type { PoolParams } from '../src/constants.js';
import { fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const fixed = { C_note: ENVELOPE_NOTE_CAP, claimsOn: true, doors: [1n, 5n, 10n, 20n, 50n, 100n].map(n => n * SOL) };
type World = ReturnType<typeof world>;
function addPeers(w: World, count: number, sharedFunder?: Uint8Array) {
  for (let i = 0; i < count; i++) w.sim.deposit(fresh().toBytes(), 5n * SOL, new Uint8Array(32).fill(i + 1), sharedFunder ?? fresh().toBytes());
}
async function setup(before = 0) {
  const w = world({ params: fixed });
  let change: Partial<PoolParams> = {};
  const a = w.mk({ wrapChain: c => ({ ...c, params: async () => ({ ...await c.params(), ...change }) }) });
  const other = w.mk();
  await a.wal.create();
  await other.wal.create();
  const source = fresh();
  const funder = fresh();
  addPeers(w, before);
  await a.wal.deposit(5n * SOL, { address: source.toBase58(), sendDeposit: async (door, x) => w.sim.deposit(source.toBytes(), door, x, funder.toBytes()), funders: async () => [funder.toBase58()] });
  const sync = async () => { w.sim.endEpoch(); w.setClock(w.sim.unixTs); await a.wal.sync(); };
  await sync();
  const address = fresh().toBase58();
  const recipient = (await other.wal.staticAddress()).text;
  const internal = () => a.wal.planPayment({ to: { kind: 'static', text: recipient }, amountLamports: SOL });
  const exit = (to = address) => a.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: SOL });
  return { w, a, sync, source, funder, address, internal, exit, changeParams: (p: Partial<PoolParams>) => { change = p; } };
}

describe('fixed-envelope wallet release', () => {
  it('keeps one eligible wallet and common-funded addresses on hold after the historical withdrawal deadline', async () => {
    const { w, a, sync, address, internal, exit } = await setup();
    const fund = vi.fn();
    a.wal.connect(address);
    for (const plan of [internal(), exit()]) {
      expect(plan.guard).toMatchObject({ verdict: 'hold', crowd: 1 });
      await expect(a.wal.prepare(plan, { confirmSelfLink: true, confirmExactExit: true })).rejects.toMatchObject({ name: 'GuardHoldError' });
    }
    await expect(a.wal.selfSubmit(internal(), { costsShown: true, fund, run: vi.fn() })).rejects.toMatchObject({ code: 'self-submit-disabled' });
    expect(fund).not.toHaveBeenCalled();
    await expect(a.wal.withdraw({ address, amountLamports: SOL, pollMs: 0 })).rejects.toMatchObject({ name: 'GuardHoldError' });
    addPeers(w, 25, fresh().toBytes());
    await sync();
    w.sim.unixTs += 172_800;
    await sync();
    await expect(a.wal.withdraw({ address, amountLamports: SOL, pollMs: 0 })).rejects.toMatchObject({ name: 'GuardHoldError' });
    expect(a.events.filter(e => e.kind === 'proofStarted' || e.kind === 'transactionSent')).toHaveLength(0);
  });

  it('reevaluates timing and fresh funding, then blocks an already prepared payment when the live maturity changes', async () => {
    const { w, a, sync, internal, exit, source, funder, changeParams } = await setup(20);
    const held = internal();
    expect(held.guard.reasons).toContainEqual(expect.objectContaining({ code: 'timing', blocking: true }));
    addPeers(w, 22);
    await sync();
    w.setClock(w.sim.unixTs - 260);
    const futureOnly = internal();
    expect(futureOnly.guard.verdict).toBe('hold');
    await expect(a.wal.prepare(futureOnly)).rejects.toMatchObject({ name: 'GuardHoldError' });
    expect(a.events.some(e => e.kind === 'proofStarted')).toBe(false);
    w.setClock(w.sim.unixTs);
    expect(internal().guard.verdict).toBe('send');
    for (const to of [source, funder]) {
      const back = exit(to.toBase58());
      expect(back.guard.reasons).toContainEqual(expect.objectContaining({ code: 'self-link', blocking: true }));
      await expect(a.wal.prepare(back, { confirmSelfLink: true })).rejects.toMatchObject({ name: 'GuardHoldError' });
    }
    const pp = await a.wal.prepare(held);
    changeParams({ maturitySeconds: 100_000 });
    await expect(a.wal.send(pp, { mode: 'discreet' })).rejects.toMatchObject({ name: 'GuardHoldError' });
    pp.cancel();
    expect(a.events.filter(e => e.kind === 'transactionSent')).toHaveLength(0);
    changeParams({});
    await sync();
    expect(exit().guard.verdict).toBe('send');
  });

  it('blocks an already paid private request after the short-lived proof record expires', async () => {
    const { w, a, sync } = await setup();
    addPeers(w, 25);
    await sync();
    const b = w.mk();
    await b.wal.create();
    const req = await b.wal.createRequest({ amountLamports: SOL });
    const plan = () => a.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: SOL });
    await a.wal.vault().restoreTest();
    await a.wal.send(await a.wal.prepare(plan()), { waitLandingMs: 15_000 });
    for (let i = 0; i < 5; i++) await sync();
    expect(plan().guard.reasons).toContainEqual(expect.objectContaining({ code: 'recurrence', blocking: true }));
  });

  it('rechecks after the proof backup and never hands over a payment whose conditions changed there', async () => {
    const { w, a, sync, internal, changeParams } = await setup();
    addPeers(w, 22);
    await sync();
    await a.wal.vault().restoreTest();
    const pp = await a.wal.prepare(internal());
    const ready = a.wal.balance().v2.ready;
    const before = w.requests.filter(r => r.url.includes('/relay') && r.body?.length).length;
    const off = a.wal.on(e => { if (e.kind === 'backupWritten') changeParams({ maturitySeconds: 100_000 }); });
    await expect(a.wal.send(pp)).rejects.toMatchObject({ name: 'GuardHoldError' });
    off();
    expect(w.requests.filter(r => r.url.includes('/relay') && r.body?.length)).toHaveLength(before);
    expect(a.wal.balance().v2.ready).toBe(ready);
    expect(a.events.some(e => e.kind === 'transactionSent')).toBe(false);
    changeParams({});
    await sync();
    expect(internal().guard.verdict).toBe('send');
  });

  it('keeps claim and take-back openings recoverable when a link lacks current crowd evidence', async () => {
    const { w, a, sync } = await setup();
    addPeers(w, 25);
    await sync();
    await a.wal.vault().restoreTest();
    const to = { kind: 'claim' as const };
    const plan = a.wal.planPayment({ to, amountLamports: SOL + a.wal.poolParams().F });
    const sent = await a.wal.send(await a.wal.prepare(plan), { waitLandingMs: 15_000 });
    expect(sent.claimLink).toBeTruthy();
    await sync();
    const b = w.mk({ wrapChain: c => ({ ...c, checkpointRow: async () => null }) });
    await b.wal.create();
    await b.wal.sync();
    await expect(b.wal.claim(sent.claimLink!)).rejects.toMatchObject({ name: 'GuardHoldError', verdict: { reasons: expect.arrayContaining([expect.objectContaining({ code: 'guard-data' })]) } });
    expect(b.events.some(e => e.kind === 'proofStarted' || e.kind === 'transactionSent')).toBe(false);
    const refund = a.wal.claimRefunds()[0];
    w.sim.slot = refund.tExp + 1n;
    w.sim.unixTs += 8 * 86_400;
    await sync();
    const before = a.events.filter(e => e.kind === 'proofStarted' || e.kind === 'transactionSent').length;
    await expect(a.wal.refundClaim(refund.id)).rejects.toMatchObject({ name: 'GuardHoldError' });
    expect(a.events.filter(e => e.kind === 'proofStarted' || e.kind === 'transactionSent')).toHaveLength(before);
    expect(a.wal.claimRefunds().some(e => e.id === refund.id && !e.refunded)).toBe(true);
  });
});
