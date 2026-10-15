/**
 * keepalive-2026-10-15 (founder go; speedstudy-after 6b): the worker closed idle keep-alive connections after 2 s while
 * its host's edge pools them for up to 60 s; a request the edge wrote onto a connection the worker was closing came back
 * 502. The worker now keeps an idle connection 65 s, above the edge's 60 s, and every request bound stays as it was:
 * headers in 5 s, the whole request in 10 s (server/main.ts), at most 1,024 connections.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Agent, request, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { createRelayerHttpServer, KEEP_ALIVE_MS } from '../src/server/node.js';
import type { Mirror } from '../src/mirror/index.js';
import type { Relayer } from '../src/relayer/index.js';

const mirror = { lastCompletedEpoch: async () => 7n, window: async () => new Uint8Array(0) } as unknown as Mirror;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let server: Server | null = null;
let agent: Agent | null = null;
afterEach(async () => {
  agent?.destroy();
  server?.closeAllConnections();
  await new Promise((r) => server ? server.close(() => r(null)) : r(null));
  server = null; agent = null;
});

/** the worker's server as main.ts builds it (its timeouts and connection bound), listening on a free port */
async function worker(o: { headersTimeoutMs?: number; requestTimeoutMs?: number } = {}): Promise<number> {
  server = createRelayerHttpServer({
    relayer: {} as unknown as Relayer, submitterKey: new Uint8Array(32), mirror, ipMode: 'none', maxBodyBytes: 200_000,
    requestTimeoutMs: o.requestTimeoutMs ?? 10_000, headersTimeoutMs: o.headersTimeoutMs ?? 5_000, maxConnections: 1_024,
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  return (server.address() as AddressInfo).port;
}

/** an edge-like pool: keep-alive connections kept 60 s idle whatever the server's Keep-Alive hint says */
function edgePool(): Agent {
  const a = new Agent({ keepAlive: true, maxSockets: 1 });
  (a as unknown as { keepSocketAlive(s: Socket): boolean }).keepSocketAlive = (s: Socket) => { s.setKeepAlive(true); s.setTimeout(60_000); s.unref(); return true; };
  return a;
}

const get = (port: number, a: Agent) => new Promise<{ status: number; reused: boolean }>((ok, fail) => {
  const r = request({ host: '127.0.0.1', port, path: '/api/v2/mirror?last=1', agent: a }, (res) => {
    res.resume();
    res.on('end', () => ok({ status: res.statusCode ?? 0, reused: r.reusedSocket }));
  });
  r.on('error', fail);
  r.end();
});

describe('the worker keeps idle connections past its edge\'s 60 s (keepalive-2026-10-15)', () => {
  it('keep-alive 65 s, above 60 s; headers 5 s, request 10 s and 1,024 connections as before', async () => {
    await worker();
    expect(KEEP_ALIVE_MS).toBe(65_000);
    expect(server!.keepAliveTimeout).toBeGreaterThan(60_000);
    expect(server!.headersTimeout).toBe(5_000);
    expect(server!.requestTimeout).toBe(10_000);
    expect(server!.maxConnections).toBe(1_024);
  });

  // 4.5 s: above the old 2 s and the 1 s grace newer Node versions add before closing an idle connection
  it('a pooled connection idle longer than the old 2 s serves the next request (it was closed then)', async () => {
    const port = await worker();
    agent = edgePool();
    expect(await get(port, agent)).toEqual({ status: 200, reused: false });
    await sleep(4_500);
    expect(await get(port, agent)).toEqual({ status: 200, reused: true });
  });

  it('a slow client is still cut at the headers bound, whatever the keep-alive', async () => {
    const port = await worker({ headersTimeoutMs: 1_000, requestTimeoutMs: 2_000 });
    const t0 = Date.now();
    const seen = await new Promise<{ answer: string; at: number }>((ok) => {
      const s = connect(port, '127.0.0.1', () => s.write('GET /api/v2/mirror?last=1 HTTP/1.1\r\nHost: x\r\n'));
      s.on('data', (d) => { ok({ answer: String(d).split('\r\n')[0], at: Date.now() - t0 }); s.destroy(); });
      s.on('error', () => {});
      setTimeout(() => { ok({ answer: 'none', at: Date.now() - t0 }); s.destroy(); }, 4_000);
    });
    expect(seen.answer).toBe('HTTP/1.1 408 Request Timeout');
    expect(seen.at).toBeLessThan(3_000);
  });
});
