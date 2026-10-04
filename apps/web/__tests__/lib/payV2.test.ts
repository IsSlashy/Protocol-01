import { afterEach, describe, expect, it, vi } from 'vitest';
import { isStyxV2 } from '@/lib/pay-v2/switch';
import { checkFreeAmount, parseRecipient, requestAmount, NOTE_CAP_LAMPORTS } from '@/lib/pay-v2/amount';

/** The switch, the free amount and the receiving address of the classic screens with v2 on (founder 2026-10-04 point 7). */

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('the v2 switch', () => {
  it('is OFF unless NEXT_PUBLIC_STYX_V2 is exactly "1"', () => {
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '');
    expect(isStyxV2()).toBe(false);
    for (const v of ['0', 'true', 'on', ' 1', 'yes']) {
      vi.stubEnv('NEXT_PUBLIC_STYX_V2', v);
      expect(isStyxV2(), v).toBe(false);
    }
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    expect(isStyxV2()).toBe(true);
  });
});

const ctx = { spendable: 5_000_000_000n, fee: 650_000n, min: 2_250_000n };

describe('the free amount', () => {
  it('takes any amount up to the 10 SOL note cap, 0.1, 1 and 10 SOL included', () => {
    expect(NOTE_CAP_LAMPORTS).toBe(10_000_000_000n);
    const big = { ...ctx, spendable: 20_000_000_000n };
    expect(checkFreeAmount('0.37', ctx)).toEqual({ ok: true, lamports: 370_000_000n });
    expect(checkFreeAmount('0.1', ctx)).toEqual({ ok: true, lamports: 100_000_000n });
    expect(checkFreeAmount('1', ctx)).toEqual({ ok: true, lamports: 1_000_000_000n });
    expect(checkFreeAmount('10', big)).toEqual({ ok: true, lamports: 10_000_000_000n });
    expect(checkFreeAmount('1.123456789', ctx)).toEqual({ ok: true, lamports: 1_123_456_789n });
  });

  it('refuses above the cap and above the private balance, fee included, before any proof', () => {
    const big = { ...ctx, spendable: 20_000_000_000n };
    expect(checkFreeAmount('10.000000001', big)).toMatchObject({ ok: false, reason: 'overCap' });
    expect(checkFreeAmount('11', big)).toMatchObject({ ok: false, reason: 'overCap' });
    expect(checkFreeAmount('5', ctx)).toMatchObject({ ok: false, reason: 'overBalance' });
    expect(checkFreeAmount('4.99935', ctx)).toEqual({ ok: true, lamports: 4_999_350_000n });
    expect(checkFreeAmount('4.999350001', ctx)).toMatchObject({ ok: false, reason: 'overBalance' });
    // Unknown balance (still loading): the cap alone applies, and the balance check runs once it is known.
    expect(checkFreeAmount('9', { ...ctx, spendable: null })).toEqual({ ok: true, lamports: 9_000_000_000n });
  });

  it('names every other refusal', () => {
    expect(checkFreeAmount('', ctx)).toMatchObject({ ok: false, reason: 'empty' });
    expect(checkFreeAmount('abc', ctx)).toMatchObject({ ok: false, reason: 'format' });
    expect(checkFreeAmount('1.2.3', ctx)).toMatchObject({ ok: false, reason: 'format' });
    expect(checkFreeAmount('0', ctx)).toMatchObject({ ok: false, reason: 'zero' });
    expect(checkFreeAmount('0.0000000001', ctx)).toMatchObject({ ok: false, reason: 'precision' });
    expect(checkFreeAmount('0.002', ctx)).toMatchObject({ ok: false, reason: 'belowMin' });
    expect(checkFreeAmount('0.00225', ctx)).toEqual({ ok: true, lamports: 2_250_000n });
    // A payout to a public address is exact on the 0.0001 SOL grid.
    expect(checkFreeAmount('0.12345', { ...ctx, grid: 100_000n })).toMatchObject({ ok: false, reason: 'grid' });
    expect(checkFreeAmount('0.1234', { ...ctx, grid: 100_000n })).toEqual({ ok: true, lamports: 123_400_000n });
  });
});

const request = (amount: bigint) => {
  const raw = new Uint8Array(233);
  raw[0] = 1;
  new DataView(raw.buffer).setBigUint64(217, amount, true);
  return Buffer.from(raw).toString('base64url');
};

describe('the receiving address', () => {
  it('reads a Solana address, a payment request, or nothing', () => {
    expect(parseRecipient('7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU')).toEqual({
      kind: 'address',
      address: '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU',
    });
    const text = request(0n);
    expect(text).toHaveLength(311);
    expect(parseRecipient(`  ${text}\n`)).toEqual({ kind: 'request', text });
    expect(parseRecipient('')).toBeNull();
    expect(parseRecipient('not an address')).toBeNull();
    expect(parseRecipient(text.slice(1))).toBeNull();
  });

  it('reads the amount a request names, 0 for an open request', () => {
    expect(requestAmount(request(0n))).toBe(0n);
    expect(requestAmount(request(370_000_000n))).toBe(370_000_000n);
  });
});
