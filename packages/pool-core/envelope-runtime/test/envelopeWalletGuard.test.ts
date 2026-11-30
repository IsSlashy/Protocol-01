// Ported on 2026-11-30 from the trial branch codex/devnet-enveloppes-20261129 (3f9db78c, packages/pool-core/test/envelopeWalletGuard.test.ts):
// imports point at the envelope runtime, or at the shared ../../src modules it imports itself.
import { describe, expect, it, vi } from 'vitest';
import { ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';
import type { PoolParams } from '../src/constants';
import { fresh, world } from './world';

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
  it('rescans a deposited note after a failed finalized read without a second deposit or another window', async () => {
    const w = world({ params: fixed });
    let unavailable = false;
    const a = w.mk({ wrapChain: chain => ({ ...chain, finalizedState: async n => {
      if (unavailable) throw new Error('finalized RPC unavailable');
      return { row: await chain.checkpointRow!(n), accumulator: await chain.accumulator() };
    } }) });
    await a.wal.create();
    const payer = fresh();
    await a.wal.deposit(SOL, { address: payer.toBase58(), sendDeposit: async (door, x) => w.sim.deposit(payer.toBytes(), door, x) });
    w.sim.endEpoch();
    unavailable = true;
    await expect(a.wal.sync()).rejects.toThrow('finalized RPC unavailable');
    expect(a.wal.balance().v2.ready).toBe(0n);
    unavailable = false;
    await a.wal.sync();
    const ready = a.wal.balance().v2.ready;
    expect(ready).toBeGreaterThan(0n);
    await a.wal.sync();
    expect(a.wal.balance().v2.ready).toBe(ready);
    expect(a.events.filter(e => e.kind === 'depositConfirmed')).toHaveLength(1);
  });

  it('allows a private payment with a traffic warning and holds a public withdrawal even past the historical deadline', async () => {
    const { w, a, sync, address, internal, exit } = await setup();
    const fund = vi.fn();
    a.wal.connect(address);
    const payment = internal();
    expect(payment.guard).toMatchObject({ verdict: 'send', crowd: 1, notice: true, waitSeconds: 0 });
    expect(payment.guard.reasons).toContainEqual(expect.objectContaining({ code: 'crowd', blocking: false }));
    expect(payment.guard.reasons.some(reason => reason.blocking)).toBe(false);
    const withdrawal = exit();
    expect(withdrawal.guard).toMatchObject({ verdict: 'hold', crowd: 1 });
    await expect(a.wal.prepare(withdrawal, { confirmSelfLink: true, confirmExactExit: true })).rejects.toMatchObject({ name: 'GuardHoldError' });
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
    expect(internal().guard.reasons).toContainEqual(expect.objectContaining({ code: 'timing', blocking: false }));
    const held = exit();
    expect(held.guard.reasons).toContainEqual(expect.objectContaining({ code: 'timing', blocking: true }));
    addPeers(w, 22);
    await sync();
    w.setClock(w.sim.unixTs - 260);
    const futureOnly = exit();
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
    const windowSlots = a.wal.poolParams().windowSlots;
    const off = a.wal.on(e => { if (e.kind === 'backupWritten') changeParams({ windowSlots: windowSlots + 1 }); });
    await expect(a.wal.send(pp)).rejects.toMatchObject({ code: 'pool-changed' });
    off();
    expect(w.requests.filter(r => r.url.includes('/relay') && r.body?.length)).toHaveLength(before);
    expect(a.wal.balance().v2.ready).toBe(ready);
    expect(a.events.some(e => e.kind === 'transactionSent')).toBe(false);
    changeParams({});
    await sync();
    expect(internal().guard.verdict).toBe('send');
  });

  it('requires a verified checkpoint to claim and allows recovery after expiry with low traffic', async () => {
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
    const recovered = await a.wal.refundClaim(refund.id, { waitLandingMs: 15_000 });
    expect(recovered.slot).toBeTruthy();
    expect(a.wal.claimRefunds().some(e => e.id === refund.id && !e.refunded)).toBe(false);
  });
});
