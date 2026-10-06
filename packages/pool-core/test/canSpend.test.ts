/**
 * WP10c repair (verifier mustFix: survivor T13): the float-ledger rule behind Service.canSpend (the crank refill's
 * gate). A refill may leave the relayer key only down to stop-loss + floor + running flows x per-flow float: refused one
 * lamport under that line, accepted exactly at it.
 */
import { describe, expect, it } from 'vitest';
import { canSpendRule } from '../src/relayer/service';

describe('canSpendRule', () => {
  const o = { stopLoss: 50_000_000n, floor: 100_000_000n, running: 2n, perFlow: 34_398_800n };
  const line = o.stopLoss + o.floor + o.running * o.perFlow;
  it('accepts a refill that leaves exactly the line, refuses one lamport more', () => {
    const bal = 1_000_000_000n;
    expect(canSpendRule(bal, bal - line, o)).toBe(true);
    expect(canSpendRule(bal, bal - line + 1n, o)).toBe(false);
  });
  it('each term counts: without it the same refill would pass', () => {
    const bal = line + 10n;
    expect(canSpendRule(bal, 11n, o)).toBe(false);
    expect(canSpendRule(bal, 11n, { ...o, stopLoss: o.stopLoss - 1n })).toBe(true);
    expect(canSpendRule(bal, 11n, { ...o, floor: o.floor - 1n })).toBe(true);
    expect(canSpendRule(bal, 11n, { ...o, running: 1n })).toBe(true);
    expect(canSpendRule(bal, 11n, { ...o, perFlow: o.perFlow - 1n })).toBe(true);
  });
  it('a key under its line spends nothing, even a small refill', () => {
    expect(canSpendRule(line - 1n, 1n, o)).toBe(false);
    expect(canSpendRule(line, 0n, o)).toBe(true);
  });
});
