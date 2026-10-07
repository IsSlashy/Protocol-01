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
import { appRpc, createReadRoute } from '@/lib/net/readRoute';

const ORIGIN = 'https://styx.test';
const rb = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(Math.random() * 256));

/** a fake network: the site's read relay (in front of an in-memory gateway) and the site's plain proxy, both answering
 *  from `rpc`; every URL the client asked is recorded */
async function network(o: { relay?: 'ok' | 'missing' } = {}) {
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
    if (url === `${ORIGIN}/api/v2/ohttp-read`) {
      if (o.relay === 'missing') return new Response('', { status: 404 });
      const r = await handleOhttpRead(gw, { upstream: rpc, guard: createReadGuard() }, body);
      return new Response(r.body as BodyInit, { status: r.status, headers: { 'content-type': r.contentType } });
    }
    if (url === `${ORIGIN}/api/v2/read`) {
      const r = await rpc(new TextDecoder().decode(body));
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected request to ${url}`);
  });
  const ohttp = { relayUrl: `${ORIGIN}/api/v2/ohttp-read`, keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' };
  return { ohttp, fetchFn, urls, rpcSeen };
}

describe('the app RPC with the v2 switch on (point 86)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('points at our own site, never at Helius, even with a Helius key in the build; Tor keeps its .onion read path', () => {
    const helius = 'https://devnet.helius-rpc.com/?api-key=K';
    expect(appRpc({ v2: true, torBase: null, origin: ORIGIN, fallback: helius })).toEqual({ endpoint: `${ORIGIN}/api/v2/read`, routed: true });
    const onion = 'http://' + 'a'.repeat(56) + '.onion';
    expect(appRpc({ v2: true, torBase: onion, origin: ORIGIN, fallback: helius })).toEqual({ endpoint: `${onion}/api/v2/read`, routed: false });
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
});
