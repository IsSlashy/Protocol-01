/**
 * verify-fix 2026-10-11, Low 4 (mutants V6, V7): a failed answer keeps its HTTP status through both relayer
 * transports, so the wallet (wallet/core.ts refusalStatus) stops on a refusal (4xx) at once instead of sending the same
 * bytes again and throwing only after the landing wait.
 */
import { describe, expect, it } from 'vitest';
import { createGateway, keyConfigPin } from '../src/ohttp/index.js';
import { decodeRequest, encodeResponse } from '../src/ohttp/bhttp.js';
import { ohttpRelayer } from '../src/transport/ohttp.js';
import { httpRelayer, type FetchLike } from '../src/transport/http.js';
import { SUBMISSION_BYTES } from '../src/relayer/submission.js';
import { refusalStatus } from '../src/wallet/core.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

const rb = (n: number) => randomBytes(platformCsprng, n);
const answer = (status: number, body: Uint8Array = new Uint8Array(0)) => ({
  ok: status >= 200 && status < 300, status, arrayBuffer: async () => body.slice().buffer, json: async () => ({}),
});

describe('a refusal keeps its HTTP status through the relayer transports', () => {
  it('plain HTTP: a 409 from the relayer is thrown with status 409, which the wallet reads as a refusal', async () => {
    const relayer = httpRelayer('https://styx.example', async () => answer(409));
    const e = await relayer.submit(rb(SUBMISSION_BYTES)).catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 409 });
    expect(refusalStatus(e)).toBe(409);
  });

  it('OHTTP: a 4xx from the relay itself and a 4xx inside the sealed answer are thrown with their status', async () => {
    const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const route = { relayUrl: 'https://relay.example/ohttp', keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.example' };
    // the relay refuses before any gateway sees the request
    const e1 = await ohttpRelayer(route, async () => answer(403)).submit(rb(SUBMISSION_BYTES)).catch((x: unknown) => x);
    expect(e1).toMatchObject({ status: 403 });
    expect(refusalStatus(e1)).toBe(403);
    // the gateway opens the request and the relayer behind it answers 409, sealed in a 200 from the relay
    const sealed: FetchLike = async (_url, init) => {
      const d = await gw.decapsulate(init!.body!);
      expect(decodeRequest(d.request).method).toBe('POST');
      return answer(200, await d.respond(encodeResponse({ status: 409, headers: [], body: new Uint8Array(0) })));
    };
    const e2 = await ohttpRelayer(route, sealed).submit(rb(SUBMISSION_BYTES)).catch((x: unknown) => x);
    expect(e2).toMatchObject({ status: 409 });
    expect(refusalStatus(e2)).toBe(409);
  });
});
