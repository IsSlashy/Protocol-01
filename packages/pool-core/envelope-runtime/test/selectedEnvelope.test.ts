// Ported on 2026-11-30 from the trial branch codex/devnet-enveloppes-20261129 (3f9db78c, packages/pool-core/test/selectedEnvelope.test.ts):
// imports point at the envelope runtime, or at the shared ../../src modules it imports itself.
import { describe, expect, it } from 'vitest';
import { DEFAULT_POOL_PARAMS as p, F, LAMPORTS_PER_SOL as SOL } from '../src/constants';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';
import { envelopeInputs } from '../src/wallet/envelopeNotes';
import { makeTree, makeWallet } from './fixture';
import { world, fresh } from './world';

describe('paying from an individual envelope', () => {
  it('preserves a companion envelope principal and rejects inaccessible, duplicate or dusty fee sources', () => {
    const { notes: [primary, bare, prepaid, residual] } = makeTree(makeWallet(), [SOL, SOL, SOL + F, p.V_min + F]);
    const reserve = (n: typeof primary) => n === prepaid ? F : 0n;
    const select = (candidates: typeof primary[]) => envelopeInputs(primary, candidates, SOL + F, p, reserve);
    expect(select([bare, prepaid])).toEqual([primary, prepaid]);
    expect(select([bare, prepaid, residual])).toEqual([primary, residual]);
    for (const source of [bare, { ...prepaid, g: 2n }, { ...residual, state: 'maturing' as const }, { ...residual, v: p.V_min },
      { ...primary, id: 'copy', v: 2n * F }]) {
      expect(() => select([source])).toThrowError(expect.objectContaining({ code: 'envelope-fee' }));
    }
    expect(() => envelopeInputs(primary, [prepaid], SOL + 2n * F, p, reserve)).toThrowError(expect.objectContaining({ code: 'envelope-fee' }));
  });

  it('spends the selected duplicate and refuses its stale plan while the other duplicate stays ready', async () => {
    const w = world({ params: { C_note: ENVELOPE_NOTE_CAP, claimsOn: true, doors: [...ENVELOPE_FUNDING_DOORS], depositFeeBps: 0n } });
    const sender = w.mk().wal;
    const receiver = w.mk().wal;
    await sender.create();
    await receiver.create();
    const topUp = async (wallet: typeof sender, face: bigint) => {
      const payer = fresh(), funder = fresh();
      await wallet.deposit(face, { address: payer.toBase58(), funders: async () => [funder.toBase58()],
        sendDeposit: async (door, x) => w.sim.deposit(payer.toBytes(), door + F, x, funder.toBytes()) });
    };
    const checkpoint = async () => {
      w.sim.endEpoch();
      w.setClock(w.sim.unixTs);
      await sender.sync();
      await receiver.sync();
    };
    const peers = (face = SOL) => {
      for (let i = 0; i < 25; i++) w.sim.deposit(fresh().toBytes(), face + F, new Uint8Array(32).fill((i % 30) + 1), fresh().toBytes());
    };
    await topUp(sender, SOL);
    await sender.vault().restoreTest();
    await topUp(sender, SOL);
    expect(sender.balance().v2.envelopes).toEqual([]);
    peers();
    await checkpoint();
    const [first, second] = sender.balance().v2.envelopes!;
    expect(first.id).not.toBe(second.id);
    expect(first).toMatchObject({ faceSol: 1, feeReserve: F });
    const to = { kind: 'static' as const, text: (await receiver.staticAddress()).text };
    const payment = { to, amountLamports: SOL, envelopeNoteId: second.id };
    expect(() => sender.planPayment({ ...payment, amountLamports: 2n * SOL })).toThrowError(expect.objectContaining({ code: 'envelope-note' }));
    expect(() => sender.planPayment({ to, amountLamports: SOL })).toThrowError(expect.objectContaining({ code: 'envelope-note' }));
    const stale = sender.planPayment(payment);
    const live = sender.planPayment(payment);
    expect(live.guard.verdict, JSON.stringify(live.guard.reasons)).toBe('send');
    let inventoryAtHandoff: string[] | undefined;
    let duplicateError: unknown;
    const off = sender.on(event => {
      if (event.kind !== 'backupWritten' || !event.ids.some(id => id.startsWith('attempt:'))) return;
      inventoryAtHandoff = sender.balance().v2.envelopes!.map(n => n.id);
      try { sender.planPayment(payment); } catch (err) { duplicateError = err; }
    });
    await sender.vault().restoreTest();
    await sender.send(await sender.prepare(live), { waitLandingMs: 15_000 });
    off();
    expect(inventoryAtHandoff).toEqual([first.id]);
    expect(duplicateError).toMatchObject({ code: 'envelope-note' });
    await checkpoint();
    expect(sender.balance().v2.envelopes).toEqual([first]);
    await expect(sender.prepare(stale)).rejects.toMatchObject({ code: 'envelope-note' });

    const [received] = receiver.balance().v2.envelopes!;
    expect(received).toMatchObject({ faceSol: 1, feeReserve: 0n });
    const target = w.mk().wal;
    await target.create();
    const onward = { to: { kind: 'static' as const, text: (await target.staticAddress()).text }, amountLamports: SOL, envelopeNoteId: received.id };
    expect(() => receiver.planPayment(onward)).toThrowError(expect.objectContaining({ code: 'envelope-fee' }));
    await receiver.vault().restoreTest();
    await topUp(receiver, 2n * SOL);
    peers(2n * SOL);
    await checkpoint();
    await receiver.vault().restoreTest();
    const plan = receiver.planPayment(onward);
    expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
    expect(plan.abandonLamports).toBe(0n);
    await receiver.send(await receiver.prepare(plan), { waitLandingMs: 15_000 });
    await checkpoint();
    await target.sync();
    expect(target.balance().v2.envelopes).toEqual([expect.objectContaining({ faceSol: 1, feeReserve: 0n })]);
    expect(receiver.balance().v2.ready).toBe(2n * SOL);
    expect(receiver.balance().v2.envelopes).toEqual([expect.objectContaining({ faceSol: 2, feeReserve: 0n })]);
  }, 45_000);
});
