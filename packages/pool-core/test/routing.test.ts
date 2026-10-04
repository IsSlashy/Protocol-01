import { describe, expect, it } from 'vitest';
import { routeSend, totalBalance, type RouteInput } from '../src/routing.js';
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

describe('routeSend (founder routing 2026-09-28)', () => {
  it('exactly 1 SOL from the public wallet takes the v1 path', () => {
    expect(routeSend(input({ amount: SOL })).route).toBe('v1');
  });
  it('exactly 0.1 SOL from the public wallet takes the v1 path', () => {
    expect(routeSend(input({ amount: 100_000_000n })).route).toBe('v1');
  });
  it('exactly 1 SOL from a v1 note takes the v1 path', () => {
    const r = routeSend(input({ amount: SOL, source: 'v1-note', v1Notes: [{ id: 'n1', lamports: SOL }] }));
    expect(r.route).toBe('v1');
    expect(r.v1NoteId).toBe('n1');
  });
  it('1.1 SOL from the public wallet takes the v2 path (deposit first)', () => {
    const r = routeSend(input({ amount: 1_100_000_000n }));
    expect(r.route).toBe('v2');
    expect(r.needsDeposit).toBe(true);
  });
  it('0.25 SOL takes the v2 path', () => {
    expect(routeSend(input({ amount: 250_000_000n, source: 'v2-balance', v2Ready: SOL })).route).toBe('v2');
  });
  it('1 SOL from the v2 balance stays on the v2 path', () => {
    const r = routeSend(input({ amount: SOL, source: 'v2-balance', v2Ready: 2n * SOL }));
    expect(r.route).toBe('v2');
  });
  it('a v2 balance never pays into v1 through a public exit', () => {
    const r = routeSend(input({ amount: 500_000_000n, source: 'v2-balance', v2Ready: 2n * SOL, to: { kind: 'address', address: V1_POOL } }));
    expect(r.route).toBe('refused');
    expect(r.reason).toBe('v2-into-v1');
  });
  it('a v1 note of 0.1 SOL cannot pay 0.25 SOL on v1', () => {
    const r = routeSend(input({ amount: 250_000_000n, source: 'v1-note', v1Notes: [{ id: 'n', lamports: 100_000_000n }] }));
    expect(r.route).not.toBe('v1');
  });
  it('v2 payment above the v2 balance with a v1 note held: migrate_v1 offered with its residual shown first', () => {
    const r = routeSend(input({ amount: 1_500_000_000n, source: 'v2-balance', v2Ready: 600_000_000n, v1Notes: [{ id: 'old', lamports: SOL }] }));
    expect(r.route).toBe('v2');
    expect(r.migration?.v1NoteId).toBe('old');
    expect(r.migration?.residual.length).toBeGreaterThan(20);
  });
  it('v2 payment above the v2 balance with no v1 notes: insufficient', () => {
    const r = routeSend(input({ amount: 1_500_000_000n, source: 'v2-balance', v2Ready: 600_000_000n }));
    expect(r.route).toBe('refused');
    expect(r.reason).toBe('insufficient');
  });
  it('auto: 1 SOL with a 1 SOL v1 note held goes v1 from the note', () => {
    const r = routeSend(input({ amount: SOL, source: 'auto', v1Notes: [{ id: 'a', lamports: SOL }], v2Ready: 5n * SOL }));
    expect(r.route).toBe('v1');
    expect(r.v1NoteId).toBe('a');
  });
  it('auto: 1 SOL with no v1 note and a v2 balance goes v2', () => {
    expect(routeSend(input({ amount: SOL, source: 'auto', v2Ready: 5n * SOL })).route).toBe('v2');
  });
  it('auto: 1.3 SOL never goes v1', () => {
    expect(routeSend(input({ amount: 1_300_000_000n, source: 'auto', v1Notes: [{ id: 'a', lamports: SOL }], v2Ready: 5n * SOL })).route).toBe('v2');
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
