import { describe, expect, it } from 'vitest';
import { planPaymentTopUp } from '../src/topup';
import { DEFAULT_POOL_PARAMS as P } from '../src/constants';
import { sumMatches } from '../src/guard';
import { planVjs } from '../src/vjs';
import type { OwnNote } from '../src/notes';

const SOL = 1_000_000_000n;
const note = (v: bigint, i: number): OwnNote => ({ id: `n${i}`, v, g: 0n, era: 0n, state: 'ready' } as unknown as OwnNote);
const pay = (amount: bigint) => ({ kind: 'request', amount } as never);

describe('verify:integrate r1: the top-up of a scheduled send keeps the payment to one VJS', () => {
  it('from an empty balance: at most two doors, never the sum that gives the payment away when another cover exists', () => {
    expect(planPaymentTopUp({ amountLamports: 400_000_000n, params: P, notes: [] })).toEqual([SOL]);
    expect(planPaymentTopUp({ amountLamports: 3_700_000_000n, params: P, notes: [] })).toEqual([5n * SOL]);
    // only 5 + 5 covers 7 SOL + F: telling, kept (the guard then holds the send until the crowd shows the same sum)
    const seven = planPaymentTopUp({ amountLamports: 7n * SOL, params: P, notes: [] })!;
    expect(seven).toEqual([5n * SOL, 5n * SOL]);
    expect(sumMatches(10n * SOL, 7n * SOL, P)).toBe(true);
    // 10 SOL + F is above two 5 SOL doors
    expect(planPaymentTopUp({ amountLamports: 10n * SOL, params: P, notes: [] })).toBeNull();
  });

  it('with notes: [] when one or two notes already cover it; one door next to one note otherwise', () => {
    expect(planPaymentTopUp({ amountLamports: SOL, params: P, notes: [SOL / 2n, SOL / 2n + P.F] })).toEqual([]);
    expect(planPaymentTopUp({ amountLamports: SOL, params: P, notes: [2n * SOL] })).toEqual([]);
    const withNote = planPaymentTopUp({ amountLamports: SOL, params: P, notes: [SOL / 2n] })!;
    expect(withNote.length).toBe(1);
    // three notes of 0.1: a greedy split of what is missing would add more notes; the plan stays spendable by one VJS
    const pieces = planPaymentTopUp({ amountLamports: 350_000_000n, params: P, notes: [100_000_000n, 100_000_000n, 100_000_000n] })!;
    const notes = [100_000_000n, 100_000_000n, 100_000_000n, ...pieces].map(note);
    expect(() => planVjs(notes, pay(350_000_000n), P, 'x')).not.toThrow();
  });

  it('over 400 amounts from 0.0025 to 9.99 SOL, with and without a held note, one VJS can spend the result and no piece set is telling when a quiet one exists', () => {
    const doorsSum = (xs: bigint[]) => xs.reduce((s, d) => s + d, 0n);
    const quiet = (xs: bigint[], a: bigint) => !sumMatches(doorsSum(xs), a, P) && !xs.some((d) => sumMatches(d, a, P));
    let telling = 0;
    for (let k = 0; k < 400; k++) {
      const a = P.V_min + BigInt(Math.floor(Math.random() * Number(9_990_000_000n - P.V_min)));
      for (const held of [[], [BigInt(Math.floor(Math.random() * 3e9)) + P.V_min]] as bigint[][]) {
        const pieces = planPaymentTopUp({ amountLamports: a, params: P, notes: held });
        if (pieces === null) {
          expect(a + P.F > 10n * SOL && a + P.F > 5n * SOL + (held[0] ?? 0n)).toBe(true);
          continue;
        }
        expect(pieces.length).toBeLessThanOrEqual(2);
        for (const d of pieces) expect(P.doors).toContain(d);
        const notes = [...held, ...pieces].map(note);
        expect(() => planVjs(notes, pay(a), P, 'x'), `${a} ${held} ${pieces}`).not.toThrow();
        if (held.length === 0 && !quiet(pieces, a)) {
          telling++;
          // kept only when no quiet cover of at most two doors exists
          for (const x of P.doors) for (const y of [0n, ...P.doors]) {
            const xs = y ? [x, y] : [x];
            if (doorsSum(xs) >= a + P.F && doorsSum(xs) - a - P.F <= P.C_note) expect(quiet(xs, a), `${a}: ${xs}`).toBe(false);
          }
        }
      }
    }
    expect(telling).toBeGreaterThan(0);
  });

  it('the change of a planned top-up never exceeds the note cap of the pool it runs on (C_note is a pool parameter; integrate repair r1, mutant TU3)', () => {
    const Q = { ...P, C_note: 500_000_000n };
    let planned = 0;
    for (let a = 10_000_000n; a <= 900_000_000n; a += 10_000_000n) {
      const pieces = planPaymentTopUp({ amountLamports: a, params: Q, notes: [] });
      if (pieces === null) continue;
      planned++;
      const change = pieces.reduce((s, d) => s + d, 0n) - a - Q.F;
      expect(change >= 0n && change <= Q.C_note, `${a}: ${pieces}`).toBe(true);
    }
    expect(planned).toBeGreaterThan(50);
  });
});

describe('WP10f item 2: one door per deposit action when one door covers the payment', () => {
  it('0.2 SOL from an empty balance is one quiet 0.5 SOL door, not 0.2 + 0.01 SOL (two doors from one wallet publish their sum)', () => {
    expect(planPaymentTopUp({ amountLamports: 200_000_000n, params: P, notes: [] })).toEqual([500_000_000n]);
    // over the amounts one door can cover: whenever one quiet door covers it, the plan is one door
    let one = 0;
    for (let a = 10_000_000n; a + P.F <= 5n * SOL; a += 37_000_000n) {
      const pieces = planPaymentTopUp({ amountLamports: a, params: P, notes: [] })!;
      const quietOne = P.doors.some((d) => d >= a + P.F && d - a - P.F <= P.C_note && !sumMatches(d, a, P) && (d - a - P.F === 0n || d - a - P.F >= P.V_min));
      if (quietOne) { expect(pieces.length, `${a}`).toBe(1); one++; }
    }
    expect(one).toBeGreaterThan(100);
  });
});
