/**
 * Founder 2026-10-07 point 86: no user IP may reach Helius. With the v2 switch on, the app's Connection points at our
 * own site and every JSON-RPC call (reads, the wallet-signed deposit, its confirmation) goes sealed through the OHTTP
 * read relay, or through the site's plain read proxy when no OHTTP read route exists (then the route says so). Nothing
 * opens a WebSocket: confirmations are polled.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
// the real web3.js: a Connection and its JSON-RPC client run here (__tests__/setup.tsx stubs it for the screens)
vi.unmock('@solana/web3.js');
import { Connection, Keypair } from '@solana/web3.js';
import { createGateway, keyConfigPin } from '../../../../packages/pool-core/src/ohttp/index';
import { handleOhttpRead } from '../../../../packages/pool-core/src/server/handlers';
import { createReadGuard } from '../../../../packages/pool-core/src/server/read';
import { relayerRoute } from '../../../../packages/pool-core/src/transport/ohttp';
import { SUBMISSION_BYTES } from '../../../../packages/pool-core/src/relayer/submission';
import { appRpc, createReadRoute, ohttpReadRouteFromEnv, readRouteBase } from '@/lib/net/readRoute';
import { ohttpRouteFromEnv } from '@/lib/v2/live/ohttpRoute';

const ORIGIN = 'https://styx.test';
const ONION = 'http://' + 'a'.repeat(56) + '.onion';
const rb = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));

/** a fake network: the site's read relay (in front of an in-memory gateway) and the site's plain proxy, both answering
 *  from `rpc`; every URL the client asked is recorded */
async function network(o: { relay?: 'ok' | 'missing'; base?: string } = {}) {
  const BASE = o.base ?? ORIGIN;
  const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
  const urls: string[] = [];
  const rpcSeen: string[] = [];
  const rpc = async (text: string) => {
    rpcSeen.push(text);
    const one = (x: { id: unknown; method: string; params?: unknown[] }) => {
      const result = x.method === 'getSlot' ? 508487305
        : x.method === 'getLatestBlockhash' ? { context: { slot: 1 }, value: { blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 900 } }
          : x.method === 'sendTransaction' ? '5'.repeat(88)
            : x.method === 'getSignatureStatuses' ? { context: { slot: 2 }, value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: 'confirmed' }] }
              : x.method === 'getSignaturesForAddress' ? []
                : x.method === 'getAccountInfo' ? { context: { slot: 1 }, value: null }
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

describe('the app RPC with the v2 switch on (point 86)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('points at our own site, never at Helius, even with a Helius key in the build; under Tor the same routed path on the .onion', () => {
    const helius = 'https://devnet.helius-rpc.com/?api-key=K';
    expect(appRpc({ v2: true, torBase: null, origin: ORIGIN, fallback: helius })).toEqual({ endpoint: `${ORIGIN}/api/v2/read`, routed: true });
    expect(appRpc({ v2: true, torBase: ONION, origin: ORIGIN, fallback: helius })).toEqual({ endpoint: `${ONION}/api/v2/read`, routed: true });
    expect(readRouteBase(`${ONION}/api/v2/read`)).toBe(ONION);
    expect(readRouteBase(helius)).toBeNull();
    // the v1 build (switch off) is unchanged
    expect(appRpc({ v2: false, torBase: null, origin: ORIGIN, fallback: helius })).toEqual({ endpoint: helius, routed: false });
  });

  it('a web3.js Connection on the read route: every call is sealed to the read relay of our site, and the RPC gets the exact JSON-RPC', async () => {
    const n = await network();
    const route = createReadRoute({ origin: ORIGIN, ohttp: n.ohttp, fetchFn: n.fetchFn as unknown as typeof fetch });
    const conn = new Connection(route.endpoint, { commitment: 'confirmed', fetch: route.fetch, wsEndpoint: route.wsEndpoint });
    expect(await conn.getSlot()).toBe(508487305);
    expect(route.kind()).toBe('ohttp');
    expect(n.urls).toEqual([`${ORIGIN}/api/v2/ohttp-read`]);
    expect(JSON.parse(n.rpcSeen[0]).method).toBe('getSlot');
    // what the relay carried is sealed: no method name in it
    const sent = n.fetchFn.mock.calls[0][1]!.body as Uint8Array;
    expect(Buffer.from(sent).toString('latin1')).not.toContain('getSlot');
  });

  it('no OHTTP read route at the site or at the gateway: the reads move to the plain read proxy of our site, once, and the route says so', async () => {
    const n = await network({ relay: 'missing' });
    const seen: string[] = [];
    const route = createReadRoute({ origin: ORIGIN, ohttp: n.ohttp, fetchFn: n.fetchFn as unknown as typeof fetch });
    route.onKind((k) => seen.push(k));
    const conn = new Connection(route.endpoint, { commitment: 'confirmed', fetch: route.fetch, wsEndpoint: route.wsEndpoint });
    expect(await conn.getSlot()).toBe(508487305);
    expect(await conn.getSlot()).toBe(508487305);
    expect(route.kind()).toBe('site');
    expect(seen).toEqual(['site']);
    expect(n.urls).toEqual([`${ORIGIN}/api/v2/ohttp-read`, `${ORIGIN}/api/v2/read`, `${ORIGIN}/api/v2/read`]);
    // and without any OHTTP configuration, the plain proxy from the start
    const plain = createReadRoute({ origin: ORIGIN, ohttp: null, fetchFn: n.fetchFn as unknown as typeof fetch });
    expect(plain.kind()).toBe('site');
  });

  it('the wallet-signed deposit: the app submits the signed bytes and polls their confirmation through our route, no WebSocket', async () => {
    const n = await network();
    const route = createReadRoute({ origin: ORIGIN, ohttp: n.ohttp, fetchFn: n.fetchFn as unknown as typeof fetch });
    const conn = route.connection();
    const ws = vi.fn();
    vi.stubGlobal('WebSocket', ws);
    // what walletDepositSigner does (PayV2Live.tsx) once the wallet signed (signTransaction): blockhash, send, confirm
    const bh = await conn.getLatestBlockhash('confirmed');
    const sig = await conn.sendRawTransaction(Buffer.from(rb(600)), { skipPreflight: true });
    const res = await conn.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
    expect(res.value.err).toBeNull();
    expect(ws).not.toHaveBeenCalled();
    expect(new Set(n.urls)).toEqual(new Set([`${ORIGIN}/api/v2/ohttp-read`]));
    expect(n.rpcSeen.map((x) => JSON.parse(x).method)).toEqual(['getLatestBlockhash', 'sendTransaction', 'getSignatureStatuses']);
  });

  // founder 2026-10-10, double layer: under Tor the reads, the wallet-signed deposit and the relayer requests go sealed
  // through the .onion; the onion and our site see sealed bodies only, never a plain JSON-RPC body or a submission
  it('under Tor every content-bearing call goes sealed to the .onion: reads, the deposit and its polled confirmation, the relayer', async () => {
    const n = await network({ base: ONION });
    vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_CONFIG', Buffer.from(n.gw.config).toString('hex'));
    vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_KEY_PIN', keyConfigPin(n.gw.config));
    vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_RELAY_URL', 'https://styx.test/api/v2/ohttp');
    vi.stubEnv('NEXT_PUBLIC_P01_V2_OHTTP_READ_RELAY_URL', 'https://styx.test/api/v2/ohttp-read');
    try {
      // the configured relay URLs name the site: under Tor the .onion carries them anyway
      const readRoute = ohttpReadRouteFromEnv(ORIGIN, ONION)!;
      expect(readRoute.relayUrl).toBe(`${ONION}/api/v2/ohttp-read`);
      expect(ohttpReadRouteFromEnv(ORIGIN)!.relayUrl).toBe(`${ORIGIN}/api/v2/ohttp-read`);
      const route = createReadRoute({ origin: ONION, ohttp: readRoute, fetchFn: n.fetchFn as unknown as typeof fetch });
      expect(route.endpoint).toBe(`${ONION}/api/v2/read`);
      const conn = route.connection();
      const ws = vi.fn();
      vi.stubGlobal('WebSocket', ws);
      const bh = await conn.getLatestBlockhash('confirmed');
      const signed = Buffer.from(rb(600));
      const sig = await conn.sendRawTransaction(signed, { skipPreflight: true });
      const res = await conn.confirmTransaction({ signature: sig, ...bh }, 'confirmed');
      expect(res.value.err).toBeNull();
      expect(ws).not.toHaveBeenCalled();
      expect(new Set(n.urls)).toEqual(new Set([`${ONION}/api/v2/ohttp-read`]));
      expect(n.rpcSeen.map((x) => JSON.parse(x).method)).toEqual(['getLatestBlockhash', 'sendTransaction', 'getSignatureStatuses']);
      for (const [, init] of n.fetchFn.mock.calls) {
        const body = Buffer.from(init!.body as Uint8Array).toString('latin1');
        for (const needle of ['jsonrpc', 'sendTransaction', 'getLatestBlockhash', signed.toString('base64').slice(0, 24), sig]) expect(body).not.toContain(needle);
      }
      // the relayer: sealed to the worker's key and posted to <onion>/api/v2/ohttp, never a plain submission
      const relay = ohttpRouteFromEnv(ORIGIN, ONION)!;
      expect(relay.relayUrl).toBe(`${ONION}/api/v2/ohttp`);
      expect(relay.authority).toBe('styx.test');
      const sent: { url: string; body: Uint8Array; type?: string }[] = [];
      const r = relayerRoute({ endpoints: [ONION], ohttp: relay }, async (url, init) => {
        sent.push({ url, body: init!.body!, type: init?.headers?.['content-type'] });
        return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) };
      });
      expect(r.route.oblivious).toBe(true);
      const submission = rb(SUBMISSION_BYTES);
      await expect(r.submit(submission)).rejects.toThrow(/OHTTP relay: HTTP 503/);
      await expect(r.submitter()).rejects.toThrow(/OHTTP relay/);
      expect(sent.map((x) => x.url)).toEqual([`${ONION}/api/v2/ohttp`, `${ONION}/api/v2/ohttp`]);
      expect(sent.every((x) => x.type === 'message/ohttp-req')).toBe(true);
      expect(Buffer.from(sent[0].body).includes(Buffer.from(submission.subarray(0, 64)))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
