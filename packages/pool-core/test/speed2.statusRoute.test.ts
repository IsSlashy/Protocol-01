/**
 * speed2-2026-10-15 item 4 (founder pick): the OHTTP route gets the job status the plain route has, as one more sealed
 * read: no proof of work, the size of any read, the same size for every outcome, answered by the gateway, never the RPC.
 */
import { describe, expect, it } from 'vitest';
import { createGateway, keyConfigPin } from '../src/ohttp/index.js';
import { handleOhttpRead } from '../src/server/handlers.js';
import { createReadGuard } from '../src/server/read.js';
import { JOB_STATUS_METHOD, ohttpReader, sealedJobStatus } from '../src/transport/ohttpRead.js';
import type { FetchLike } from '../src/transport/http.js';
import type { JobStatus } from '../src/relayer/index.js';
import { platformCsprng, randomBytes } from '../src/rng.js';

const rb = (n: number) => randomBytes(platformCsprng, n);
const SIG = '5'.repeat(88);

async function sealedRoute(status?: (id: string) => JobStatus) {
  const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
  const route = { relayUrl: 'https://styx.example/api/v2/ohttp-read', keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.example' };
  const seen = { upstream: 0, requests: [] as number[], responses: [] as number[] };
  const fetchFn: FetchLike = async (_url, init) => {
    seen.requests.push(init!.body!.length);
    const r = await handleOhttpRead(gw, {
      guard: createReadGuard(),
      upstream: async () => { seen.upstream++; return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: 7 }) }; },
      ...(status ? { status } : {}),
    }, init!.body!);
    const b = r.body as Uint8Array;
    seen.responses.push(b.length);
    return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) };
  };
  return { reader: ohttpReader(route, fetchFn), seen };
}

describe('the job status on the OHTTP route (item 4)', () => {
  it('the read gateway answers it itself (never upstream), and every outcome leaves and comes back at one sealed size, that of a small read', async () => {
    const jobs = new Map<string, JobStatus>([
      ['a'.repeat(32), { state: 'queued', position: 3 }],
      ['b'.repeat(32), { state: 'running', position: 0 }],
      ['c'.repeat(32), { state: 'landed', signature: SIG }],
      ['d'.repeat(32), { state: 'refused', reason: `${'headroom,root,bound,'.repeat(20)}\u0000x` }],
      ['e'.repeat(32), { state: 'failed', reason: 'chain' }],
      ['f'.repeat(32), { state: 'discreet' }],
    ]);
    const { reader, seen } = await sealedRoute((id) => jobs.get(id) ?? { state: 'unknown' });
    expect(await sealedJobStatus(reader, 'a'.repeat(32))).toEqual({ state: 'queued', position: 3 });
    expect(await sealedJobStatus(reader, 'c'.repeat(32))).toEqual({ state: 'landed', signature: SIG });
    const refused = await sealedJobStatus(reader, 'd'.repeat(32));
    expect(refused?.state).toBe('refused');
    expect(refused?.reason?.length).toBeLessThanOrEqual(64);
    for (const id of ['b', 'e', 'f'].map((c) => c.repeat(32))) expect((await sealedJobStatus(reader, id))?.state).toBe(jobs.get(id)!.state);
    expect(await sealedJobStatus(reader, '0'.repeat(32))).toEqual({ state: 'unknown' });
    // a call that names no valid job: refused with the same size
    expect((await reader(JSON.stringify({ jsonrpc: '2.0', id: 1, method: JOB_STATUS_METHOD, params: ['nope'] }))).body).toMatch(/error/);
    // a small chain read on the same route, for the sizes
    await reader(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }));
    expect(seen.upstream).toBe(1);
    expect(new Set(seen.requests).size).toBe(1);
    expect(new Set(seen.responses).size).toBe(1);
  });

  it('a gateway without a status (an older worker, a preview) answers none, at the same size; a malformed id never leaves the device', async () => {
    const { reader, seen } = await sealedRoute();
    expect(await sealedJobStatus(reader, 'a'.repeat(32))).toBeNull();
    await reader(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSlot' }));
    expect(new Set(seen.responses).size).toBe(1);
    const n = seen.requests.length;
    await expect(sealedJobStatus(reader, 'A'.repeat(32))).rejects.toThrow(/job id/);
    expect(seen.requests.length).toBe(n);
  });
});
