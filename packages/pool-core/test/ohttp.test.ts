/**
 * Oblivious HTTP between the wallet and our relayer (founder 2026-10-04 point 9):
 * the RFC 9458 Appendix A vectors, the key pin, the endpoint list (.onion), and an
 * end to end run over real sockets: client (127.0.0.5) -> local relay -> gateway
 * (the relay connects from 127.0.0.7) -> relayer. The client address must never
 * reach the relayer's handler, store or logs; the plain route is the control.
 */
import { describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGateway, decodeKeyConfig, encapsulateRequest, keyConfigPin, MEDIA_REQ } from '../src/ohttp/index.js';
import { decodeRequest, decodeResponse } from '../src/ohttp/bhttp.js';
import { ohttpRelayer, parseRelayerEndpoints, relayerEndpointOk, relayerRoute, ROUTE_NOTICE_PLAIN } from '../src/transport/ohttp.js';
import { httpRelayer, type FetchLike } from '../src/transport/http.js';
import { handleOhttp, handleOhttpKeys, handleRelay, OHTTP_LIMIT_KEY } from '../src/server/handlers.js';
import { createRelayer, encodeSubmission, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { computeExt, encodeStatement, type Statement } from '../src/vjs.js';
import { F, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';

const hx = (s: string) => Uint8Array.from(Buffer.from(s.replace(/\s/g, ''), 'hex'));
const H = (b: Uint8Array) => Buffer.from(b).toString('hex');
const rb = (n: number) => randomBytes(platformCsprng, n);
const V = {
  skR: '3c168975674b2fa8e465970b79c8dcf09f1c741626480bd4c6162fc5b6a98e1a',
  config: '01002031e1f05a740102115220e9af918f738674aec95f54db6e04eb705aae8e79815500080001000100010003',
  request: '00034745540568747470730b6578616d706c652e636f6d012f',
  skE: 'bc51d5e930bda26589890ac7032f70ad12e4ecb37abb1b65b1256c9c48999c73',
  pkE: '4b28f881333e7c164ffc499ad9796f877f4e1051ee6d31bad19dec96c208b472',
  encRequest: '010020000100014b28f881333e7c164ffc499ad9796f877f4e1051ee6d31bad19dec96c208b4726374e469135906992e1268c594d2a10c695d858c40a026e7965e7d86b83dd440b2c0185204b4d63525',
  response: '0140c8',
  nonce: 'c789e7151fcba46158ca84b04464910d',
  encResponse: 'c789e7151fcba46158ca84b04464910d86f9013e404feea014e7be4a441f234f857fbd',
};

describe('RFC 9458 Appendix A vectors', () => {
  it('key config, encapsulated request, gateway decapsulation and encapsulated response match the RFC', async () => {
    // the RFC config lists two suites (AES-128-GCM and ChaCha20-Poly1305); the gateway publishes the one it runs
    const gw = await createGateway({ keyId: 1, secretKey: hx(V.skR), randomBytes: rb });
    const rfc = decodeKeyConfig(hx(V.config));
    expect(H(decodeKeyConfig(gw.config).publicKey)).toBe(H(rfc.publicKey));
    expect(rfc.suites).toEqual([{ kdfId: 1, aeadId: 1 }, { kdfId: 1, aeadId: 3 }]);
    const { encRequest, openResponse } = await encapsulateRequest(rfc, hx(V.request), { skE: hx(V.skE), pkE: hx(V.pkE) });
    expect(H(encRequest)).toBe(V.encRequest);
    const d = await gw.decapsulate(hx(V.encRequest));
    expect(H(d.request)).toBe(V.request);
    const q = decodeRequest(d.request);
    expect([q.method, q.scheme, q.authority, q.path]).toEqual(['GET', 'https', 'example.com', '/']);
    const res = await d.respond(hx(V.response), hx(V.nonce));
    expect(H(res)).toBe(V.encResponse);
    expect(H(await openResponse(hx(V.encResponse)))).toBe(V.response);
    expect(decodeResponse(hx(V.response)).status).toBe(200);
  });

  it('a tampered request or response is refused; another key id is refused', async () => {
    const gw = await createGateway({ keyId: 1, secretKey: hx(V.skR), randomBytes: rb });
    const bad = hx(V.encRequest); bad[bad.length - 1] ^= 1;
    await expect(gw.decapsulate(bad)).rejects.toThrow();
    const other = hx(V.encRequest); other[0] = 2;
    await expect(gw.decapsulate(other)).rejects.toThrow(/unknown key/);
    const { openResponse } = await encapsulateRequest(decodeKeyConfig(hx(V.config)), hx(V.request), { skE: hx(V.skE), pkE: hx(V.pkE) });
    const r = hx(V.encResponse); r[20] ^= 1;
    await expect(openResponse(r)).rejects.toThrow();
  });
});

describe('route configuration', () => {
  it('the key config is pinned: a different gateway key refuses the route', async () => {
    const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const other = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const fetchFn: FetchLike = async () => { throw new Error('no network in this test'); };
    expect(() => ohttpRelayer({ relayUrl: 'https://relay.example/p', keyConfig: other.config, pin: keyConfigPin(gw.config), authority: 'styx.cash' }, fetchFn)).toThrow(/pinned/);
    expect(() => ohttpRelayer({ relayUrl: 'https://relay.example/p', keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.cash' }, fetchFn)).not.toThrow();
  });

  it('the endpoint list accepts a v3 .onion relayer; plain http only for .onion and this machine', () => {
    const onion = `http://${'a'.repeat(52)}2345.onion`;
    expect(relayerEndpointOk(onion)).toBe(true);
    expect(parseRelayerEndpoints(`https://styx.cash, ${onion}/`)).toEqual(['https://styx.cash', onion]);
    expect(relayerEndpointOk('http://short.onion')).toBe(false);
    expect(relayerEndpointOk('http://styx.cash')).toBe(false);
    expect(relayerEndpointOk('https://u:p@styx.cash')).toBe(false);
    expect(() => parseRelayerEndpoints('https://styx.cash,ftp://x')).toThrow(/refused/);
  });

  it('no OHTTP relay configured: the route says plainly that the relayer sees the IP', () => {
    const r = relayerRoute({ endpoints: ['https://styx.cash'], ohttp: null }, async () => { throw new Error('x'); });
    expect(r.route.oblivious).toBe(false);
    expect(r.route.notice).toBe(ROUTE_NOTICE_PLAIN);
    expect(r.route.notice).toMatch(/sees your IP address/);
  });
});

/* ---------------- end to end over sockets ---------------- */

const POOL = new Uint8Array(32).fill(7);
function makeSub(): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32), a: 0n, vOut: 0n, fee: F, cNote: 10_000_000_000n, bDep: 10n, bExit: 10n,
    tLo: 1_000n, tHi: 3_000n, pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: 2_250_000n, g: 0n, era: 0n,
  };
  st.ext = computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode: 'immediate', kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
}
const view = (): RelayerPoolView => ({
  era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 1_000_000_000n }, inFlight: [], queueFree: 1 << 20,
  currentTreeRoom: 1 << 20, nextTreeOpen: false, canOpenNextTree: true, slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL,
});

function listen(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
  return new Promise((ok) => {
    const server = http.createServer(handler).listen(0, '127.0.0.1', () => ok({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}
const readBody = (q: http.IncomingMessage) => new Promise<Uint8Array>((ok) => { const c: Buffer[] = []; q.on('data', (d) => c.push(d)); q.on('end', () => ok(new Uint8Array(Buffer.concat(c)))); });

/** FetchLike over node:http from a chosen source address (the "client IP"). */
function fetchFrom(localAddress: string): FetchLike {
  return (url, init) => new Promise((ok, fail) => {
    const u = new URL(url);
    const q = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: init?.method ?? 'GET', localAddress, headers: init?.headers, agent: false }, async (r) => {
      const b = await readBody(r);
      ok({ ok: (r.statusCode ?? 0) >= 200 && (r.statusCode ?? 0) < 300, status: r.statusCode ?? 0, arrayBuffer: async () => b.slice().buffer, json: async () => JSON.parse(Buffer.from(b).toString()) });
    });
    q.on('error', fail);
    if (init?.body) q.write(init.body);
    q.end();
  });
}

describe('end to end: client -> OHTTP relay -> gateway -> relayer', () => {
  it('submissions land; the client address never reaches the relayer handler, store or logs; the plain route is the control; latency measured', async () => {
    const CLIENT = '127.0.0.5';
    const RELAY_OUT = '127.0.0.7';
    const flows: Submission[] = [];
    const logs: string[] = [];
    const store = new MemoryStore();
    const keysSeen: string[] = [];
    const relayer = createRelayer({
      endpoints: ['https://a.example'], transport: { runFlow: async (s) => { flows.push(s); return 'sig'; } },
      view: async () => view(), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store, sleep: async () => {}, log: (l) => logs.push(l),
    });
    const spy = { ...relayer, submit: (ip: string, body: Uint8Array) => { keysSeen.push(ip); return relayer.submit(ip, body); } };
    const submitter = rb(32);
    const gw = await createGateway({ keyId: 7, secretKey: rb(32), randomBytes: rb });
    const gatewaySeen: { remote: string; headers: string }[] = [];
    const gateway = await listen(async (q, r) => {
      gatewaySeen.push({ remote: q.socket.remoteAddress ?? '', headers: JSON.stringify(q.headers) });
      const out = q.url === '/api/v2/ohttp-keys' ? handleOhttpKeys(gw) : await handleOhttp(gw, spy, submitter, await readBody(q));
      r.writeHead(out.status, { 'content-type': out.contentType }); r.end(out.body);
    });
    // the third-party relay: it sees the client and forwards only the body, from its own address
    const relaySeen: string[] = [];
    const relay = await listen(async (q, r) => {
      relaySeen.push(q.socket.remoteAddress ?? '');
      const fwd = await fetchFrom(RELAY_OUT)(`${gateway.url}/api/v2/ohttp`, { method: 'POST', body: await readBody(q), headers: { 'content-type': MEDIA_REQ } });
      r.writeHead(fwd.status, { 'content-type': 'message/ohttp-res' }); r.end(new Uint8Array(await fwd.arrayBuffer()));
    });
    // the plain route (control): the relayer's own HTTP endpoint
    const plain = await listen(async (q, r) => {
      const out = await handleRelay(spy, submitter, { method: q.method ?? 'GET', ip: q.socket.remoteAddress ?? '', body: q.method === 'POST' ? await readBody(q) : undefined });
      r.writeHead(out.status, { 'content-type': out.contentType }); r.end(out.body);
    });
    try {
      const client = fetchFrom(CLIENT);
      // the key config is published by the relayer and pinned in the client build (read here from a build machine, not the client)
      const keys = await fetchFrom('127.0.0.9')(`${gateway.url}/api/v2/ohttp-keys`);
      const keyConfig = new Uint8Array(await keys.arrayBuffer()).slice(2);
      const o = ohttpRelayer({ relayUrl: `${relay.url}/relay`, keyConfig, pin: keyConfigPin(gw.config), authority: 'styx.test' }, client);
      const p = httpRelayer(plain.url, client);
      expect(Buffer.from(await o.submitter()).equals(Buffer.from(submitter))).toBe(true);
      await p.submitter();
      keysSeen.length = 0;
      const tO: number[] = []; const tP: number[] = [];
      const N = 12;
      for (let i = 0; i < N; i++) {
        const b1 = encodeSubmission(makeSub()); const b2 = encodeSubmission(makeSub());
        let t = performance.now(); await o.submit(b1); tO.push(performance.now() - t);
        t = performance.now(); await p.submit(b2); tP.push(performance.now() - t);
      }
      for (let i = 0; i < 50 && flows.length < 2 * N; i++) await new Promise((r) => setTimeout(r, 10));
      expect(flows.length).toBe(2 * N);
      // the client address reached the relay only; over OHTTP the relayer saw the global bucket key
      expect(new Set(relaySeen)).toEqual(new Set([CLIENT]));
      expect(gatewaySeen.every((g) => !g.remote.includes(CLIENT) && !g.headers.includes(CLIENT))).toBe(true);
      expect(keysSeen.filter((k) => k === OHTTP_LIMIT_KEY).length).toBe(N);
      expect(keysSeen.filter((k) => k.includes(CLIENT)).length).toBe(N); // the control: the plain route hands the IP to the limiter
      const stored = (await Promise.all((await store.keys()).map(async (k) => k + H((await store.get(k)) ?? new Uint8Array())))).join('|');
      expect(stored.includes(CLIENT) || logs.join('\n').includes(CLIENT)).toBe(false);
      const med = (x: number[]) => [...x].sort((a, b) => a - b)[Math.floor(x.length / 2)];
      const added = tO.map((x, i) => x - tP[i]);
      console.log(`OHTTP latency over ${N} runs (local relay + gateway, ${new Date().toISOString()}): ohttp median ${med(tO).toFixed(1)} ms worst ${Math.max(...tO).toFixed(1)} ms; plain median ${med(tP).toFixed(1)} ms worst ${Math.max(...tP).toFixed(1)} ms; added median ${med(added).toFixed(1)} ms worst ${Math.max(...added).toFixed(1)} ms`);
      // the D-V19 payment budget is 5 s median; the OHTTP hop must stay a small part of it
      expect(med(added)).toBeLessThan(250);
    } finally {
      for (const s of [gateway, relay, plain]) s.server.close();
    }
  }, 120_000);
});
