import { describe, expect, it } from 'vitest';
import { encodeRequest } from '../../../../packages/pool-core/src/notes';
import { encodeStatic } from '../../../../packages/pool-core/src/staticAddr';
import { appPayPath, payLinkFromUrl, payShareUrl, readPayFragment } from '@/lib/pay-v2/payLink';
import { parseRecipient } from '@/lib/pay-v2/amount';
import { claimShareUrl, readClaimLink } from '@/lib/pay-v2/claimLink';

/**
 * Clickable links (founder 2026-10-07 16:10): a request, a Styx address and a claim link travel as https links whose
 * payload sits after the "#" only, so it never reaches a server, a log, a CDN or a chat app's preview fetcher. The
 * payload is read back with the core's own decoders (decodeRequest, decodeStatic), never a pattern alone.
 */

const ORIGIN = 'https://styx.cash';
const request = (amount: bigint, expiry = 0n) =>
  encodeRequest({ version: 1, o: new Uint8Array(32).fill(3), S: new Uint8Array(184), amount, expiry });
const FIXED = request(5_000_000n);
const OPEN = request(0n);
const STATIC = encodeStatic({ d: 0, o: new Uint8Array(32).fill(5), pk: new Uint8Array(1216).fill(9) });

/** A 233-byte text a pattern accepts but the core refuses (version 0). */
const NOT_A_REQUEST = Buffer.from(new Uint8Array(233)).toString('base64url');

/** A claim link in the core's layout (format 2). */
function claimText() {
  const b = new Uint8Array(273);
  const dv = new DataView(b.buffer);
  b[0] = 2;
  dv.setBigUint64(1, 7_000_000n, true);
  dv.setBigUint64(1 + 8 + 64 + 64 + 32, 99_999n, true);
  return `styx-claim:${Buffer.from(b).toString('base64url')}`;
}

describe('the link format: https://<site>/pay#<kind>=<payload>', () => {
  it('puts a request and a Styx address after the "#" on the site\'s own origin', () => {
    expect(FIXED).toHaveLength(311);
    expect(payShareUrl('request', FIXED, ORIGIN)).toBe(`https://styx.cash/pay#request=${FIXED}`);
    expect(payShareUrl('address', STATIC, 'https://preview.vercel.app')).toBe(`https://preview.vercel.app/pay#address=${STATIC}`);
    const url = new URL(payShareUrl('request', FIXED, ORIGIN));
    // nothing of the payload in what a request line carries
    expect(url.pathname + url.search).toBe('/pay');
    expect(url.hash).toBe(`#request=${FIXED}`);
  });

  it('reads a request back with the core, its amount and expiry included', () => {
    expect(readPayFragment(`#request=${FIXED}`)).toEqual({ kind: 'request', text: FIXED, amount: 5_000_000n, expiry: 0n });
    expect(readPayFragment(`#request=${OPEN}`)).toEqual({ kind: 'request', text: OPEN, amount: 0n, expiry: 0n });
    // a percent-encoded fragment (some chat apps) reads the same
    expect(readPayFragment(`#request=${encodeURIComponent(FIXED)}`)?.text).toBe(FIXED);
  });

  it('reads a Styx address back with the core', () => {
    expect(STATIC.length).toBeGreaterThan(1600);
    expect(readPayFragment(`#address=${STATIC}`)).toEqual({ kind: 'address', text: STATIC, amount: 0n, expiry: 0n });
  });

  it('refuses what the core refuses, even when a pattern would match', () => {
    expect(NOT_A_REQUEST).toMatch(/^[A-Za-z0-9_-]{311}$/);
    expect(readPayFragment(`#request=${NOT_A_REQUEST}`)).toBeNull();
    expect(readPayFragment(`#address=${STATIC.slice(0, -4)}`)).toBeNull();
    expect(readPayFragment(`#address=${FIXED}`)).toBeNull();
    expect(readPayFragment(`#request=${STATIC}`)).toBeNull();
    expect(readPayFragment(`#request=${FIXED}!`)).toBeNull();
    expect(readPayFragment('#request=')).toBeNull();
    expect(readPayFragment('')).toBeNull();
    expect(readPayFragment('#app')).toBeNull();
    expect(readPayFragment(`#other=${FIXED}`)).toBeNull();
  });

  it('hands the payment to /app in the fragment again', () => {
    expect(appPayPath({ kind: 'request', text: FIXED })).toBe(`/app#request=${FIXED}`);
    expect(appPayPath({ kind: 'address', text: STATIC })).toBe(`/app#address=${STATIC}`);
  });
});

describe('a pasted https link', () => {
  it('is read as what it carries, from any origin (production, a preview, a local server)', () => {
    expect(payLinkFromUrl(`https://styx.cash/pay#request=${FIXED}`)?.text).toBe(FIXED);
    expect(payLinkFromUrl(`http://localhost:3000/pay#address=${STATIC}`)?.kind).toBe('address');
    expect(payLinkFromUrl(`  https://styx.cash/pay/#request=${OPEN}  `)?.text).toBe(OPEN);
    expect(payLinkFromUrl(FIXED)).toBeNull();
    expect(payLinkFromUrl(`https://styx.cash/docs#request=${FIXED}`)).toBeNull();
    expect(payLinkFromUrl(`https://styx.cash/pay#request=${NOT_A_REQUEST}`)).toBeNull();
  });

  it('Send takes the https link and the raw text alike (old raw texts keep working)', () => {
    expect(parseRecipient(`https://styx.cash/pay#request=${FIXED}`)).toEqual({ kind: 'request', text: FIXED });
    expect(parseRecipient(`https://styx.cash/pay#address=${STATIC}`)).toEqual({ kind: 'static', text: STATIC });
    expect(parseRecipient(FIXED)).toEqual({ kind: 'request', text: FIXED });
    expect(parseRecipient(STATIC)).toEqual({ kind: 'static', text: STATIC });
    expect(parseRecipient('7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU')).toEqual({ kind: 'address', address: '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU' });
    expect(parseRecipient(`https://styx.cash/pay#request=${NOT_A_REQUEST}`)).toBeNull();
  });

  it('a claim link opens from its https form and from the raw text', () => {
    const raw = claimText();
    const url = claimShareUrl(raw, ORIGIN);
    expect(url).toBe(`https://styx.cash/claim#${raw}`);
    expect(readClaimLink(url)).toMatchObject({ text: raw, amount: 7_000_000n, tExp: 99_999n });
    expect(readClaimLink(`https://styx.cash/claim#claim=${encodeURIComponent(raw)}`)?.text).toBe(raw);
    expect(readClaimLink(raw)?.text).toBe(raw);
    expect(readClaimLink('https://styx.cash/claim')).toBeNull();
  });
});
