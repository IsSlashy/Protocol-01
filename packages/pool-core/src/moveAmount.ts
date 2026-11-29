/**
 * privacy-2026-11 fix 5 (plan review W4, the restore trap): a balance brought back from its 24 words beside the one
 * this device already holds is moved into it by private payments to requests of the current balance, one VJS each.
 * A VJS spends one note or two notes of one tree and pays F (planVjs), so "everything less F" is not one payment once
 * the balance holds three notes or notes in two trees: the move would wait for ever. This is the amount of the next
 * move: the largest one-VJS payment of the ready notes whose change is clean (0, or at least V_min, as planVjs keeps
 * it), at most C_note. null: nothing can move now (no ready note, or what is ready is below V_min + F).
 */
import type { PoolParams } from './constants';
import { sameNote } from './vjs';
import type { OwnNote } from './notes';

export function moveAmount(notes: readonly OwnNote[], p: PoolParams): bigint | null {
  const ready = notes.filter((n) => n.state === 'ready' && n.v > 0n);
  let best: bigint | null = null;
  const consider = (sum: bigint) => {
    let a = sum - p.F;
    if (a > p.C_note) {
      a = p.C_note;
      // a change above 0 and below V_min would be abandoned: leave V_min in change instead
      const ch = sum - p.F - a;
      if (ch > 0n && ch < p.V_min) a = sum - p.F - p.V_min;
    }
    if (a < p.V_min) return;
    if (best === null || a > best) best = a;
  };
  for (const n of ready) consider(n.v);
  for (let i = 0; i < ready.length; i++)
    for (let j = i + 1; j < ready.length; j++) {
      if (ready[i].g !== ready[j].g || ready[i].era !== ready[j].era) continue; // never two trees in one VJS
      if (sameNote(ready[i], ready[j])) continue;
      consider(ready[i].v + ready[j].v);
    }
  return best;
}
