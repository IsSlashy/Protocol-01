// S8 (displayed values, period check) and S16 (receipt-key anchor), SUBS 12.7.
import { describe, expect, it } from 'vitest';
import { bytesToHex } from './codec';
import { fingerprint, receiptKeygen, xwingKeygen } from './keys';
import { checkOffer, displayValues, signOffer, type OfferBody } from './offer';

const rk = receiptKeygen();
const xk = xwingKeygen();
const F = 650_000n;
const V_min = 2_250_000n;
const pool = { F, V_min, C_note: 10_000_000_000n, nowUnix: 1_000 };

function body(over: Partial<OfferBody> = {}): OfferBody {
  return {
    version: 1, merchantId: 'm1', planId: 'p1', P: 1_000_000_000n, T_days: 30, T: 6_480_000, pk_M: ['1', '2', '3', '4', '5'],
    G_c: 9_000, R_ret: 78_840_000, url: 'https://lic.example', receiptPk: bytesToHex(rk.publicKey),
    xwingPk: bytesToHex(xk.publicKey), expiry: 2_000, ...over,
  };
}

describe('S8 period check and displayed values', () => {
  it('accepts a 30-day offer with T within 10% and refuses T = 3,240,000 (control: without the check it bills twice)', () => {
    const ok = checkOffer(signOffer(body(), rk.secretKey), pool);
    expect(ok.ok).toBe(true);
    const half = signOffer(body({ T: 3_240_000 }), rk.secretKey);
    const r = checkOffer(half, pool);
    expect(r.errors).toContain('period');
    // positive control: what a wallet without the period check would display and bill
    const d = displayValues(half.body, 400, 3, F);
    expect(d.perDayLamports).toBeCloseTo((2 * 1e9) / 30, -1);
    expect(displayValues(body(), 400, 3, F).perDayLamports).toBeCloseTo(1e9 / 30, -1);
  });

  it('the 30-day bound is ceil(30 days / T) x P: P for 30 days, 0.25 SOL for 0.05 SOL per 7 days', () => {
    expect(displayValues(body(), 400, 3, F).per30DaysMax).toBe(1_000_000_000n);
    const weekly = body({ P: 50_000_000n, T_days: 7, T: 7 * 216_000 });
    const d = displayValues(weekly, 400, 3, F);
    expect(d.per30DaysMax).toBe(250_000_000n);
    expect(d.per30DaysMax).not.toBe(weekly.P); // control: one period shown "per 30 days" is red
    expect(d.outflowAtSubscription).toBe(4n * (50_000_000n + F));
    expect(d.setAsideLamports).toBe(150_000_000n);
  });

  it('refuses a price outside [F + V_min, C_note], a period under a day, a retention under a period; flags R_ret < 365 d', () => {
    expect(checkOffer(signOffer(body({ P: F + V_min - 1n }), rk.secretKey), pool).errors).toContain('price');
    expect(checkOffer(signOffer(body({ P: 10_000_000_001n }), rk.secretKey), pool).errors).toContain('price');
    expect(checkOffer(signOffer(body({ T_days: 0, T: 100 }), rk.secretKey), pool).errors).toContain('period');
    expect(checkOffer(signOffer(body({ R_ret: 1_000 }), rk.secretKey), pool).errors).toContain('retention');
    expect(checkOffer(signOffer(body({ R_ret: 100 * 216_000 }), rk.secretKey), pool).warnings).toContain('retention-short');
  });
  it('refuses an expired offer, at and after its expiry (verify r1: offer-expired)', () => {
    expect(checkOffer(signOffer(body({ expiry: 1_000 }), rk.secretKey), pool).errors).toContain('expired');
    expect(checkOffer(signOffer(body({ expiry: 999 }), rk.secretKey), pool).errors).toContain('expired');
    expect(checkOffer(signOffer(body(), rk.secretKey), { ...pool, nowUnix: 5_000 }).errors).toContain('expired');
    // control: a live offer has no error
    expect(checkOffer(signOffer(body({ expiry: 1_001 }), rk.secretKey), pool).errors).toEqual([]);
  });
});

describe('S16 receipt-key anchor', () => {
  const genuine = signOffer(body(), rk.secretKey);
  const fp = fingerprint(rk.publicKey);
  const relayKey = receiptKeygen();
  const relayOffer = signOffer(body({ receiptPk: bytesToHex(relayKey.publicKey), pk_M: ['9', '9', '9', '9', '9'] }), relayKey.secretKey);

  it('a link fingerprint is compared automatically; a mismatch refuses the offer', () => {
    expect(checkOffer(genuine, { ...pool, linkFingerprint: fp }).anchored).toBe(true);
    const r = checkOffer(relayOffer, { ...pool, linkFingerprint: fp });
    expect(r.ok).toBe(false);
    expect(r.errors).toContain('fingerprint-mismatch');
  });

  it('without a comparison the offer is unanchored (explicit confirmation needed); control: the relay offer passes then', () => {
    const r = checkOffer(relayOffer, pool);
    expect(r.ok).toBe(true);
    expect(r.anchored).toBe(false);
  });

  it('later offers of the same merchant are checked against the pinned key, pk_M included', () => {
    expect(checkOffer(relayOffer, { ...pool, pinnedReceiptPk: genuine.body.receiptPk }).errors).toContain('pinned-key-mismatch');
    const tampered = { ...genuine, body: { ...genuine.body, pk_M: ['9', '9', '9', '9', '9'] as [string, string, string, string, string] } };
    expect(checkOffer(tampered, { ...pool, pinnedReceiptPk: genuine.body.receiptPk }).errors).toContain('signature');
  });
});
