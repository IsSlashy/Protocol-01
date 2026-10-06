/**
 * WP10c (Railway latency run, 2026-10-06): the worker refused 'the t_lo names no checkpoint the relayer knows' when a
 * wallet's mirror had seen a checkpoint the worker's replica had not pulled yet; the wallet then proved again. The
 * row is now found in the chain's checkpoint table (the one vp_vjs reads) when the replica does not know it yet.
 */
import { describe, expect, it } from 'vitest';
import { rowOfTable } from '../src/relayer/precheck.js';

function table(rows: number, filled: { r: number; slot: bigint; number: bigint }[]): Uint8Array {
  const k = new Uint8Array(32 + 64 * rows);
  const dv = new DataView(k.buffer);
  dv.setBigUint64(16, BigInt(rows), true);
  for (const f of filled) { const o = 32 + 64 * f.r; dv.setBigUint64(o + 8, f.slot, true); dv.setBigUint64(o + 24, f.number, true); }
  return k;
}

describe('the checkpoint row of a statement', () => {
  it('from the replica when it knows it; else from the chain table; else refused', () => {
    const k = table(16, [{ r: 4, slot: 9_000n, number: 21n }, { r: 5, slot: 9_750n, number: 22n }]);
    expect(rowOfTable([{ slot: 9_000n, number: 21n }], k, 9_000n)).toBe(4n);
    expect(rowOfTable([{ slot: 9_000n, number: 21n }], k, 9_750n)).toBe(5n);
    expect(() => rowOfTable([], k, 10_500n)).toThrow(/no checkpoint/);
  });
});
