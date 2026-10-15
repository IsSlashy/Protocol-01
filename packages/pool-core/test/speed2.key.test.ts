/**
 * speed2-2026-10-15 item 3 (founder pick): the page reads the relayer's key at open; a payment that asks meanwhile shares
 * that read (one read of the key however many ask at once), and a failed read is read again by the next caller.
 */
import { describe, expect, it } from 'vitest';
import { createGateway, keyConfigPin } from '../src/ohttp/index.js';
import { decodeRequest, encodeResponse } from '../src/ohttp/bhttp.js';
import { ohttpRelayer } from '../src/transport/ohttp.js';
import { httpRelayer, type FetchLike } from '../src/transport/http.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

const rb = (n: number) => randomBytes(platformCsprng, n);
const answer = (status: number, body: Uint8Array = new Uint8Array(0)) => ({
  ok: status >= 200 && status < 300, status, arrayBuffer: async () => body.slice().buffer, json: async () => ({}),
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('the relayer key, read once (item 3)', () => {
  it('plain route: two callers at once make one read; after a failed read the next caller reads again', async () => {
    let reads = 0;
    let fail = true;
    const relayer = httpRelayer('https://styx.example', async () => { reads++; await sleep(10); if (fail) { fail = false; return answer(503); } return answer(200, new Uint8Array(32).fill(4)); });
    const [a, b] = await Promise.allSettled([relayer.submitter(), relayer.submitter()]);
    expect(reads).toBe(1);
    expect(a.status).toBe('rejected');
    expect(b.status).toBe('rejected');
    const [c, d] = await Promise.all([relayer.submitter(), relayer.submitter()]);
    expect(reads).toBe(2);
    expect(c[0]).toBe(4);
    expect(d).toBe(c);
    await relayer.submitter();
    expect(reads).toBe(2);
  });

  it('OHTTP route: two callers at once make one sealed read of the key', async () => {
    const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const route = { relayUrl: 'https://relay.example/ohttp', keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.example' };
    let reads = 0;
    const sealed: FetchLike = async (_url, init) => {
      reads++;
      const d = await gw.decapsulate(init!.body!);
      expect(decodeRequest(d.request).method).toBe('GET');
      await sleep(10);
      return answer(200, await d.respond(encodeResponse({ status: 200, headers: [], body: new Uint8Array(32).fill(9) })));
    };
    const relayer = ohttpRelayer(route, sealed);
    const [a, b] = await Promise.all([relayer.submitter(), relayer.submitter()]);
    expect(reads).toBe(1);
    expect(a[0]).toBe(9);
    expect(b).toBe(a);
  });
});
