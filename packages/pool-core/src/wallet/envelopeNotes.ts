import { LAMPORTS_PER_SOL, type PoolParams } from '../constants';
import { isEnvelopeDenominationSol } from '../fixedEnvelope';
import type { OwnNote } from '../notes';
import { PlanError, sameNote } from '../vjs';

export function noteFace(note: OwnNote, reserve: bigint): number | null {
  const value = note.v - reserve;
  if (note.okind !== 0 || value <= 0n || value % LAMPORTS_PER_SOL !== 0n) return null;
  const face = Number(value / LAMPORTS_PER_SOL);
  return isEnvelopeDenominationSol(face) ? face : null;
}

/** The principal always occupies slot one. A companion can cover only the fee shortfall.
 * Its whole envelope face, if any, must return as spendable change. */
export function envelopeInputs(primary: OwnNote, notes: OwnNote[], needed: bigint, p: PoolParams, reserveOf: (n: OwnNote) => bigint): OwnNote[] {
  if (primary.state !== 'ready') throw new PlanError('envelope-note', 'Select a ready envelope.');
  const short = needed - primary.v;
  if (short === 0n) return [primary];
  if (short < 0n) throw new PlanError('envelope-note', 'Select the exact envelope face.');
  let best: OwnNote | undefined;
  for (const n of notes) {
    if (n.state !== 'ready' || n.okind !== 0 || n.id === primary.id || sameNote(n, primary) || n.era !== primary.era || n.g !== primary.g) continue;
    const change = n.v - short;
    if (change < 0n || (change > 0n && change < p.V_min) || change > p.C_note) continue;
    const reserve = reserveOf(n);
    if (noteFace(n, reserve) !== null && reserve < short) continue;
    if (!best || n.v < best.v) best = n;
  }
  if (!best) throw new PlanError('envelope-fee', 'Separate private funds are required to cover the remaining fees.');
  return [primary, best];
}
