/**
 * Forensics pass 3 (2026-10-07): the sealed submissions reached the site in 3 size classes (133+176,947, 98+176,912,
 * 93+176,907 bytes), so the relay could tell flow types apart by size. Every inner request is now padded to one
 * size per method before it is sealed; Binary HTTP ignores trailing zero padding (RFC 9292), so the gateway reads it.
 */
import { describe, expect, it } from 'vitest';
import { decodeRequest, encodeRequest } from '../src/ohttp/bhttp';
import { padInner, OHTTP_GET_PAD, OHTTP_POST_PAD } from '../src/transport/ohttp';
import { SUBMISSION_BYTES } from '../src/relayer/submission';

const req = (method: 'GET' | 'POST', path: string, n: number) =>
  encodeRequest({ method, scheme: 'https', authority: 'styx.cash', path, headers: method === 'POST' ? [['content-type', 'application/octet-stream']] : [], body: new Uint8Array(n).fill(9) });

describe('OHTTP inner padding (forensics pass 3)', () => {
  it('pads every POST to one size, whatever its path', () => {
    const a = padInner(req('POST', '/api/v2/relay', SUBMISSION_BYTES), 'POST');
    const b = padInner(req('POST', '/api/v2/migrate', SUBMISSION_BYTES), 'POST');
    const c = padInner(req('POST', '/api/v2/sweep', SUBMISSION_BYTES - 35), 'POST');
    expect(a.length).toBe(OHTTP_POST_PAD);
    expect(b.length).toBe(OHTTP_POST_PAD);
    expect(c.length).toBe(OHTTP_POST_PAD);
  });

  it('pads every GET to one size', () => {
    expect(padInner(req('GET', '/api/v2/relay', 0), 'GET').length).toBe(OHTTP_GET_PAD);
    expect(padInner(req('GET', '/api/v2/submitter', 0), 'GET').length).toBe(OHTTP_GET_PAD);
  });

  it('the gateway decodes a padded request exactly as the unpadded one', () => {
    const inner = req('POST', '/api/v2/relay', 1000);
    const d = decodeRequest(padInner(inner, 'POST'));
    expect(d.path).toBe('/api/v2/relay');
    expect(d.body.length).toBe(1000);
    expect(Array.from(d.body.slice(0, 3))).toEqual([9, 9, 9]);
  });
});
