/**
 * v1-envelopes code lane (2026-11-30): what a recipient can do today with a received 1 SOL envelope, on master's
 * runtime copy (envelope-runtime/src), against the simulated pool and our relayer (harness from the trial, 3f9db78c).
 *
 * The facts this pins, each to its line in the runtime:
 * - a deposit credits face + F and the wallet counts F as that note's prepaid fee (fixedEnvelope.ts:53-61,
 *   wallet/core.ts:400-403); a direct payment delivers the face only and a link the face + F, which its claim spends
 *   (fixedEnvelope.ts:22-27, wallet/core.ts:1727-1770): the recipient ends with a face note and no prepaid fee;
 * - sending it on needs face + F (direct) or face + 2F (link) and the missing fee must come from another note of the
 *   wallet, never from a whole envelope face (wallet/envelopeNotes.ts:15-31, wallet/core.ts:1406-1418): 'envelope-fee';
 * - a fresh deposit unlocks one direct hop, and its own face comes back without a prepaid fee;
 * - a public withdrawal of received money is held by the exit guard with no time limit on envelope pools
 *   (wallet/core.ts:613, 652-656, 1619-1624; guard.ts:383-390) until other wallets' withdrawals land after the receipt.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_POOL_PARAMS as p, F, LAMPORTS_PER_SOL as SOL } from '../../envelope-runtime/src/constants.js';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP, envelopeAmount } from '../../envelope-runtime/src/fixedEnvelope.js';
import { envelopeInputs } from '../../envelope-runtime/src/wallet/envelopeNotes.js';
import { buildRecord } from '../../envelope-runtime/src/records.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { makeTree, makeWallet } from './fixture.js';
import { fresh, world } from './world.js';

const envelopeParams = { C_note: ENVELOPE_NOTE_CAP, claimsOn: true, doors: [...ENVELOPE_FUNDING_DOORS], depositFeeBps: 0n };
/** Other wallets' withdrawals as an honest client writes them: two filler records with a real X-Wing encapsulation
 * (records.ts:4, vjs.ts:444). The trial's exitCrowd (world.ts) leaves both records all-zero, see the next describe. */
const filler = () => buildRecord({ kind: 'filler' }, platformCsprng);
const honestExits = (sim: ReturnType<typeof world>['sim'], n = 41, vOut = 30_000_000n) => {
  for (let i = 0; i < n; i++) sim.otherExit(randomBytes(platformCsprng, 32), vOut, () => randomBytes(platformCsprng, 32), [filler(), filler()]);
};
const codes = (reasons: { code: string; blocking: boolean }[]) => reasons.map(r => `${r.code}${r.blocking ? '!' : ''}`).sort();

describe('a received envelope: the fee rule (pure)', () => {
  it('a recipient note carries no prepaid fee, so neither a direct nor a link hop can be planned from it alone', () => {
    const params = { ...p, ...envelopeParams };
    expect(envelopeAmount(1, params, 'direct')).toBe(SOL);
    expect(envelopeAmount(1, params, 'claim')).toBe(SOL + F);
    const { notes: [received, deposited, other] } = makeTree(makeWallet(), [SOL, SOL + F, p.V_min + 2n * F]);
    const reserve = (n: typeof received) => (n === deposited ? F : 0n);
    // the sender's first hop: the deposit funds its face and the fee
    expect(envelopeInputs(deposited, [], SOL + F, params, reserve)).toEqual([deposited]);
    // the recipient's next hop, direct (face + F) and by link (face + 2F)
    for (const needed of [SOL + F, SOL + 2n * F]) {
      expect(() => envelopeInputs(received, [], needed, params, reserve)).toThrowError(expect.objectContaining({ code: 'envelope-fee' }));
    }
    // a fresh deposit's single prepaid F unlocks a direct hop, not a link hop
    expect(envelopeInputs(received, [deposited], SOL + F, params, reserve)).toEqual([received, deposited]);
    expect(() => envelopeInputs(received, [deposited], SOL + 2n * F, params, reserve)).toThrowError(expect.objectContaining({ code: 'envelope-fee' }));
    // only a note that is not a whole envelope face can pay 2F (its change stays above V_min)
    expect(envelopeInputs(received, [other], SOL + 2n * F, params, reserve)).toEqual([received, other]);
  });
});

describe('a received envelope on the simulated pool', () => {
  it('cannot be sent on, direct or by link, cannot be withdrawn until other withdrawals land, and a deposit unlocks one hop', async () => {
    const w = world({ params: envelopeParams });
    const sender = w.mk().wal;
    const direct = w.mk().wal;
    const linked = w.mk().wal;
    const target = w.mk().wal;
    for (const x of [sender, direct, linked, target]) await x.create();
    const topUp = async (wallet: typeof sender, face: bigint) => {
      const payer = fresh(), funder = fresh();
      await wallet.vault().restoreTest();
      await wallet.deposit(face, { address: payer.toBase58(), funders: async () => [funder.toBase58()],
        sendDeposit: async (door, x) => w.sim.deposit(payer.toBytes(), door + F, x, funder.toBytes()) });
    };
    const checkpoint = async (advance = 0) => {
      w.sim.unixTs += advance;
      w.sim.endEpoch();
      w.setClock(w.sim.unixTs);
      for (const x of [sender, direct, linked, target]) await x.sync();
    };
    const peers = (face = SOL) => {
      for (let i = 0; i < 25; i++) w.sim.deposit(fresh().toBytes(), face + F, new Uint8Array(32).fill((i % 30) + 1), fresh().toBytes());
    };
    const log: Record<string, unknown> = {};

    // the sender deposits three 1 SOL envelopes; 25 independent depositors make the deposit crowd
    for (let i = 0; i < 3; i++) await topUp(sender, SOL);
    peers();
    await checkpoint(3_600);
    const env = sender.balance().v2.envelopes!;
    expect(env.map(e => [e.faceSol, e.feeReserve])).toEqual([[1, F], [1, F], [1, F]]);

    // 1. a direct payment of 1 SOL: the deposit (face + F) pays it alone
    const directTo = { kind: 'static' as const, text: (await direct.staticAddress()).text };
    const pay = sender.planPayment({ to: directTo, amountLamports: SOL, envelopeNoteId: env[0].id });
    expect(pay.guard.verdict, JSON.stringify(pay.guard.reasons)).toBe('send');
    await sender.vault().restoreTest();
    await sender.send(await sender.prepare(pay), { waitLandingMs: 15_000 });
    // the strict wallet plans again only on a closed, confirmed window (wallet/core.ts:918, 626-628)
    await checkpoint();
    // 2. a link payment of 1 SOL: face + F in the link, the second fee taken from a companion envelope's prepaid F
    const linkPlan = sender.planPayment({ to: { kind: 'claim' }, amountLamports: SOL + F, envelopeNoteId: env[1].id });
    await sender.vault().restoreTest();
    const sentLink = await sender.send(await sender.prepare(linkPlan), { waitLandingMs: 15_000 });
    expect(sentLink.claimLink).toBeTruthy();
    await checkpoint();
    await linked.vault().restoreTest();
    const claimed = await linked.claim(sentLink.claimLink!, { waitLandingMs: 15_000 });
    expect(claimed.credited).toBe(SOL);
    await checkpoint();

    // what each recipient holds: one 1 SOL envelope, no prepaid fee
    for (const x of [direct, linked]) {
      expect(x.balance().v2.ready).toBe(SOL);
      expect(x.balance().v2.envelopes).toEqual([expect.objectContaining({ faceSol: 1, feeReserve: 0n })]);
    }
    // the sender's companion came back as a 1 SOL envelope without its prepaid fee
    expect(sender.balance().v2.envelopes!.map(e => [e.faceSol, e.feeReserve])).toEqual([[1, 0n]]);

    // sending it on: refused before any proof, direct and by link, for both recipients and for the sender's change
    const onwardTo = { kind: 'static' as const, text: (await target.staticAddress()).text };
    for (const x of [direct, linked, sender]) {
      const id = x.balance().v2.envelopes![0].id;
      expect(() => x.planPayment({ to: onwardTo, amountLamports: SOL, envelopeNoteId: id })).toThrowError(expect.objectContaining({ code: 'envelope-fee' }));
      expect(() => x.planPayment({ to: { kind: 'claim' }, amountLamports: SOL + F, envelopeNoteId: id })).toThrowError(expect.objectContaining({ code: 'envelope-fee' }));
    }

    // withdrawing half of it to a fresh public address: held, and on an envelope pool withdraw() refuses at once
    // instead of waiting out the 8 to 12 minute limit of the classic pool
    const exitTo = fresh().toBase58();
    const half = 500_000_000n;
    const held = direct.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: half });
    log.heldWithdrawal = { verdict: held.guard.verdict, crowd: held.guard.crowd, threshold: held.guard.threshold, reasons: codes(held.guard.reasons) };
    expect(held.guard.verdict).toBe('hold');
    expect(held.guard.reasons).toContainEqual(expect.objectContaining({ code: 'exit-crowd', blocking: true }));
    const t0 = Date.now();
    await expect(direct.withdraw({ address: exitTo, amountLamports: half })).rejects.toMatchObject({ name: 'GuardHoldError' });
    log.withdrawRefusedMs = Date.now() - t0;
    expect(Date.now() - t0).toBeLessThan(20_000);
    // its exact amount is refused as giving the received payment away (all of it, less the fee, is within F + 0.001 SOL)
    const exact = direct.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: 999_300_000n });
    log.exactWithdrawal = { verdict: exact.guard.verdict, exactExit: exact.exactExit, reasons: codes(exact.guard.reasons) };
    expect(exact.guard.reasons).toContainEqual(expect.objectContaining({ code: 'exact-exit', blocking: true }));

    // once enough other wallets withdrew after the receipt (at most 40, drawn per wallet), the withdrawal leaves
    honestExits(w.sim, 41);
    await checkpoint(600);
    const free = direct.planPayment({ to: { kind: 'address', address: exitTo }, amountLamports: half });
    log.releasedWithdrawal = { verdict: free.guard.verdict, crowd: free.guard.crowd, reasons: codes(free.guard.reasons) };
    expect(free.guard.verdict, JSON.stringify(free.guard.reasons)).toBe('send');
    await direct.vault().restoreTest();
    await direct.send(await direct.prepare(free), { waitLandingMs: 15_000 });
    await checkpoint();
    // the rest is no envelope any more: it can only be withdrawn
    expect(direct.balance().v2.ready).toBe(SOL - half - F);
    expect(direct.balance().v2.envelopes).toEqual([]);

    // a fresh 2 SOL deposit unlocks one direct hop of the linked recipient; the 2 SOL comes back without a prepaid fee
    await topUp(linked, 2n * SOL);
    peers(2n * SOL);
    await checkpoint(3_600);
    const received = linked.balance().v2.envelopes!.find(e => e.faceSol === 1)!;
    const onward = linked.planPayment({ to: onwardTo, amountLamports: SOL, envelopeNoteId: received.id });
    expect(onward.guard.verdict, JSON.stringify(onward.guard.reasons)).toBe('send');
    await linked.vault().restoreTest();
    await linked.send(await linked.prepare(onward), { waitLandingMs: 15_000 });
    await checkpoint();
    expect(target.balance().v2.envelopes).toEqual([expect.objectContaining({ faceSol: 1, feeReserve: 0n })]);
    expect(linked.balance().v2.envelopes!.map(e => [e.faceSol, e.feeReserve])).toEqual([[2, 0n]]);
    console.log('RECEIVED-ENVELOPE ' + JSON.stringify(log, (_, v) => (typeof v === 'bigint' ? v.toString() : v)));
  }, 600_000);
});

describe('a VJS record whose X25519 part is a low-order point', () => {
  it('stops the sync of every wallet that scans static addresses, on every retry, and leaves the others alone', async () => {
    const w = world({ params: envelopeParams });
    const payee = w.mk().wal;
    const plain = w.mk().wal;
    for (const x of [payee, plain]) await x.create();
    // a receive address issued once makes the wallet open every landed record with its static keys (wallet/core.ts:760-771)
    await payee.staticAddress();
    const sync = async () => {
      w.sim.endEpoch();
      w.setClock(w.sim.unixTs);
      const out: string[] = [];
      for (const x of [payee, plain]) out.push(await x.sync().then(() => 'ok', (e: Error) => e.message));
      return out;
    };
    honestExits(w.sim, 1);
    expect(await sync()).toEqual(['ok', 'ok']);
    // one payment whose first record is all zero: its X-Wing ciphertext ends in the X25519 point u = 0
    w.sim.otherExit(randomBytes(platformCsprng, 32), 30_000_000n, () => randomBytes(platformCsprng, 32), [new Uint8Array(1_344), filler()]);
    const first = await sync();
    honestExits(w.sim, 1);
    const again = await sync();
    console.log('LOW-ORDER-RECORD ' + JSON.stringify({ first, again }));
    expect(first[0]).toMatch(/invalid private or public key/);
    expect(again[0]).toMatch(/invalid private or public key/);
    expect(first[1]).toBe('ok');
    expect(again[1]).toBe('ok');
  }, 120_000);
});
