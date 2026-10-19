/**
 * Founder decision 79 (2026-10-07): in recoverable mode the value travels in the record body under a one-time pad,
 * so the words alone reopen a change note and a payment on a fixed-amount request. The self record carries
 * u64(v') XOR HKDF(self, nf_1, j, i); the payer writes the amount of every request record (fixed amounts too) under
 * the request's own pad, as it already did for open amounts. To anyone without the key a body must stay as uniform as
 * today's open-amount record (the reference). A forensics pass on these bodies is still required before mainnet.
 */
import { describe, expect, it } from 'vitest';
import { buildRecord, openAmountOf, selfValueOf, TAG_BYTES, KEM_BYTES } from '../src/records.js';
import { freshRequestSecret } from '../src/notes.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

const N = 1500;
const BODY = TAG_BYTES + KEM_BYTES;

/** chi-square of the byte values over 256 bins */
function chi2(bytes: number[]): number {
  const bins = new Array(256).fill(0);
  for (const b of bytes) bins[b]++;
  const e = bytes.length / 256;
  return bins.reduce((s, o) => s + ((o - e) * (o - e)) / e, 0);
}

/** the first 8 body bytes (where a value sits) of N records of one kind, all carrying the SAME value (worst case) */
function sample(kind: 'open' | 'fixed' | 'self') {
  const out: number[] = [];
  const firsts = new Set<string>();
  const self = randomBytes(platformCsprng, 32);
  for (let k = 0; k < N; k++) {
    const nf1 = randomBytes(platformCsprng, 32);
    const S = freshRequestSecret(platformCsprng);
    const rec = kind === 'self'
      ? buildRecord({ kind: 'self-recoverable', self, nf1, j: 1, i: 0, v: 123_456_789n }, platformCsprng)
      : buildRecord({ kind: 'request', S, nf1, j: 0, i: 0, openAmount: 123_456_789n }, platformCsprng);
    const head = rec.slice(BODY, BODY + 8);
    out.push(...head);
    firsts.add(Buffer.from(head).toString('hex'));
  }
  return { bytes: out, distinct: firsts.size };
}

// chi-square with 255 degrees of freedom: mean 255, sd about 22.6; 370 is past five sd (p below 1e-6)
const LIMIT = 370;

describe('record bodies stay uniform with the value in them (decision 79)', () => {
  it('the value is read back by the key holder: the self record under self, a fixed request under its S', () => {
    const self = randomBytes(platformCsprng, 32);
    const nf1 = randomBytes(platformCsprng, 32);
    const rec = buildRecord({ kind: 'self-recoverable', self, nf1, j: 1, i: 2, v: 987_654_321n }, platformCsprng);
    expect(selfValueOf(rec, self, nf1, 1, 2)).toBe(987_654_321n);
    expect(selfValueOf(rec, randomBytes(platformCsprng, 32), nf1, 1, 2)).not.toBe(987_654_321n);
    const S = freshRequestSecret(platformCsprng);
    const req = buildRecord({ kind: 'request', S, nf1, j: 0, i: 1, openAmount: 200_000_000n }, platformCsprng);
    expect(openAmountOf(req, S, nf1, 0, 1)).toBe(200_000_000n);
  });

  it('the same value in every record: the body bytes are as uniform as the open-amount reference, and never repeat', () => {
    // the test can see a body that is not uniform: the value with no pad, 8 fixed bytes in every record
    const plain = Array.from({ length: N }, () => [...new Uint8Array(new BigUint64Array([123_456_789n]).buffer)]).flat();
    expect(chi2(plain)).toBeGreaterThan(100 * LIMIT);
    const ref = sample('open');
    const fixed = sample('fixed');
    const self = sample('self');
    for (const [name, s] of [['reference (open amount)', ref], ['fixed amount', fixed], ['self (change)', self]] as const) {
      expect(chi2(s.bytes), name).toBeLessThan(LIMIT);
      expect(s.distinct, name).toBe(N);
    }
  }, 120_000);
});
