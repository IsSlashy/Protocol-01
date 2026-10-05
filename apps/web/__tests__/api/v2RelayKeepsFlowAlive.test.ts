/**
 * The v2 relay, migrate and sweep routes answer with a fixed ack after 250 ms while the flow runs detached. On a
 * serverless host the instance may be frozen once the answer is sent, cutting the flow mid-way with its buffer open
 * (founder 2026-10-05 ~21:30: no abuse and no stranded budget, "meme si la personne ferme son navigateur"). Each route
 * hands the host relayer.idle() through next/server after(), so the instance lives until the flow has ended.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ afterTasks: [] as unknown[], idle: vi.fn(async () => {}) }));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return { ...actual, after: (task: unknown) => { h.afterTasks.push(task); } };
});
vi.mock('@/lib/v2/service', () => ({
  v2Service: () => ({ relayer: { idle: h.idle }, submitter: new Uint8Array(32) }),
  clientIp: () => 'x',
}));
vi.mock('@protocol-01/pool-core/server', () => {
  const ok = async () => ({ status: 200, body: new Uint8Array(32), contentType: 'application/octet-stream' });
  return { handleRelay: ok, handleMigrate: ok, handleSweep: ok };
});

const post = (url: string) => new Request(url, { method: 'POST', body: new Uint8Array(64) });

describe('v2 routes keep the detached flow alive after the ack', () => {
  beforeEach(() => { h.afterTasks.length = 0; h.idle.mockClear(); });

  it.each([
    ['relay', () => import('@/app/api/v2/relay/route')],
    ['migrate', () => import('@/app/api/v2/migrate/route')],
    ['sweep', () => import('@/app/api/v2/sweep/route')],
  ])('%s: POST schedules relayer.idle() with after(), and the route allows the time a flow needs', async (_n, load) => {
    const m = (await load()) as { POST: (r: never) => Promise<Response>; maxDuration?: number };
    const res = await m.POST(post('https://x.example/api/v2/' + _n) as never);
    expect(res.status).toBe(200);
    expect(h.afterTasks.length).toBe(1);
    const task = h.afterTasks[0] as () => Promise<void>;
    await task();
    expect(h.idle).toHaveBeenCalledTimes(1);
    expect(m.maxDuration).toBeGreaterThanOrEqual(300);
  });
});
