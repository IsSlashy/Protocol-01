/**
 * Review F2 (2026-11-30), through the wallet: on a nine-door envelope pool the wallet hands the guard the face of the
 * envelope it spends, so the low-traffic line counts the depositors of that face only. Fails on the rule by value,
 * where 30 depositors of 10 SOL silenced the line of a 1 SOL payment whose sender was alone at its face.
 */
import { describe, expect, it } from 'vitest';
import { F, LAMPORTS_PER_SOL as SOL } from '../src/constants';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';
import { fresh, world } from './world';

describe('envelope wallet: the guard counts the face it spends (F2)', () => {
  it('a 1 SOL envelope among 10 SOL depositors gets the low-traffic line; 1 SOL depositors clear it; exits keep the value rule', async () => {
    const w = world({ params: { C_note: ENVELOPE_NOTE_CAP, claimsOn: true, doors: [...ENVELOPE_FUNDING_DOORS], depositFeeBps: 0n } });
    const sender = w.mk().wal;
    const receiver = w.mk().wal;
    await sender.create();
    await receiver.create();
    const payer = fresh(), funder = fresh();
    const topUp = (face: bigint) => sender.deposit(face, { address: payer.toBase58(), funders: async () => [funder.toBase58()],
      sendDeposit: async (door, x) => w.sim.deposit(payer.toBytes(), door + F, x, funder.toBytes()) });
    await topUp(SOL);
    await sender.vault().restoreTest();
    // a 2 SOL envelope too: the companion that pays the claim link's extra F (its face comes back as change)
    await topUp(2n * SOL);
    const peers = (face: bigint, count: number) => {
      for (let i = 0; i < count; i++) w.sim.deposit(fresh().toBytes(), face + F, new Uint8Array(32).fill((i % 30) + 1), fresh().toBytes());
    };
    const checkpoint = async () => {
      w.sim.endEpoch();
      w.setClock(w.sim.unixTs);
      await sender.sync();
      await receiver.sync();
    };
    peers(10n * SOL, 30);
    await checkpoint();
    const to = { kind: 'static' as const, text: (await receiver.staticAddress()).text };
    const crowdOf = (g: { reasons: { code: string; crowd?: number; blocking: boolean }[] }) => g.reasons.find((r) => r.code === 'crowd');

    const alone = sender.planPayment({ to, amountLamports: SOL });
    expect(crowdOf(alone.guard), JSON.stringify(alone.guard.reasons)).toMatchObject({ crowd: 1, blocking: false });
    expect(alone.guard).toMatchObject({ verdict: 'send', notice: true, crowd: 1 });
    // a claim link carries F on top of the face: the same face, the same count
    const link = sender.planPayment({ to: { kind: 'claim' }, amountLamports: SOL + F });
    expect(crowdOf(link.guard)).toMatchObject({ crowd: 1 });
    // a public withdrawal spends any notes with change: every 10 SOL note can pay 1 SOL plus the fee
    const exit = sender.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: SOL });
    expect(crowdOf(exit.guard)).toMatchObject({ crowd: 31, blocking: false });
    // a request payment spends notes with change too, whatever the amount: counted by value, as before
    const request = (await receiver.createRequest({ amountLamports: SOL })).text;
    const paid = sender.planPayment({ to: { kind: 'request', text: request }, amountLamports: SOL });
    expect(crowdOf(paid.guard), JSON.stringify(paid.guard.reasons)).toMatchObject({ crowd: 31 });

    peers(SOL, 25);
    await checkpoint();
    const crowded = sender.planPayment({ to, amountLamports: SOL });
    expect(crowdOf(crowded.guard), JSON.stringify(crowded.guard.reasons)).toMatchObject({ crowd: 26, blocking: false });
    expect(crowded.guard.notice ?? false).toBe(false);
    const crowdedLink = sender.planPayment({ to: { kind: 'claim' }, amountLamports: SOL + F });
    expect(crowdOf(crowdedLink.guard), JSON.stringify(crowdedLink.guard.reasons)).toMatchObject({ crowd: 26, blocking: false });
  });
});
