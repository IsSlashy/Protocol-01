/**
 * Audit 2026-12-04, plan step A4 (R-4): the devnet envelope relay wrapper (ops/styx-enveloppes-devnet/server.mjs,
 * createPowFront) now checks the proof of work before its ohttp bucket, with this gate's secret and rule copied in
 * plain node:crypto. Its test pins the vector below; this test pins the same vector on the worker's gate, so a change
 * to the rule here fails a test on both sides instead of letting the two drift apart.
 */
import { describe, expect, it } from 'vitest';
import { createPowGate, powDigest } from '../src/pow';

const SECRET = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const BUCKET = 14_700_000;
const AT = BUCKET * 120_000 + 5_000;
const BODY = new TextEncoder().encode('styx-envelope-wrapper-vector');
const HEADER = '14700000.00000000000039bb';
const CHALLENGE = 'c44c9e67790f7d0b68fbf41c4453cdf580f67ba821d771dba14ac7829740156f';
const DIGEST = '00099800f80431141b85471c6223c1357c0645336fe8f75ebfeb1e80b9ba6e9f';
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

describe('A4: the proof-of-work vector the envelope relay wrapper pins', () => {
  it('challenge, digest, 120 s buckets: accepted at 12 bits, weak at 13, reused once seen', () => {
    const at12 = createPowGate({ secret: SECRET, baseBits: 12, maxBits: 12, now: () => AT });
    const ch = at12.challenge();
    expect(ch).toEqual({ bucket: String(BUCKET), challenge: CHALLENGE, bits: 12, bucketMs: 120_000 });
    expect(hex(powDigest(unhex(CHALLENGE), BODY, unhex('00000000000039bb')))).toBe(DIGEST);
    expect(createPowGate({ secret: SECRET, baseBits: 13, maxBits: 13, now: () => AT }).check(HEADER, BODY)).toBe('pow-weak');
    expect(at12.check(HEADER, BODY)).toBeNull();
    expect(at12.check(HEADER, BODY)).toBe('pow-reused');
    expect(createPowGate({ secret: SECRET, baseBits: 12, maxBits: 12, now: () => AT + 240_000 }).check(HEADER, BODY)).toBe('pow-stale');
    expect(createPowGate({ secret: SECRET, baseBits: 12, maxBits: 12, now: () => AT + 120_000 }).check(HEADER, BODY)).toBeNull();
  });
});
