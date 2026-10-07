/**
 * Founder 2026-10-07 point 86: no user IP may reach Helius. Every chain read of the app is sealed to our gateway's
 * key (OHTTP, RFC 9458) and posted to our site's read relay: the site sees the IP and a sealed body of a fixed size,
 * the gateway (the durable worker) sees the read and only the site's address, and the RPC sees only the worker. Over
 * real sockets: client (127.0.0.5) -> site relay (connects out from 127.0.0.7) -> worker (createRelayerHttpServer)
 * -> RPC (a local JSON-RPC server that records who calls it).
 */
import { describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGateway, keyConfigPin, MEDIA_REQ } from '../src/ohttp/index.js';
import { decodeRequest, decodeResponse } from '../src/ohttp/bhttp.js';
import type { FetchLike } from '../src/transport/http.js';
import {
  batched, OHTTP_READ_PATH, ohttpReader, plainReader, READ_PATH, READ_RELAY_HEADER, READ_REQUEST_UNIT, ReadRouteMissing, responseBucket,
} from '../src/transport/ohttpRead.js';
import { handleOhttp, handleOhttpRead } from '../src/server/handlers.js';
import { createReadGuard, createRelayLimiter, READ_MAX_BATCH, readRelayToken } from '../src/server/read.js';
import { createRelayerHttpServer } from '../src/server/node.js';
import { createPowGate, POW_HEADER, solvePow } from '../src/pow.js';
import type { Relayer } from '../src/relayer/index.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

const rb = (n: number) => randomBytes(platformCsprng, n);
const OWNER = 'GwWVHAZMtrG9yBBLSEJVJQC65wTAW2hmKnHC56zB8VBY';
const call = (method: string, params: unknown[] = [], id: number | string = 1) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
/** what the app sends, from the capture of 2026-10-07 (apps/web on devnet): global reads, a wallet's own reads, its deposit */
const READS = [
  call('getSlot', [{ commitment: 'confirmed' }]),
  call('getAccountInfo', ['49UQRiMLQ2upuEosw4jCuNCbv5LfzGc4sFcwXsu86dwE', { encoding: 'base64', commitment: 'finalized' }]),
  call('getSignaturesForAddress', [OWNER, { commitment: 'confirmed', limit: 50 }], 'dd69d0a9-570e-4200-9e2d-9746d3fd89e5'),
  call('getLatestBlockhash', [{ commitment: 'confirmed' }]),
  // a full-size legacy transaction (1,232 bytes) as web3.js sends it
  call('sendTransaction', [Buffer.from(rb(1232)).toString('base64'), { encoding: 'base64', preflightCommitment: 'confirmed' }]),
];

function listen(handler: http.RequestListener, host = '127.0.0.1'): Promise<{ server: http.Server; url: string }> {
  return new Promise((ok) => {
    const server = http.createServer(handler).listen(0, host, () => ok({ server, url: `http://${host}:${(server.address() as AddressInfo).port}` }));
  });
}
const readBody = (q: http.IncomingMessage) => new Promise<Uint8Array>((ok) => { const c: Buffer[] = []; q.on('data', (d) => c.push(d)); q.on('end', () => ok(new Uint8Array(Buffer.concat(c)))); });

/** FetchLike over node:http from a chosen source address (the "client IP") */
function fetchFrom(localAddress: string, extra: Record<string, string> = {}): FetchLike {
  return (url, init) => new Promise((ok, fail) => {
    const u = new URL(url);
    const q = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: init?.method ?? 'GET', localAddress, headers: { ...init?.headers, ...extra }, agent: false }, async (r) => {
      const b = await readBody(r);
      ok({ ok: (r.statusCode ?? 0) >= 200 && (r.statusCode ?? 0) < 300, status: r.statusCode ?? 0, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(Buffer.from(b).toString()) });
    });
    q.on('error', fail);
    if (init?.body) q.write(init.body);
    q.end();
  });
}

/** an in-memory relay -> gateway pair (no sockets): the relay records the sealed bodies it forwards */
async function memoryRoute(o: { upstream?: (b: string) => Promise<{ status: number; body: string }>; gatewayHasRead?: boolean } = {}) {
  const gw = await createGateway({ keyId: 3, secretKey: rb(32), randomBytes: rb });
  const rpcSeen: string[] = [];
  const upstream = o.upstream ?? (async (b: string) => {
    rpcSeen.push(b);
    const req = JSON.parse(b) as { id: unknown; method: string } | { id: unknown; method: string }[];
    const one = (x: { id: unknown; method: string }) => ({ jsonrpc: '2.0', id: x.id, result: x.method === 'getSlot' ? 508487305 : { method: x.method } });
    return { status: 200, body: JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)) };
  });
  const relaySeen: { len: number; text: string }[] = [];
  const relayOut: number[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const body = init?.body ?? new Uint8Array(0);
    relaySeen.push({ len: body.length, text: Buffer.from(body).toString('latin1') });
    const r = o.gatewayHasRead === false
      ? await handleOhttp(gw, {} as Relayer, new Uint8Array(32), body) // an older gateway: submissions only
      : await handleOhttpRead(gw, { upstream, guard: createReadGuard() }, body);
    const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
    relayOut.push(b.length);
    expect(url).toBe('https://styx.test/api/v2/ohttp-read');
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) };
  };
  const reader = ohttpReader({ relayUrl: 'https://styx.test/api/v2/ohttp-read', keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' }, fetchFn);
  return { gw, reader, rpcSeen, relaySeen, relayOut };
}

describe('chain reads over OHTTP (founder point 86)', () => {
  it('every read the app makes leaves the client as the same number of bytes; the relay sees no method, address or transaction', async () => {
    const m = await memoryRoute();
    for (const r of READS) {
      const out = await m.reader(r);
      expect(out.status).toBe(200);
      expect(JSON.parse(out.body).id).toBe(JSON.parse(r).id);
    }
    // the RPC got the exact JSON-RPC text, nothing added
    expect(m.rpcSeen).toEqual(READS);
    // one size on the wire for all of them: header 7 + enc 32 + the inner request padded to the unit + tag 16
    expect(new Set(m.relaySeen.map((x) => x.len))).toEqual(new Set([7 + 32 + READ_REQUEST_UNIT + 16]));
    for (const s of m.relaySeen) {
      for (const needle of ['getSignaturesForAddress', 'sendTransaction', 'getSlot', OWNER, '49UQRiML', '/api/v2/read', 'jsonrpc']) expect(s.text.includes(needle), needle).toBe(false);
    }
    // the answers are padded by the gateway to a bucket: a 1-number answer and a 100-byte one look the same
    expect(new Set(m.relayOut).size).toBe(1);
  });

  it('the gateway pads the inner response to a bucket and the client still reads the exact JSON', async () => {
    expect([0, 1, 1024].map(responseBucket)).toEqual([1024, 1024, 1024]);
    expect([1025, 2048, 2049, 65_536].map(responseBucket)).toEqual([2048, 2048, 4096, 65_536]);
    expect([65_537, 131_072, 131_073].map(responseBucket)).toEqual([131_072, 131_072, 196_608]);
    const big = 'x'.repeat(5_000);
    const m = await memoryRoute({ upstream: async (b) => ({ status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(b).id, result: big }) }) });
    const out = await m.reader(call('getTransaction', ['sig']));
    expect(JSON.parse(out.body).result).toBe(big);
    // 5,0xx bytes of JSON in a bhttp response, padded to 8,192, then the response nonce (16) and the tag (16)
    expect(m.relayOut[0]).toBe(16 + 8_192 + 16);
  });

  it('a batch above the server bound is split into parts and joined back in order (web3.js getParsedTransactions of 50)', async () => {
    const m = await memoryRoute();
    const batch = Array.from({ length: 50 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'getTransaction', params: [`s${i}`] }));
    const out = await m.reader(JSON.stringify(batch));
    expect(out.status).toBe(200);
    expect((JSON.parse(out.body) as { id: number }[]).map((x) => x.id)).toEqual(batch.map((x) => x.id));
    expect(m.rpcSeen.map((b) => (JSON.parse(b) as unknown[]).length)).toEqual([READ_MAX_BATCH, READ_MAX_BATCH, 10]);
    // the plain route splits the same way
    const seen: number[] = [];
    const plain = plainReader('https://styx.test/api/v2/read', async (_u, init) => {
      const req = JSON.parse(Buffer.from(init!.body!).toString()) as { id: number }[];
      seen.push(req.length);
      const b = new TextEncoder().encode(JSON.stringify(req.map((x) => ({ jsonrpc: '2.0', id: x.id, result: null }))));
      return { ok: true, status: 200, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) };
    });
    expect((JSON.parse((await plain(JSON.stringify(batch))).body) as unknown[]).length).toBe(50);
    expect(seen).toEqual([READ_MAX_BATCH, READ_MAX_BATCH, 10]);
    expect(batched).toBeTypeOf('function');
  });

  it('an older gateway without the read path, or a site without the read relay: ReadRouteMissing, so the app falls back and says so', async () => {
    const old = await memoryRoute({ gatewayHasRead: false });
    await expect(old.reader(call('getSlot'))).rejects.toBeInstanceOf(ReadRouteMissing);
    const gw = await createGateway({ keyId: 3, secretKey: rb(32), randomBytes: rb });
    const noRelay = ohttpReader({ relayUrl: 'https://styx.test/api/v2/ohttp-read', keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' },
      async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) }));
    await expect(noRelay(call('getSlot'))).rejects.toBeInstanceOf(ReadRouteMissing);
    // a busy relay is not a missing one: its status goes back to the caller (web3.js retries a 429 itself)
    const busy = ohttpReader({ relayUrl: 'https://styx.test/api/v2/ohttp-read', keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' },
      async () => ({ ok: false, status: 429, arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) }));
    expect((await busy(call('getSlot'))).status).toBe(429);
    // the key is pinned in the build: another gateway key refuses the route
    const other = await createGateway({ keyId: 3, secretKey: rb(32), randomBytes: rb });
    expect(() => ohttpReader({ relayUrl: 'https://styx.test/api/v2/ohttp-read', keyConfig: other.config, pin: keyConfigPin(gw.config), authority: 'styx.test' }, async () => { throw new Error('x'); })).toThrow(/pinned/);
  });

  it('the gateway opens only the read path on its read route and keeps the read guards (allow-list, size, caps)', async () => {
    const gw = await createGateway({ keyId: 3, secretKey: rb(32), randomBytes: rb });
    const { encapsulateRequest, decodeKeyConfig } = await import('../src/ohttp/index.js');
    const { encodeRequest } = await import('../src/ohttp/bhttp.js');
    const seen: string[] = [];
    const read = { upstream: async (b: string) => { seen.push(b); return { status: 200, body: '{"jsonrpc":"2.0","id":1,"result":1}' }; }, guard: createReadGuard() };
    const ask = async (path: string, body: string) => {
      const inner = encodeRequest({ method: 'POST', scheme: 'https', authority: 'styx.test', path, headers: [], body: new TextEncoder().encode(body) });
      const { encRequest, openResponse } = await encapsulateRequest(decodeKeyConfig(gw.config), inner);
      const r = await handleOhttpRead(gw, read, encRequest);
      return decodeResponse(await openResponse(r.body as Uint8Array));
    };
    expect((await ask('/api/v2/relay', call('getSlot'))).status).toBe(404);
    expect((await ask(READ_PATH, call('requestAirdrop', [OWNER, 1]))).status).toBe(400);
    expect((await ask(READ_PATH, call('getSlot'))).status).toBe(200);
    expect(seen).toEqual([call('getSlot')]);
    // garbage is refused before anything else
    expect((await handleOhttpRead(gw, read, rb(200))).status).toBe(400);
    expect(decodeRequest).toBeTypeOf('function');
  });

  it('the relay limit counts per address for the current minute only and keeps nothing after it', () => {
    let now = 0;
    const l = createRelayLimiter({ perMinute: 3, now: () => now });
    expect([1, 2, 3, 4].map(() => l.allow('198.51.100.7'))).toEqual([true, true, true, false]);
    expect(l.allow('198.51.100.8')).toBe(true);
    expect(l.size()).toBe(2);
    now += 60_000;
    expect(l.allow('198.51.100.7')).toBe(true);
    // the new minute dropped every address of the last one
    expect(l.size()).toBe(1);
  });
});

describe('end to end over sockets: client -> site relay -> worker gateway -> RPC', () => {
  it('the client address reaches the relay only, the RPC is called only by the worker, the read needs no proof of work but the relay token; submissions keep theirs', async () => {
    const CLIENT = '127.0.0.5';
    const RELAY_OUT = '127.0.0.7';
    const WORKER_OUT = '127.0.0.9';
    const powSecret = rb(32);
    const pow = createPowGate({ secret: powSecret, baseBits: 4, maxBits: 4 });
    const token = readRelayToken(powSecret);
    // the RPC (Helius role): it records who calls it and what
    const rpcSeen: { remote: string; body: string }[] = [];
    const rpc = await listen(async (q, r) => {
      const body = Buffer.from(await readBody(q)).toString();
      rpcSeen.push({ remote: q.socket.remoteAddress ?? '', body });
      r.writeHead(200, { 'content-type': 'application/json' });
      r.end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(body).id, result: 508487305 }));
    });
    const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const relayerCalls: string[] = [];
    const stubRelayer = new Proxy({}, { get: (_t, k) => () => { relayerCalls.push(String(k)); throw new Error('no relayer in this test'); } }) as unknown as Relayer;
    const worker = createRelayerHttpServer({
      relayer: stubRelayer, submitterKey: new Uint8Array(32), gateway: gw, ipMode: 'none', maxBodyBytes: 200_000, requestTimeoutMs: 5_000, headersTimeoutMs: 2_000, maxConnections: 64, pow,
      read: { upstream: async (text) => { const r = await fetchFrom(WORKER_OUT)(rpc.url, { method: 'POST', body: new TextEncoder().encode(text), headers: { 'content-type': 'application/json' } }); return { status: r.status, body: Buffer.from(await r.arrayBuffer()).toString() }; }, guard: createReadGuard(), relayToken: token },
    });
    const workerUrl = await new Promise<string>((ok) => worker.listen(0, '127.0.0.1', () => ok(`http://127.0.0.1:${(worker.address() as AddressInfo).port}`)));
    const workerSeen: { remote: string; headers: string; path: string }[] = [];
    worker.on('request', (q) => workerSeen.push({ remote: q.socket.remoteAddress ?? '', headers: JSON.stringify(q.headers), path: q.url ?? '' }));
    // the site relay (Vercel role): it sees the client, forwards the sealed body with its token, from its own address
    const relaySeen: { remote: string; body: string }[] = [];
    const relay = await listen(async (q, r) => {
      const body = await readBody(q);
      relaySeen.push({ remote: q.socket.remoteAddress ?? '', body: Buffer.from(body).toString('latin1') });
      const fwd = await fetchFrom(RELAY_OUT)(`${workerUrl}${OHTTP_READ_PATH}`, { method: 'POST', body, headers: { 'content-type': MEDIA_REQ, [READ_RELAY_HEADER]: token } });
      r.writeHead(fwd.status, { 'content-type': 'message/ohttp-res' }); r.end(new Uint8Array(await fwd.arrayBuffer()));
    });
    try {
      const reader = ohttpReader({ relayUrl: `${relay.url}/api/v2/ohttp-read`, keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' }, fetchFrom(CLIENT));
      for (const r of READS) expect((await reader(r)).status).toBe(200);
      expect(new Set(relaySeen.map((x) => x.remote))).toEqual(new Set([CLIENT]));
      for (const s of relaySeen) for (const needle of [OWNER, 'getSignaturesForAddress', 'jsonrpc']) expect(s.body.includes(needle)).toBe(false);
      expect(workerSeen.length).toBe(READS.length);
      expect(workerSeen.every((w) => w.remote === RELAY_OUT && !w.headers.includes(CLIENT))).toBe(true);
      expect(rpcSeen.map((x) => x.body)).toEqual(READS);
      expect(new Set(rpcSeen.map((x) => x.remote))).toEqual(new Set([WORKER_OUT]));
      expect(relayerCalls).toEqual([]);

      // straight to the worker without the site's token: refused before the gateway opens anything
      const direct = await fetchFrom('127.0.0.11')(`${workerUrl}${OHTTP_READ_PATH}`, { method: 'POST', body: rb(2_103), headers: { 'content-type': MEDIA_REQ } });
      expect(direct.status).toBe(403);
      expect(rpcSeen.length).toBe(READS.length);
      // the submission path still needs its proof of work (refused with 428 before the relayer)
      const sub = await fetchFrom('127.0.0.11')(`${workerUrl}/api/v2/ohttp`, { method: 'POST', body: rb(500), headers: { 'content-type': MEDIA_REQ } });
      expect(sub.status).toBe(428);
      const body = rb(500);
      const solved = solvePow(pow.challenge(), body);
      const sub2 = await fetchFrom('127.0.0.11', { [POW_HEADER]: solved.header })(`${workerUrl}/api/v2/ohttp`, { method: 'POST', body, headers: { 'content-type': MEDIA_REQ } });
      expect(sub2.status).toBe(400); // past the proof of work: a body that is not a sealed request
    } finally {
      for (const s of [rpc.server, relay.server, worker]) s.close();
    }
  });
});
