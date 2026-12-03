/**
 * D79 on the envelope relay worker (relay lane 2026-12-03): the two reserve layouts the worker may read on devnet
 * (56 bytes before the migration, 80 after it) and refillPreview against the program's refill_step
 * (programs/zk_shielded/src/value_pool/mod.rs: a period resets when now >= start + period, saturating; the amount is
 * the least of the relayer's shortfall, the reserve above its rent and what the period has left).
 */
import { Keypair } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { decodeFeeReserve, FEE_RESERVE_BYTES, FEE_RESERVE_V1_BYTES, refillPreview, type FeeReserve } from '../src/chain/feeReserve';

const U64_MAX = 0xffff_ffff_ffff_ffffn;
const relayer = Keypair.generate().publicKey;

/** a reserve of `len` bytes: the 80-byte layout cut or zero-padded (56: the layout of before D79, its first fields) */
function bytes(len: number, o: { period?: bigint; start?: bigint; used?: bigint } = {}) {
  const b = Buffer.alloc(Math.max(len, 80));
  b.write('P1V2FEE\0');
  b.writeBigUInt64LE(3n, 8);
  relayer.toBuffer().copy(b, 16);
  b.writeBigUInt64LE(50_000_000n, 48);
  b.writeBigUInt64LE(o.period ?? 86_400n, 56);
  b.writeBigUInt64LE(o.start ?? 0n, 64);
  b.writeBigUInt64LE(o.used ?? 0n, 72);
  return Buffer.from(b.subarray(0, len));
}

/** the program's refill_step, transcribed (u64 saturating arithmetic) */
function refillStep(target: bigint, relayerLamports: bigint, available: bigint, period: bigint, start: bigint, used: bigint, now: bigint) {
  const sat = (a: bigint, b: bigint) => (a > b ? a - b : 0n);
  const end = start + period > U64_MAX ? U64_MAX : start + period;
  const u = now >= end ? 0n : used;
  return [sat(target, relayerLamports), available, sat(target, u)].reduce((a, b) => (a < b ? a : b));
}

describe('D79 relay: the fee reserve layouts and the refill preview', () => {
  it('decodes the 56-byte reserve of before D79 as layout 1 and the 80-byte one as layout 2; any other size or magic is refused', () => {
    expect(FEE_RESERVE_V1_BYTES).toBe(56);
    expect(FEE_RESERVE_BYTES).toBe(80);
    expect(decodeFeeReserve(bytes(56))).toEqual({ era: 3n, relayer, targetLamports: 50_000_000n, layout: 1, periodSecs: 0n, periodStart: 0n, refilledLamports: 0n });
    expect(decodeFeeReserve(bytes(80, { period: 3_600n, start: 1_700_000_000n, used: 7n }))).toEqual({
      era: 3n, relayer, targetLamports: 50_000_000n, layout: 2, periodSecs: 3_600n, periodStart: 1_700_000_000n, refilledLamports: 7n,
    });
    for (const len of [0, 48, 55, 57, 64, 79, 81, 112]) expect(() => decodeFeeReserve(bytes(len)), String(len)).toThrow('Invalid pool fee reserve');
    for (const len of [56, 80]) {
      const b = bytes(len);
      b[7] ^= 1;
      expect(() => decodeFeeReserve(b), `magic ${len}`).toThrow('Invalid pool fee reserve');
    }
  });

  it('previews nothing on layout 1 (the program refuses it, 9153)', () => {
    const r = decodeFeeReserve(bytes(56));
    expect(refillPreview(r, { relayerLamports: 0n, reserveLamports: 10n ** 12n, reserveRent: 1_000_000n, now: 10n ** 10n })).toBe(0n);
  });

  it('previews what refill_step moves: at the period end the count resets, one second before it does not', () => {
    const start = 1_700_000_000n;
    const r = (used: bigint, period = 3_600n, s = start): FeeReserve => decodeFeeReserve(bytes(80, { period, start: s, used }));
    const o = { relayerLamports: 0n, reserveLamports: 200_000_000n, reserveRent: 1_000_000n };
    // the count of the period limits the amount until the period ends
    expect(refillPreview(r(50_000_000n), { ...o, now: start + 3_599n })).toBe(0n);
    expect(refillPreview(r(30_000_000n), { ...o, now: start + 3_599n })).toBe(20_000_000n);
    expect(refillPreview(r(50_000_000n), { ...o, now: start + 3_600n })).toBe(50_000_000n);
    expect(refillPreview(r(50_000_000n), { ...o, now: start + 3_601n })).toBe(50_000_000n);
    // each bound applies alone: the shortfall, the reserve above its rent, the period
    expect(refillPreview(r(0n), { ...o, relayerLamports: 45_000_000n, now: start })).toBe(5_000_000n);
    expect(refillPreview(r(0n), { ...o, reserveLamports: 4_000_000n, now: start })).toBe(3_000_000n);
    expect(refillPreview(r(0n), { ...o, reserveLamports: 1_000_000n, now: start })).toBe(0n);
    expect(refillPreview(r(0n), { ...o, relayerLamports: 60_000_000n, now: start })).toBe(0n);
    // a start near the top of u64: the end saturates, the period never ends before u64::MAX
    expect(refillPreview(r(50_000_000n, 3_600n, U64_MAX - 10n), { ...o, now: U64_MAX - 1n })).toBe(0n);
    // against the transcription, over a grid of the edge values
    for (const used of [0n, 1n, 49_999_999n, 50_000_000n])
      for (const now of [start - 1n, start, start + 3_599n, start + 3_600n, start + 10n ** 6n])
        for (const rel of [0n, 10_000_000n, 50_000_000n, 60_000_000n])
          for (const res of [0n, 1_000_000n, 1_000_001n, 30_000_000n, 200_000_000n])
            expect(refillPreview(r(used), { relayerLamports: rel, reserveLamports: res, reserveRent: 1_000_000n, now }), `${used} ${now} ${rel} ${res}`)
              .toBe(refillStep(50_000_000n, rel, res > 1_000_000n ? res - 1_000_000n : 0n, 3_600n, start, used, now));
  });
});
