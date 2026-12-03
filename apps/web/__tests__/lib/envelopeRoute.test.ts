/**
 * v1-route 2026-12-03 (founder: secure the V1 envelope shield in its process like v2, OHTTP and Tor; no user IP may
 * reach the RPC provider, point 86): the routing decisions of the envelope wallet.
 * - Its read route (lib/net/readRoute.ts, sealedOnly): with a read key in the build, a read, the wallet-signed deposit
 *   and its confirmation never go in clear to the site's plain read proxy, even when the sealed relay answers 404.
 * - Its service route under Tor (envelope-runtime ohttpRoute.ts envelopeRoutes): the mirror, the proof of work and the
 *   sealed requests go through our relayer's .onion, sealed to the same pinned key as outside Tor; outside Tor nothing
 *   changes. browserFetch accepts the build's own .onion only.
 * - The onion gateway (ops/styx-tor-gateway/nginx.conf) forwards every path the envelope client calls, and a sealed
 *   envelope submission fits its body limit and the site route's.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
// the real web3.js: a Connection and its JSON-RPC client run here (__tests__/setup.tsx stubs it for the screens)
vi.unmock('@solana/web3.js');
import { Connection, Keypair } from '@solana/web3.js';
import { createGateway, keyConfigPin } from '../../../../packages/pool-core/src/ohttp/index';
import { decodeRequest } from '../../../../packages/pool-core/src/ohttp/bhttp';
import { handleOhttpRead } from '../../../../packages/pool-core/src/server/handlers';
import { createReadGuard } from '../../../../packages/pool-core/src/server/read';
import { httpMirror, relayerRoute } from '@protocol-01/pool-core/envelope';
import { powFetch } from '@protocol-01/pool-core/envelope/transport/pow';
import { SUBMISSION_BYTES } from '@protocol-01/pool-core/envelope/relayer/submission';
import { createReadRoute, ENVELOPE_READS } from '@/lib/net/readRoute';
import { envelopeRoutes, ohttpRouteFromEnv, TOR_ROUTE_NOTICE, withTorNotice } from '@/envelope-runtime/lib/v2/live/ohttpRoute';

const ORIGIN = 'https://styx.test';
const ONION = 'http://' + 'e'.repeat(56) + '.onion';
const OTHER_ONION = 'http://' + 'f'.repeat(56) + '.onion';
const PROD = 'https://styx.cash';
const rb = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));
const NGINX = readFileSync(path.resolve(__dirname, '../../../../ops/styx-tor-gateway/nginx.conf'), 'utf8');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.doUnmock('@/lib/net/torRoute');
  vi.resetModules();
});

/** the site's read relay in front of an in-memory gateway, and the site's plain proxy; every URL asked is recorded */
async function network(o: { relay?: 'ok' | 'missing'; base?: string } = {}) {
  const BASE = o.base ?? ORIGIN;
  const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
  const urls: string[] = [];
  const rpcSeen: string[] = [];
  const rpc = async (text: string) => {
    rpcSeen.push(text);
    const one = (x: { id: unknown; method: string }) => {
      const result = x.method === 'getSlot' ? 508487305
        : x.method === 'getLatestBlockhash' ? { context: { slot: 1 }, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 900 } }
          : x.method === 'sendTransaction' ? '5'.repeat(88)
            : x.method === 'getSignatureStatuses' ? { context: { slot: 2 }, value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] }
              : null;
      return { jsonrpc: '2.0', id: x.id, result };
    };
    const req = JSON.parse(text);
    return { status: 200, body: JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)) };
  };
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    const body = init?.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init?.body as BodyInit).arrayBuffer());
    if (url === `${BASE}/api/v2/ohttp-read`) {
      if (o.relay === 'missing') return new Response('', { status: 404 });
      const r = await handleOhttpRead(gw, { upstream: rpc, guard: createReadGuard() }, body);
      return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } });
    }
    if (url === `${BASE}/api/v2/read`) {
      const r = await rpc(new TextDecoder().decode(body));
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected request to ${url}`);
  });
  const ohttp = { relayUrl: `${BASE}/api/v2/ohttp-read`, keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' };
  return { ohttp, fetchFn, urls, rpcSeen, gw };
}

describe('the envelope read route (sealed only)', () => {
  it('the deposit, its blockhash and its polled confirmation go sealed; the plain proxy is never asked', async () => {
    const n = await network();
    const route = createReadRoute({ origin: ORIGIN, ohttp: n.ohttp, fetchFn: n.fetchFn as unknown as typeof fetch, ...ENVELOPE_READS });
    const conn = route.connection();
    const ws = vi.fn();
    vi.stubGlobal('WebSocket', ws);
    const bh = await conn.getLatestBlockhash('confirmed');
    const signed = Buffer.from(rb(600));
    const sig = await conn.sendRawTransaction(signed, { skipPreflight: true });
    expect((await conn.confirmTransaction({ signature: sig, ...bh }, 'confirmed')).value.err).toBeNull();
    expect(route.kind()).toBe('ohttp');
    expect(ws).not.toHaveBeenCalled();
    expect(new Set(n.urls)).toEqual(new Set([`${ORIGIN}/api/v2/ohttp-read`]));
    expect(n.rpcSeen.map((x) => JSON.parse(x).method)).toEqual(['getLatestBlockhash', 'sendTransaction', 'getSignatureStatuses']);
    for (const [, init] of n.fetchFn.mock.calls) expect(Buffer.from(init!.body as Uint8Array).toString('latin1')).not.toContain('sendTransaction');
  });

  it('a 404 of the sealed relay fails the call and the next one is sealed again: no move to the plain proxy', async () => {
    const n = await network({ relay: 'missing' });
    const seen: string[] = [];
    const route = createReadRoute({ origin: ORIGIN, ohttp: n.ohttp, fetchFn: n.fetchFn as unknown as typeof fetch, sealedOnly: true });
    route.onKind((k) => seen.push(k));
    const conn = new Connection(route.endpoint, { commitment: 'confirmed', fetch: route.fetch, wsEndpoint: route.wsEndpoint, disableRetryOnRateLimit: true });
    await expect(conn.getSlot()).rejects.toThrow();
    await expect(conn.sendRawTransaction(Buffer.from(rb(300)), { skipPreflight: true })).rejects.toThrow();
    expect(route.kind()).toBe('ohttp');
    expect(seen).toEqual([]);
    expect(n.urls).toEqual([`${ORIGIN}/api/v2/ohttp-read`, `${ORIGIN}/api/v2/ohttp-read`]);
    expect(n.rpcSeen).toEqual([]);
    // the classic route (no mode) keeps its fall back, unchanged
    const classic = createReadRoute({ origin: ORIGIN, ohttp: n.ohttp, fetchFn: n.fetchFn as unknown as typeof fetch });
    expect(await new Connection(classic.endpoint, { fetch: classic.fetch, wsEndpoint: classic.wsEndpoint }).getSlot()).toBe(508487305);
    expect(classic.kind()).toBe('site');
  });

  it('a read key that does not match its pin refuses every call, nothing leaves; a build without a key keeps the plain proxy', async () => {
    const n = await network();
    const bad = { ...n.ohttp, pin: '00'.repeat(32) };
    const route = createReadRoute({ origin: ORIGIN, ohttp: bad, fetchFn: n.fetchFn as unknown as typeof fetch, sealedOnly: true });
    expect(route.kind()).toBe('ohttp');
    await expect(new Connection(route.endpoint, { fetch: route.fetch, wsEndpoint: route.wsEndpoint }).getSlot()).rejects.toThrow();
    expect(await route.link(new Uint8Array(16))).toBeNull();
    expect(n.urls).toEqual([]);
    // the classic route reads a bad pin as no key: the plain proxy
    expect(createReadRoute({ origin: ORIGIN, ohttp: bad, fetchFn: n.fetchFn as unknown as typeof fetch }).kind()).toBe('site');
    const none = createReadRoute({ origin: ORIGIN, ohttp: null, fetchFn: n.fetchFn as unknown as typeof fetch, sealedOnly: true });
    expect(none.kind()).toBe('site');
    expect(await new Connection(none.endpoint, { fetch: none.fetch, wsEndpoint: none.wsEndpoint }).getSlot()).toBe(508487305);
    expect(n.urls).toEqual([`${ORIGIN}/api/v2/read`]);
  });

  it('pageReadRoute: one route per mode; under the Tor signal a failed probe moves the held calls to the site route of the same mode', async () => {
    const n = await network({ relay: 'missing', base: window.location.origin });
    vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG', Buffer.from(n.gw.config).toString('hex'));
    vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN', keyConfigPin(n.gw.config));
    vi.stubGlobal('fetch', n.fetchFn);
    vi.resetModules();
    vi.doMock('@/lib/net/torRoute', async (orig) => ({ ...(await orig<Record<string, unknown>>()), torBaseOnce: async () => null }));
    const rr = await import('@/lib/net/readRoute');
    const sealedSite = rr.pageReadRoute(null, rr.ENVELOPE_READS)!;
    expect(rr.pageReadRoute(null, rr.ENVELOPE_READS)).toBe(sealedSite);
    expect(rr.pageReadRoute(null)).not.toBe(sealedSite);
    const held = rr.pageReadRoute(ONION, rr.ENVELOPE_READS)!;
    expect(held.endpoint).toBe(`${ONION}/api/v2/read`);
    // the probe failed (torBaseOnce null): the held call goes to the site's sealed-only route, whose relay answers 404
    await expect(new Connection(held.endpoint, { fetch: held.fetch, wsEndpoint: held.wsEndpoint, disableRetryOnRateLimit: true }).getSlot()).rejects.toThrow();
    expect(n.urls).toEqual([`${window.location.origin}/api/v2/ohttp-read`]);
    expect(sealedSite.kind()).toBe('ohttp');
    // the same call on the classic page route falls back to the plain proxy (unchanged)
    const classicHeld = rr.pageReadRoute(ONION)!;
    expect(await new Connection(classicHeld.endpoint, { fetch: classicHeld.fetch, wsEndpoint: classicHeld.wsEndpoint }).getSlot()).toBe(508487305);
    expect(n.urls.slice(1)).toEqual([`${window.location.origin}/api/v2/ohttp-read`, `${window.location.origin}/api/v2/read`]);
  });
});

describe('the envelope service route under Tor', () => {
  const stubPreview = async () => {
    const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    vi.stubEnv('NEXT_PUBLIC_STYX_ENVELOPE_OHTTP_RELAY_URL', '/envelope-service/api/v2/ohttp');
    vi.stubEnv('NEXT_PUBLIC_STYX_ENVELOPE_OHTTP_KEY_CONFIG', Buffer.from(gw.config).toString('hex'));
    vi.stubEnv('NEXT_PUBLIC_STYX_ENVELOPE_OHTTP_KEY_PIN', keyConfigPin(gw.config));
    return gw;
  };

  it('outside Tor: the same route as before (this site, the same key, pin, relay URL and authority)', async () => {
    for (const origin of [PROD, ORIGIN]) {
      if (origin === ORIGIN) await stubPreview();
      const r = envelopeRoutes(origin, null);
      expect(r.base).toBe(`${origin}/envelope-service`);
      // what PayV2Live computed before v1-route: ohttpRouteFromEnv(`${origin}/envelope-service`)
      expect(r.ohttp).toEqual(ohttpRouteFromEnv(`${origin}/envelope-service`));
      expect(r.ohttp!.relayUrl).toBe(`${origin}/envelope-service/api/v2/ohttp`);
      expect(r.ohttp!.authority).toBe(new URL(origin).host);
    }
  });

  it('under Tor on styx.cash: through the .onion, sealed to the production key (it was refused before: no route on an onion base)', () => {
    const before = ohttpRouteFromEnv(`${ONION}/envelope-service`);
    expect(before).toBeNull();
    const clear = envelopeRoutes(PROD, null).ohttp!;
    const r = envelopeRoutes(PROD, ONION);
    expect(r.base).toBe(`${ONION}/envelope-service`);
    expect(r.ohttp).toEqual({ ...clear, relayUrl: `${ONION}/envelope-service/api/v2/ohttp` });
    expect(r.ohttp!.authority).toBe('styx.cash');
  });

  it('under Tor on a preview: the preview key through the .onion; an onion base is never read as a deployment of its own', async () => {
    await stubPreview();
    const r = envelopeRoutes(ORIGIN, ONION);
    expect(r.ohttp).toEqual({ ...envelopeRoutes(ORIGIN, null).ohttp!, relayUrl: `${ONION}/envelope-service/api/v2/ohttp` });
    vi.stubEnv('NEXT_PUBLIC_STYX_ENVELOPE_OHTTP_KEY_PIN', '');
    expect(envelopeRoutes(ORIGIN, ONION).ohttp).toBeNull();
    expect(envelopeRoutes(ORIGIN, null).ohttp).toBeNull();
  });

  it('browserFetch: the build\'s own .onion only, the same four paths and methods as on this site', async () => {
    await stubPreview();
    vi.stubEnv('NEXT_PUBLIC_P01_V2_RELAYER_ENDPOINTS', `https://relay.example,${ONION}`);
    const seen: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${u}`);
      return new Response('{}', { status: 200 });
    }));
    const { browserFetch } = await import('@/envelope-runtime/lib/v2/live/PayV2Live');
    const here = window.location.origin;
    for (const base of [here, ONION]) {
      await browserFetch(`${base}/envelope-service/api/v2/mirror?last=1`);
      await browserFetch(`${base}/envelope-service/api/v2/pow`);
      await browserFetch(`${base}/envelope-service/api/v2/ohttp`, { method: 'POST', body: new Uint8Array(4), headers: { 'content-type': 'message/ohttp-req' } });
      await expect(browserFetch(`${base}/envelope-service/api/v2/relay`, { method: 'POST', body: new Uint8Array(4) })).rejects.toThrow(/Unexpected/);
      await expect(browserFetch(`${base}/api/v2/read`)).rejects.toThrow(/Unexpected/);
    }
    for (const u of [`${OTHER_ONION}/envelope-service/api/v2/pow`, `https://${'e'.repeat(56)}.onion/envelope-service/api/v2/pow`, 'https://relay.example/envelope-service/api/v2/pow', `${ONION}.evil.example/envelope-service/api/v2/pow`]) {
      await expect(browserFetch(u)).rejects.toThrow(/Unexpected/);
    }
    expect(seen).toEqual([here, ONION].flatMap((b) => [`GET ${b}/envelope-service/api/v2/mirror?last=1`, `GET ${b}/envelope-service/api/v2/pow`, `POST ${b}/envelope-service/api/v2/ohttp`]));
  });

  it('a payment under Tor: the PoW challenge and the sealed submission through the .onion; the gateway opens exactly the submission', async () => {
    const gw = await stubPreview();
    const route = envelopeRoutes(ORIGIN, ONION);
    const sent: { url: string; method: string; body?: Uint8Array; headers: Record<string, string> }[] = [];
    let opened: { method: string; path: string; body: Uint8Array } | null = null;
    const fetchFn = powFetch(async (url, init) => {
      sent.push({ url, method: init?.method ?? 'GET', body: init?.body, headers: init?.headers ?? {} });
      if (url.endsWith('/api/v2/pow')) {
        const j = { bucket: String(Math.floor(Date.now() / 60_000)), challenge: '00'.repeat(16), bits: 1, bucketMs: 60_000 };
        return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0), json: async () => j };
      }
      const d = await gw.decapsulate(init!.body!);
      opened = decodeRequest(d.request);
      return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) };
    }, async () => '1.test');
    const relayer = relayerRoute({ endpoints: [route.base], ohttp: route.ohttp }, fetchFn);
    expect(relayer.route.oblivious).toBe(true);
    const submission = rb(SUBMISSION_BYTES);
    await expect(relayer.submit(submission)).rejects.toThrow(/OHTTP relay: HTTP 503/);
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([`GET ${ONION}/envelope-service/api/v2/pow`, `POST ${ONION}/envelope-service/api/v2/ohttp`]);
    const post = sent[1];
    expect(post.headers['content-type']).toBe('message/ohttp-req');
    expect(post.headers['x-styx-pow']).toBe('1.test');
    expect(Buffer.from(post.body!).includes(Buffer.from(submission.subarray(0, 64)))).toBe(false);
    expect(opened!.method).toBe('POST');
    expect(opened!.path).toBe('/api/v2/relay');
    expect(opened!.authority).toBe('styx.test');
    expect(Buffer.from(opened!.body).equals(Buffer.from(submission))).toBe(true);
    // what the gateway and the site route take: client_max_body_size 256k, the site route's SUBMISSION_BYTES + 4096
    const limit = /^ {2}client_max_body_size (\d+)k;$/m.exec(NGINX);
    expect(limit).not.toBeNull();
    expect(post.body!.length).toBeLessThanOrEqual(Number(limit![1]) * 1024);
    expect(post.body!.length).toBeLessThanOrEqual(SUBMISSION_BYTES + 4096);
  });

  it('the route line: a sealed relayer through the .onion names Tor (as the classic app); a plain one keeps its notice', async () => {
    await stubPreview();
    const sealed = relayerRoute({ endpoints: [`${ONION}/envelope-service`], ohttp: envelopeRoutes(ORIGIN, ONION).ohttp }, async () => { throw new Error('no network'); });
    const named = withTorNotice(sealed, true);
    expect(named.route).toEqual({ oblivious: true, notice: TOR_ROUTE_NOTICE });
    // FreeAmountSend shows v2.send.routeTor when the notice names Tor; the classic app's notice is the same words
    expect(named.route.notice).toMatch(/Tor/);
    expect(readFileSync(path.resolve(__dirname, '../../lib/v2/live/PayV2Live.tsx'), 'utf8')).toContain(`notice: "${TOR_ROUTE_NOTICE}"`);
    expect(named.submit).toBe(sealed.submit);
    expect(withTorNotice(sealed, false)).toBe(sealed);
    expect(sealed.route.notice).not.toMatch(/Tor/);
    const plain = relayerRoute({ endpoints: [`${ONION}/envelope-service`], ohttp: null }, async () => { throw new Error('no network'); });
    expect(withTorNotice(plain, true)).toBe(plain);
    expect(plain.route.oblivious).toBe(false);
  });

  it('the onion gateway forwards every path the envelope client calls, and only those', async () => {
    const m = /^ {4}location ~ \^\/envelope-service\/api\/v2\/\(([a-z|]+)\)\$ \{$/m.exec(NGINX);
    expect(m).not.toBeNull();
    const allowed = new RegExp(`^/envelope-service/api/v2/(${m![1]})$`);
    expect(m![1].split('|').sort()).toEqual(['mirror', 'ohttp', 'pow', 'relay']);
    // the paths the client asks: the mirror (last window, a window, a range), the PoW challenge, the sealed requests
    const asked: string[] = [];
    const fake = async (url: string) => {
      asked.push(new URL(url).pathname);
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8), json: async () => ({ epoch: '3' }) };
    };
    const mirror = httpMirror(`${ONION}/envelope-service`, fake, { tail: true, ranges: true });
    await mirror.lastCompletedEpoch();
    await mirror.window(1n).catch(() => null);
    const route = envelopeRoutes(PROD, ONION).ohttp!;
    asked.push(new URL(route.relayUrl).pathname, '/envelope-service/api/v2/pow', '/envelope-service/api/v2/relay');
    expect(asked.length).toBeGreaterThanOrEqual(5);
    for (const p of asked) expect(p).toMatch(allowed);
    for (const p of ['/envelope-service/api/v2/sweep', '/envelope-service/api/v2/ohttp-read', '/envelope-service/api/v2/', '/api/v2/relay']) expect(p).not.toMatch(allowed);
    // the classic rule is still there, unchanged in shape
    expect(NGINX).toMatch(/^ {4}location \/api\/v2\/ \{$/m);
    expect(NGINX).toMatch(/^ {4}location = \/api\/v2 \{ return 404; \}$/m);
  });
});
