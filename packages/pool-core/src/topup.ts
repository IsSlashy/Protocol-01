/**
 * Top-ups (SD 9 "Top-ups independent of pending payments"): the wallet tops up
 * to a standing target the user set ahead, never to R(a + F) of a payment at
 * hand (the planner takes no payment). One door per deposit transaction, each
 * piece from its own one-time address, the pieces spread in time.
 */
import type { Csprng } from './rng.js';
import { randomBytes } from './rng.js';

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
