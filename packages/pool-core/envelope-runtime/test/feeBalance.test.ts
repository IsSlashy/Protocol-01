/**
 * The private fee balance of the batched era (founder decision 2026-12-07; feeBalance.ts). These cases pin the three
 * facts the design rests on: one tree per VJS, no note below V_min, nothing abandoned. They also check each plan
 * against the pool's own planner (planVjs), which is what the circuit's balance follows.
 */
import { describe, expect, it } from 'vitest';
import { planEnvelopePayment, planFeeMove, planFeeRefill, sendCost, sendsLeft, transitValue, type FeeMode } from '../src/feeBalance';
import { planVjs, PlanError, type Payee } from '../src/vjs';
import { DEFAULT_POOL_PARAMS, F, LAMPORTS_PER_SOL as SOL } from '../src/constants';
import type { OwnNote } from '../src/notes';

const V_MIN = DEFAULT_POOL_PARAMS.V_min;
const p = { ...DEFAULT_POOL_PARAMS, C_note: 100n * SOL + F };
let seq = 0;
function note(v: bigint, o: Partial<OwnNote> = {}): OwnNote {
  seq++;
  return {
    id: `n${seq}`, v, a: 0n, kind: 0, okind: 0, d: 0n, beta: new Uint8Array(96), rho: new Uint8Array(32), psi: new Uint8Array(64),
    r: new Uint8Array(64), s: new Uint8Array(64), idx: seq, g: 0n, era: 0n, state: 'ready', ...o,
  };
}
const code = (f: () => unknown): string => {
  try { f(); } catch (e) { if (e instanceof PlanError) return e.code; throw e; }
  return 'no error';
};
const claimPayee = (amount: bigint): Payee => ({ kind: 'claim', pkB: new Uint8Array(32), tExp: 1n, betaRef: new Uint8Array(96), psi: new Uint8Array(64), r: new Uint8Array(64), amount } as Payee);
const MODES: FeeMode[] = ['payer-pays-reception', 'each-pays-own'];

describe('the fee balance: what a payment takes and what it leaves', () => {
  it('the parameters this file reasons with', () => {
    expect(F).toBe(650_000n);
    expect(V_MIN > F).toBe(true);
  });

  it.each(MODES)('%s: the payment balances, and the pool planner picks the same two inputs and the same change', (mode) => {
    const envelope = note(5n * SOL);
    const fee = note(50_000_000n);
    const plan = planEnvelopePayment({ envelope, feeNotes: [fee], p, mode });
    expect(plan.linkValue).toBe(transitValue(5n * SOL, p, mode));
    expect(plan.feeChange).toBe(50_000_000n - sendCost(p, mode));
    expect(envelope.v + fee.v).toBe(plan.linkValue + plan.feeChange + plan.fee);
    const vp = planVjs([envelope, fee], claimPayee(plan.linkValue), p, 'x', envelope.id);
    expect(vp.inputs.map((n) => n?.id)).toEqual([envelope.id, fee.id]);
    expect(vp.change).toBe(plan.feeChange);
    expect(vp.delta).toBe(0n);
    expect(vp.fee).toBe(F);
  });

  it('payer pays reception: the link is worth face + F, so its one-input claim lands the bare face', () => {
    const face = 10n * SOL;
    const link = note(transitValue(face, p, 'payer-pays-reception'), { okind: 1, claim: { pkB: new Uint8Array(32), oRef: new Uint8Array(32), tExp: 9n } });
    const claim = planVjs([link], { kind: 'merge' }, p, 'c');
    expect(claim.inputs[1]).toBeNull();
    expect(claim.change).toBe(face);
    expect(claim.delta).toBe(0n);
  });

  it('each pays own: a bare link cannot be claimed with one input without losing F from the face', () => {
    const face = 10n * SOL;
    const link = note(transitValue(face, p, 'each-pays-own'), { okind: 1, claim: { pkB: new Uint8Array(32), oRef: new Uint8Array(32), tExp: 9n } });
    expect(planVjs([link], { kind: 'merge' }, p, 'c').change).toBe(face - F);
  });

  it('the largest face fits under the note cap in both modes', () => {
    for (const mode of MODES) {
      const plan = planEnvelopePayment({ envelope: note(100n * SOL), feeNotes: [note(50_000_000n)], p, mode });
      expect(plan.linkValue <= p.C_note).toBe(true);
    }
    expect(code(() => planEnvelopePayment({ envelope: note(100n * SOL), feeNotes: [note(50_000_000n)], p: { ...p, C_note: 100n * SOL }, mode: 'payer-pays-reception' }))).toBe('note-range');
  });
});

describe('the fee balance never abandons value', () => {
  it('a payment that would leave less than V_min is refused, not paid with an abandoned change', () => {
    const cost = sendCost(p, 'payer-pays-reception');
    const fee = note(V_MIN + cost - 10_000n);
    expect(code(() => planEnvelopePayment({ envelope: note(SOL), feeNotes: [fee], p, mode: 'payer-pays-reception' }))).toBe('fee-dirty');
    // the pool planner alone would have abandoned that change: this is the loss the module exists to stop
    const vp = planVjs([note(SOL), fee], claimPayee(SOL + F), p, 'x');
    expect(vp.delta > 0n).toBe(true);
  });

  it('exactly V_min left is allowed, one lamport-grid step less is not', () => {
    const cost = sendCost(p, 'each-pays-own');
    expect(planEnvelopePayment({ envelope: note(SOL), feeNotes: [note(V_MIN + cost)], p, mode: 'each-pays-own' }).feeChange).toBe(V_MIN);
    expect(code(() => planEnvelopePayment({ envelope: note(SOL), feeNotes: [note(V_MIN + cost - 1n)], p, mode: 'each-pays-own' }))).toBe('fee-dirty');
  });

  it('sendsLeft counts only payments that end on a note of at least V_min, or on nothing', () => {
    // 0.05 SOL and 0.01 SOL fee doors, the two sizes of the design note
    expect(sendsLeft(50_000_000n, p, 'payer-pays-reception')).toBe(36);
    expect(sendsLeft(10_000_000n, p, 'payer-pays-reception')).toBe(5);
    expect(sendsLeft(50_000_000n, p, 'each-pays-own')).toBe(73);
    expect(sendsLeft(V_MIN, p, 'each-pays-own')).toBe(0);
    expect(sendsLeft(0n, p, 'each-pays-own')).toBe(0);
    // walking the balance down by hand gives the same count
    for (const mode of MODES) {
      const cost = sendCost(p, mode);
      let v = 50_000_000n; let n = 0;
      while (v - cost >= V_MIN || v - cost === 0n) { v -= cost; n++; }
      expect(sendsLeft(50_000_000n, p, mode)).toBe(n);
    }
  });

  it('a fee note may end on exactly nothing where the parameters let a note be worth one send', () => {
    // not today's parameters (V_min is above 2F): a pool whose V_min is 1,000,000 can hold a fee note of exactly 2F
    const q = { ...p, V_min: 1_000_000n };
    const cost = sendCost(q, 'payer-pays-reception');
    const plan = planEnvelopePayment({ envelope: note(SOL), feeNotes: [note(cost)], p: q, mode: 'payer-pays-reception' });
    expect(plan.feeChange).toBe(0n);
    expect(plan.refillAdvised).toBe(true);
    expect(sendsLeft(cost, q, 'payer-pays-reception')).toBe(1);
    expect(sendsLeft(q.V_min + 2n * cost, q, 'payer-pays-reception')).toBe(2);
    expect(sendsLeft(2n * cost, q, 'payer-pays-reception')).toBe(2);
  });

  it('a refill is advised on the payment after which no fee note can pay one more', () => {
    const cost = sendCost(p, 'payer-pays-reception');
    const last = planEnvelopePayment({ envelope: note(SOL), feeNotes: [note(V_MIN + cost)], p, mode: 'payer-pays-reception' });
    expect(last.refillAdvised).toBe(true);
    const early = planEnvelopePayment({ envelope: note(SOL), feeNotes: [note(50_000_000n)], p, mode: 'payer-pays-reception' });
    expect(early.refillAdvised).toBe(false);
    const spare = planEnvelopePayment({ envelope: note(SOL), feeNotes: [note(V_MIN + cost), note(50_000_000n)], p, mode: 'payer-pays-reception' });
    expect(spare.feeNote.v).toBe(V_MIN + cost);
    expect(spare.refillAdvised).toBe(false);
  });
});

describe('the fee balance and the tree', () => {
  it('a fee note of another tree is never paired with the envelope', () => {
    const envelope = note(SOL, { g: 1n });
    expect(code(() => planEnvelopePayment({ envelope, feeNotes: [note(50_000_000n, { g: 0n })], p, mode: 'payer-pays-reception' }))).toBe('fee-tree');
    const plan = planEnvelopePayment({ envelope, feeNotes: [note(50_000_000n, { g: 0n }), note(40_000_000n, { g: 1n })], p, mode: 'payer-pays-reception' });
    expect(plan.feeNote.g).toBe(1n);
  });

  it('another era is another tree', () => {
    expect(code(() => planEnvelopePayment({ envelope: note(SOL, { era: 1n }), feeNotes: [note(50_000_000n)], p, mode: 'each-pays-own' }))).toBe('fee-tree');
  });

  it('moving a fee note costs F and is refused when it would end below V_min', () => {
    expect(planFeeMove(note(50_000_000n), p)).toEqual({ value: 50_000_000n - F, fee: F });
    expect(planFeeMove(note(V_MIN + F), p).value).toBe(V_MIN);
    expect(code(() => planFeeMove(note(V_MIN + F - 1n), p))).toBe('fee-dirty');
  });
});

describe('the fee balance: refusals', () => {
  const mode: FeeMode = 'payer-pays-reception';
  it('no fee note, an unready one, or one too small', () => {
    expect(code(() => planEnvelopePayment({ envelope: note(SOL), feeNotes: [], p, mode }))).toBe('fee-none');
    expect(code(() => planEnvelopePayment({ envelope: note(SOL), feeNotes: [note(50_000_000n, { state: 'maturing' })], p, mode }))).toBe('fee-none');
    expect(code(() => planEnvelopePayment({ envelope: note(SOL), feeNotes: [note(sendCost(p, mode) - 1n)], p, mode }))).toBe('fee-insufficient');
  });

  it('the envelope is never its own fee note, and a link or a monthly envelope is never a fee note', () => {
    const envelope = note(SOL);
    expect(code(() => planEnvelopePayment({ envelope, feeNotes: [envelope], p, mode }))).toBe('fee-none');
    expect(code(() => planEnvelopePayment({ envelope, feeNotes: [{ ...envelope, id: 'copy' }], p, mode }))).toBe('fee-none');
    expect(code(() => planEnvelopePayment({ envelope, feeNotes: [note(50_000_000n, { okind: 1 })], p, mode }))).toBe('fee-none');
    expect(code(() => planEnvelopePayment({ envelope, feeNotes: [note(50_000_000n, { okind: 2 })], p, mode }))).toBe('fee-none');
  });

  it('the envelope itself is an own, ready, flushed note', () => {
    const fee = [note(50_000_000n)];
    expect(code(() => planEnvelopePayment({ envelope: note(SOL, { state: 'spent' }), feeNotes: fee, p, mode }))).toBe('envelope');
    expect(code(() => planEnvelopePayment({ envelope: note(SOL, { okind: 1 }), feeNotes: fee, p, mode }))).toBe('envelope');
    expect(code(() => planEnvelopePayment({ envelope: note(SOL, { idx: undefined }), feeNotes: fee, p, mode }))).toBe('unflushed');
  });

  it('a refill merges two different fee notes of one tree and pays F once', () => {
    const old = note(V_MIN);
    const fresh = note(50_000_000n);
    const r = planFeeRefill(old, fresh, p);
    expect(r.value).toBe(V_MIN + 50_000_000n - F);
    expect(r.inputs[0].id).toBe(fresh.id);
    // pinned on the old note, the pool planner must take both: the old one alone would end below V_min
    const vp = planVjs([old, fresh], { kind: 'merge' }, p, 'm', old.id);
    expect(vp.inputs.map((n) => n?.id)).toEqual([old.id, fresh.id]);
    expect(vp.change).toBe(r.value);
    expect(vp.delta).toBe(0n);
    expect(code(() => planFeeRefill(old, old, p))).toBe('fee-refill');
    expect(code(() => planFeeRefill(old, note(50_000_000n, { g: 3n }), p))).toBe('fee-tree');
    expect(code(() => planFeeRefill(old, note(50_000_000n, { idx: undefined }), p))).toBe('unflushed');
  });
});
