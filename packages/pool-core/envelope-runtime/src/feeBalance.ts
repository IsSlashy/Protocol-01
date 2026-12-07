/**
 * The private fee balance of the batched era (founder decision 2026-12-07, design note
 * E1-LOTS-CONCEPTION-2026-12-07.md section 3). NOT WIRED: no wallet path calls this yet, and the program that accepts
 * these payments is not written. Pure planning only, so the rules below are pinned by tests before any code depends
 * on them.
 *
 * An envelope the wallet owns is worth its bare face. The relay fee F never rides on an envelope the wallet keeps: it
 * comes out of a separate note of the same wallet, the fee note. Two modes, the choice is the founder's:
 *   'payer-pays-reception' (proposed): the link in transit is worth face + F, so the receiver claims it with one input
 *     and no fee balance of its own; a send takes 2F from the payer's fee note.
 *   'each-pays-own': the link in transit is worth the bare face; a send takes F from the payer's fee note and the
 *     receiver needs its own fee note to claim.
 *
 * Three facts of the pool shape every rule here (read 2026-12-07):
 *   - a VJS names one tree and its two inputs sit in it (vjs.ts planVjs, buildAttempt);
 *   - a created note is at least V_min, and V_min > F (program validate_params);
 *   - a change below V_min is abandoned to the vault (vjs.ts planVjs, `delta`).
 * So a fee note is never allowed to end below V_min: this module refuses the payment and asks for a refill instead of
 * abandoning value.
 */
import type { OwnNote } from './notes';
import { PlanError, sameNote } from './vjs';

export type FeeMode = 'payer-pays-reception' | 'each-pays-own';
export interface FeeParams { F: bigint; V_min: bigint; C_note: bigint }

/** what one envelope payment takes from the payer's fee note */
export function sendCost(p: Pick<FeeParams, 'F'>, mode: FeeMode): bigint {
  return mode === 'payer-pays-reception' ? 2n * p.F : p.F;
}

/** the value of the link note in transit for an envelope of `face` */
export function transitValue(face: bigint, p: Pick<FeeParams, 'F'>, mode: FeeMode): bigint {
  return mode === 'payer-pays-reception' ? face + p.F : face;
}

/** a fee change the pool can hold: nothing at all, or a note of at least V_min */
function clean(change: bigint, p: Pick<FeeParams, 'V_min'>): boolean {
  return change === 0n || change >= p.V_min;
}

/** how many payments a fee note of `v` pays before it must be refilled, never abandoning value */
export function sendsLeft(v: bigint, p: FeeParams, mode: FeeMode): number {
  const cost = sendCost(p, mode);
  if (v < 0n || cost <= 0n) throw new Error('fee balance: bad value');
  const steps = v >= p.V_min + cost ? (v - p.V_min) / cost : 0n;
  const rest = v - steps * cost;
  return Number(steps + (rest === cost ? 1n : 0n));
}

export interface EnvelopePaymentPlan {
  envelope: OwnNote;
  feeNote: OwnNote;
  /** the note created for the receiver */
  linkValue: bigint;
  /** the payer's fee note after this payment (0: none is created) */
  feeChange: bigint;
  /** the relay's fee of this VJS */
  fee: bigint;
  /** true when the fee note left cannot pay one more send: the wallet offers a refill now */
  refillAdvised: boolean;
}

/**
 * Plan one envelope payment: inputs = the envelope and one fee note of the same tree; outputs = the link and the fee
 * change. Among the fee notes that fit, the smallest is spent, so a larger one stays whole. Refuses (never abandons):
 * 'fee-none' no ready fee note, 'fee-tree' fee notes only in another tree, 'fee-insufficient' none covers the cost,
 * 'fee-dirty' every fit would leave a change below V_min.
 */
export function planEnvelopePayment(o: { envelope: OwnNote; feeNotes: readonly OwnNote[]; p: FeeParams; mode: FeeMode }): EnvelopePaymentPlan {
  const { envelope: e, p, mode } = o;
  if (e.state !== 'ready' || e.v <= 0n || e.okind !== 0) throw new PlanError('envelope', 'the envelope to pay with is an own, ready note');
  if (e.g === undefined || e.era === undefined || e.idx === undefined) throw new PlanError('unflushed', 'note not in a tree yet');
  const linkValue = transitValue(e.v, p, mode);
  if (linkValue > p.C_note) throw new PlanError('note-range', 'a created note is at most C_note');
  const cost = sendCost(p, mode);
  const ready = o.feeNotes.filter((n) => n.state === 'ready' && n.v > 0n && n.okind === 0 && !sameNote(n, e));
  if (!ready.length) throw new PlanError('fee-none', 'no fee balance: load it before paying');
  const here = ready.filter((n) => n.g === e.g && n.era === e.era && n.idx !== undefined);
  if (!here.length) throw new PlanError('fee-tree', 'the fee balance sits in another tree: move it to the envelope\'s tree first');
  const enough = here.filter((n) => n.v >= cost);
  if (!enough.length) throw new PlanError('fee-insufficient', 'the fee balance does not cover this payment: refill it');
  const fits = enough.filter((n) => clean(n.v - cost, p)).sort((a, b) => (a.v < b.v ? -1 : a.v > b.v ? 1 : 0));
  if (!fits.length) throw new PlanError('fee-dirty', 'this payment would leave a fee balance below the note minimum: refill it first');
  const feeNote = fits[0];
  const feeChange = feeNote.v - cost;
  // balance of the VJS: inputs = outputs + the relay's fee
  if (e.v + feeNote.v !== linkValue + feeChange + p.F) throw new Error('fee balance: the payment does not balance');
  const others = here.filter((n) => n !== feeNote).some((n) => sendsLeft(n.v, p, mode) > 0);
  return { envelope: e, feeNote, linkValue, feeChange, fee: p.F, refillAdvised: sendsLeft(feeChange, p, mode) === 0 && !others };
}

/** Merge an old fee note with a fresh one of the same tree (a refill): one VJS, it pays F. */
export function planFeeRefill(old: OwnNote, fresh: OwnNote, p: FeeParams): { inputs: [OwnNote, OwnNote]; value: bigint; fee: bigint } {
  if (sameNote(old, fresh)) throw new PlanError('fee-refill', 'a refill merges two different notes');
  for (const n of [old, fresh]) if (n.state !== 'ready' || n.okind !== 0 || n.idx === undefined) throw new PlanError('unflushed', 'note not in a tree yet');
  if (old.g !== fresh.g || old.era !== fresh.era) throw new PlanError('fee-tree', 'the two fee notes sit in different trees: move the older one first');
  const value = old.v + fresh.v - p.F;
  if (value < p.V_min) throw new PlanError('fee-dirty', 'the merged fee balance would fall below the note minimum');
  if (value > p.C_note) throw new PlanError('note-range', 'a created note is at most C_note');
  return { inputs: old.v >= fresh.v ? [old, fresh] : [fresh, old], value, fee: p.F };
}

/** Move a fee note to the current tree (one input, it pays F). Refused when the move would abandon its value. */
export function planFeeMove(note: OwnNote, p: FeeParams): { value: bigint; fee: bigint } {
  if (note.state !== 'ready' || note.okind !== 0 || note.idx === undefined) throw new PlanError('unflushed', 'note not in a tree yet');
  const value = note.v - p.F;
  if (value < p.V_min) throw new PlanError('fee-dirty', 'moving this fee balance would leave less than the note minimum: refill it in its own tree, or merge it there');
  return { value, fee: p.F };
}
