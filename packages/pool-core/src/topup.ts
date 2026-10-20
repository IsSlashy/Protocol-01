/**
 * Top-ups (SD 9 "Top-ups independent of pending payments"): the wallet tops up
 * to a standing target the user set ahead, never to R(a + F) of a payment at
 * hand (the planner takes no payment). One door per deposit transaction, each
 * piece from its own one-time address, the pieces spread in time.
 */
import type { Csprng } from './rng';
import { randomBytes } from './rng';
import { mintedValue, type PoolParams } from './constants';
import { sumMatches } from './guard';

/**
 * The top-up of a scheduled send (founder 2026-10-04 point 21): the doors to deposit so that ONE VJS (at most two
 * inputs, one tree) pays `amount` + F. `notes` are the sender's unspent notes (ready or maturing) of the tree the next
 * deposit lands in; a piece may pair with one of them. Order: a top-up that does not add up to the payment (SD 9:
 * never R(a + F), never a change below V_min) before one that does; then a change of 0 or at least V_min; then fewer
 * pieces (WP10f item 2: several doors from one wallet publish their sum, and the change of a larger door stays in the
 * private balance); then the smallest deposit. A telling top-up is kept only when nothing else covers it. [] when the
 * notes already cover it; null when no top-up of at most two doors can (above 2 x the largest door less what one note
 * brings). `oneDoor` (sdkux-2026-10-17, the partner frame's funding tab): one door only, so nothing waits hours for a
 * second; null when no single door covers it (see oneDoorReach).
 */
export function planPaymentTopUp(o: { amountLamports: bigint; params: PoolParams; notes: readonly bigint[]; oneDoor?: boolean }): bigint[] | null {
  const p = o.params;
  const need = o.amountLamports + p.F;
  const vs = o.notes.filter((v) => v > 0n);
  for (let i = 0; i < vs.length; i++) {
    if (vs[i] >= need) return [];
    for (let j = i + 1; j < vs.length; j++) if (vs[i] + vs[j] >= need) return [];
  }
  const doors = [...p.doors].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const sets: { pieces: bigint[]; with: bigint }[] = [];
  for (let i = 0; i < doors.length; i++) {
    sets.push({ pieces: [doors[i]], with: 0n });
    for (const n of vs) sets.push({ pieces: [doors[i]], with: n });
    if (!o.oneDoor) for (let j = i; j < doors.length; j++) sets.push({ pieces: [doors[i], doors[j]], with: 0n });
  }
  let best: { pieces: bigint[]; key: [number, number, number, bigint] } | null = null;
  for (const s of sets) {
    // a door mints door - fee (founder points 30 and 34); the guard checks both the public door sum and the minted sum
    const doorSum = s.pieces.reduce((a, b) => a + b, 0n);
    const dep = s.pieces.reduce((a, b) => a + mintedValue(b, p.depositFeeBps), 0n);
    const total = dep + s.with;
    if (total < need || total - need > p.C_note) continue;
    const telling =
      sumMatches(dep, o.amountLamports, p) || sumMatches(doorSum, o.amountLamports, p) ||
      s.pieces.some((d) => sumMatches(d, o.amountLamports, p) || sumMatches(mintedValue(d, p.depositFeeBps), o.amountLamports, p)) ||
      (s.with > 0n && sumMatches(total, o.amountLamports, p));
    const ch = total - need;
    const key: [number, number, number, bigint] = [telling ? 1 : 0, ch === 0n || ch >= p.V_min ? 0 : 1, s.pieces.length, dep];
    if (!best || less(key, best.key)) best = { pieces: s.pieces, key };
  }
  return best ? best.pieces : null;
}

/**
 * sdkux-2026-10-17: the largest payment ONE deposit makes possible next to the notes held (those planPaymentTopUp
 * pairs a door with): the largest door's minted value plus the largest note, less F, never above the per-note cap.
 * planPaymentTopUp with `oneDoor` covers every amount up to it. A larger amount needs a second door, which the wallet
 * deposits only hours after the first (WP10f item 2).
 */
export function oneDoorReach(o: { params: PoolParams; notes: readonly bigint[] }): bigint {
  const p = o.params;
  const top = p.doors.reduce((m, d) => (d > m ? d : m), 0n);
  const held = o.notes.reduce((m, v) => (v > m ? v : m), 0n);
  const r = mintedValue(top, p.depositFeeBps) + held - p.F;
  return r > p.C_note ? p.C_note : r > 0n ? r : 0n;
}

/**
 * framedesign-2026-10-20 (founder: several deposits in a row, chosen per funding): the largest payment a top-up of at
 * most two pieces makes possible, the sets planPaymentTopUp weighs: two of the largest door, or the largest door beside
 * the largest note held; less F, never above the per-note cap. Above it no top-up of fresh deposits pays in one VJS
 * (at most two inputs): the amount must come down.
 */
export function twoDoorReach(o: { params: PoolParams; notes: readonly bigint[] }): bigint {
  const p = o.params;
  const top = mintedValue(p.doors.reduce((m, d) => (d > m ? d : m), 0n), p.depositFeeBps);
  const held = o.notes.reduce((m, v) => (v > m ? v : m), 0n);
  const r = top + (held > top ? held : top) - p.F;
  return r > p.C_note ? p.C_note : r > 0n ? r : 0n;
}

function less(a: [number, number, number, bigint], b: [number, number, number, bigint]): boolean {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

export interface TopUpPiece { door: bigint; delaySeconds: number }

/** [E] spread between two pieces: 1 to 6 hours, uniform. */
export const SPREAD_MIN_S = 3_600;
export const SPREAD_MAX_S = 6 * 3_600;

export function planTopUp(o: { targetLamports: bigint; balanceLamports: bigint; doors: readonly bigint[]; rng: Csprng }): TopUpPiece[] {
  const doors = [...o.doors].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  let gap = o.targetLamports - o.balanceLamports;
  if (gap <= 0n) return [];
  const smallest = doors[doors.length - 1];
  gap = ((gap + smallest - 1n) / smallest) * smallest; // whole doors, rounded up
  const pieces: TopUpPiece[] = [];
  let t = 0;
  for (const d of doors) {
    while (gap >= d) {
      pieces.push({ door: d, delaySeconds: t });
      gap -= d;
      const r = randomBytes(o.rng, 4);
      t += SPREAD_MIN_S + Math.floor(((r[0] | (r[1] << 8) | (r[2] << 16)) / 0x1000000) * (SPREAD_MAX_S - SPREAD_MIN_S));
    }
  }
  return pieces;
}
