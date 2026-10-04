import { describe, expect, it } from 'vitest';
import { chooseMigration, REFUSE_MESSAGES, routeSend, totalBalance, type RouteInput } from '../src/routing.js';
import { DEFAULT_POOL_PARAMS, F } from '../src/constants.js';

const SOL = 1_000_000_000n;
const p = DEFAULT_POOL_PARAMS;
const V1_POOL = 'V1PoolVault111111111111111111111111111111111';

function input(over: Partial<RouteInput>): RouteInput {
  return {
    amount: SOL,
    source: 'public-wallet',
    to: { kind: 'address', address: 'Payee1111111111111111111111111111111111111' },
    v2Ready: 0n,
    v1Notes: [],
    publicLamports: 10n * SOL,
    params: p,
    v1PoolAccounts: [V1_POOL],
    ...over,
  };
}

describe('routeSend (founder decision 2026-10-04 points 4 and 8: every send through v2)', () => {
  for (const [label, amt] of [['0.1', 100_000_000n], ['1', SOL], ['10', 10n * SOL]] as const) {
    it(`exactly ${label} SOL takes the v2 path from every source (no v1 path)`, () => {
      const big = 20n * SOL;
      for (const source of ['public-wallet', 'v2-balance', 'auto'] as const) {
        const r = routeSend(input({ amount: amt, source, v2Ready: big, publicLamports: big }));
        expect(r.route, source).toBe('v2');
      }
      // a v1 note of exactly that amount pays through migrate_v1 into v2, never a public v1 withdrawal
      const n = routeSend(input({ amount: amt - F, source: 'v1-note', to: { kind: 'request' }, v1Notes: [{ id: 'n1', lamports: amt }] }));
      expect(n.route).toBe('v2');
      expect(n.migration?.v1NoteIds).toEqual(['n1']);
    });
  }
  it('above 10 SOL is refused with its inline message, for an exit and for a private payment', () => {
    for (const to of [{ kind: 'address', address: 'Payee1111111111111111111111111111111111111' } as const, { kind: 'request' } as const]) {
      const r = routeSend(input({ amount: 15n * SOL, source: 'v2-balance', v2Ready: 40n * SOL, to }));
      expect(r.route).toBe('refused');
      expect(r.reason).toBe('above-cap');
      expect(REFUSE_MESSAGES['above-cap']).toMatch(/10 SOL/);
    }
    expect(routeSend(input({ amount: 10n * SOL + 100_000n, source: 'v2-balance', v2Ready: 40n * SOL })).reason).toBe('above-cap');
    expect(routeSend(input({ amount: 10n * SOL, source: 'v2-balance', v2Ready: 40n * SOL })).route).toBe('v2');
  });
  it('above the private balance is refused, with no v1 notes to move', () => {
    const r = routeSend(input({ amount: 3n * SOL, source: 'v2-balance', v2Ready: SOL }));
    expect(r.route).toBe('refused');
    expect(r.reason).toBe('insufficient');
  });
  it('1.1 SOL from the public wallet takes the v2 path (deposit first)', () => {
    const r = routeSend(input({ amount: 1_100_000_000n }));
    expect(r.route).toBe('v2');
    expect(r.needsDeposit).toBe(true);
  });
  it('0.25 SOL takes the v2 path', () => {
    expect(routeSend(input({ amount: 250_000_000n, source: 'v2-balance', v2Ready: SOL })).route).toBe('v2');
  });
  it('a v2 balance never pays into v1 through a public exit', () => {
    const r = routeSend(input({ amount: 500_000_000n, source: 'v2-balance', v2Ready: 2n * SOL, to: { kind: 'address', address: V1_POOL } }));
    expect(r.route).toBe('refused');
    expect(r.reason).toBe('v2-into-v1');
  });
  it('v2 payment above the v2 balance with a v1 note held: migrate_v1 with its residual shown first', () => {
    const r = routeSend(input({ amount: 1_500_000_000n, source: 'v2-balance', v2Ready: 600_000_000n, v1Notes: [{ id: 'old', lamports: SOL }] }));
    expect(r.route).toBe('v2');
    expect(r.migration?.v1NoteId).toBe('old');
    expect(r.migration?.residual).toMatch(/public/);
  });
  it('several v1 notes of the 0.1, 1 and 10 SOL pools: the smallest that closes the gap, else the largest first', () => {
    const notes = [{ id: 'a', lamports: 100_000_000n }, { id: 'b', lamports: SOL }, { id: 'c', lamports: 10n * SOL }];
    expect(chooseMigration(notes, 900_000_000n)?.map((n) => n.id)).toEqual(['b']);
    expect(chooseMigration(notes, 50_000_000n)?.map((n) => n.id)).toEqual(['a']);
    expect(chooseMigration(notes.slice(0, 2), 1_050_000_000n)?.map((n) => n.id)).toEqual(['b', 'a']);
    expect(chooseMigration(notes.slice(0, 2), 2n * SOL)).toBeNull();
    // a note outside the three pools is never moved
    expect(chooseMigration([{ id: 'x', lamports: 500_000_000n }], 100_000_000n)).toBeNull();
  });
  it('v2 payment above the v2 balance with no v1 notes: insufficient', () => {
    const r = routeSend(input({ amount: 1_500_000_000n, source: 'v2-balance', v2Ready: 600_000_000n }));
    expect(r.route).toBe('refused');
    expect(r.reason).toBe('insufficient');
  });
  it('auto: 1 SOL with a 1 SOL v1 note held and a v2 balance goes v2 without moving the note', () => {
    const r = routeSend(input({ amount: SOL, source: 'auto', v1Notes: [{ id: 'a', lamports: SOL }], v2Ready: 5n * SOL }));
    expect(r.route).toBe('v2');
    expect(r.migration).toBeUndefined();
  });
  it('v2 exit amounts must sit on the 0.0001 SOL grid and reach V_exit', () => {
    const off = routeSend(input({ amount: 1_234_567n * 1000n + 1n, source: 'v2-balance', v2Ready: 5n * SOL }));
    expect(off.route).toBe('refused');
    expect(off.reason).toBe('exit-grid');
    const low = routeSend(input({ amount: 1_500_000n, source: 'v2-balance', v2Ready: 5n * SOL }));
    expect(low.reason).toBe('exit-grid');
  });
  it('a v2 request payment checks the note range (V_min..C_note)', () => {
    const r = routeSend(input({ amount: 1_000_000n, source: 'v2-balance', v2Ready: 5n * SOL, to: { kind: 'request' } }));
    expect(r.route).toBe('refused');
    expect(r.reason).toBe('note-range');
  });
  it('the fee is counted in the v2 need', () => {
    const r = routeSend(input({ amount: SOL, source: 'v2-balance', v2Ready: SOL + F - 1n }));
    expect(r.route).toBe('refused');
    expect(routeSend(input({ amount: SOL, source: 'v2-balance', v2Ready: SOL + F })).route).toBe('v2');
  });
});

describe('totalBalance', () => {
  it('one total with its v1 notes and v2 funds', () => {
    const b = totalBalance({ v1Notes: [{ id: 'a', lamports: SOL }, { id: 'b', lamports: 100_000_000n }], v2Ready: 300_000_000n, v2Maturing: 50_000_000n });
    expect(b.totalLamports).toBe(1_450_000_000n);
    expect(b.v1Lamports).toBe(1_100_000_000n);
    expect(b.v2Lamports).toBe(350_000_000n);
  });
});
