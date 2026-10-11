/**
 * fix-2026-10-11 D1: a payment that lands was reported "unavailable" (503) and the client sent it again (2026-10-10
 * 18:05Z: the site's forward to the worker gave up after 15 s; the worker had taken the job and it landed). The wallet
 * never takes a timeout or a 5xx of its hand-over for "not sent": it says it is still processing, follows the job,
 * sends the same bytes again only while the worker does not know it, and a refusal (4xx) still stops it at once.
 */
import { describe, expect, it } from 'vitest';
import { httpError } from '../src/transport/http.js';
import { HANDOVER_RESENDS, refusalStatus } from '../src/wallet/core.js';
import { crowd, fresh, world } from './world.js';
import type { RelayerClient } from '../src/wallet/types.js';

type Relayer = RelayerClient;

async function ready(wrap: (r: Relayer) => Relayer) {
  const W = world();
  const A = W.mk({ wrapRelayer: wrap }); const B = W.mk();
  await A.wal.create(); await B.wal.create();
  const oneTime = fresh();
  await A.wal.deposit(1_000_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
  W.sim.endEpoch();
  crowd(W.sim);
  W.sim.endEpoch(); W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync(); await B.wal.sync();
  const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
  const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n });
  expect(plan.guard.verdict).toBe('send');
  const pp = await A.wal.prepare(plan);
  return { W, A, pp };
}

const kinds = (A: { events: { kind: string }[] }) => A.events.map((e) => e.kind);

describe('the hand-over to the relayer (fix-2026-10-11 D1)', () => {
  it('refusalStatus: a 4xx refuses; no status, 408, 425, 429 and 5xx say nothing of the submission', () => {
    expect(refusalStatus(httpError('relayer ack', 413))).toBe(413);
    expect(refusalStatus(httpError('relayer ack', 428))).toBe(428);
    for (const s of [408, 425, 429, 500, 502, 503, 504]) expect(refusalStatus(httpError('relayer ack', s))).toBeNull();
    expect(refusalStatus(new TypeError('fetch failed'))).toBeNull();
    expect(refusalStatus(null)).toBeNull();
  });

  it('the site times out (503) after the worker took the job: still processing, no second send, it lands', async () => {
    const bodies: Uint8Array[] = [];
    const { W, A, pp } = await ready((r) => ({ ...r, submit: async (b) => { bodies.push(b); await r.submit(b); if (bodies.length === 1) throw httpError('relayer ack', 503); return new Uint8Array(64); } }));
    const res = await A.wal.send(pp, { waitLandingMs: 30_000, resendMs: 10, statusPollMs: 20 });
    expect(res.attempts).toBe(1);
    expect(bodies.length).toBe(1); // the worker knows the job (its status): nothing is sent again
    expect(W.sim.landed.length).toBe(1);
    const k = kinds(A);
    expect(k).toContain('stillProcessing');
    expect(k.indexOf('stillProcessing')).toBeLessThan(k.indexOf('confirmed'));
    expect(k).not.toContain('failed');
  });

  it('the worker still holds the job (running, not landed yet) when the wallet asks: nothing is sent again', async () => {
    const bodies: Uint8Array[] = [];
    const { W, A, pp } = await ready((r) => ({
      ...r,
      status: async (id) => { const s = await r.status!(id); return s.state === 'landed' ? { state: 'running', position: 0 } : s; },
      submit: async (b) => { bodies.push(b); await r.submit(b); if (bodies.length === 1) throw httpError('relayer ack', 503); return new Uint8Array(64); },
    }));
    const res = await A.wal.send(pp, { waitLandingMs: 30_000, resendMs: 10, statusPollMs: 20 });
    expect(res.attempts).toBe(1);
    expect(bodies.length).toBe(1);
    expect(W.sim.landed.length).toBe(1);
  });

  it('the worker never got it (a 503 before it): the same bytes go again once the worker does not know the job', async () => {
    const bodies: Uint8Array[] = [];
    const { W, A, pp } = await ready((r) => ({ ...r, submit: async (b) => { bodies.push(b); if (bodies.length === 1) throw httpError('relayer ack', 503); return r.submit(b); } }));
    const res = await A.wal.send(pp, { waitLandingMs: 30_000, resendMs: 10, statusPollMs: 20 });
    expect(res.attempts).toBe(1);
    expect(bodies.length).toBe(2);
    expect(Buffer.from(bodies[1]).equals(Buffer.from(bodies[0]))).toBe(true); // the same job, never a new proof
    expect(W.sim.landed.length).toBe(1);
  });

  it('without a status (the OHTTP route): a dropped answer is sent again as the same bytes, and one flow lands', async () => {
    const bodies: Uint8Array[] = [];
    const { W, A, pp } = await ready((r) => {
      const { status: _none, ...noStatus } = r;
      void _none;
      return { ...noStatus, submit: async (b) => { bodies.push(b); await r.submit(b); if (bodies.length === 1) throw new TypeError('fetch failed'); return new Uint8Array(64); } } as Relayer;
    });
    const res = await A.wal.send(pp, { waitLandingMs: 30_000, resendMs: 10 });
    expect(res.attempts).toBe(1);
    expect(bodies.length).toBe(2);
    expect(Buffer.from(bodies[1]).equals(Buffer.from(bodies[0]))).toBe(true);
    expect(W.sim.landed.length).toBe(1);
    expect(kinds(A)).toContain('stillProcessing');
  });

  it('a refusal (4xx) still stops the send at once: no wait, nothing sent again', async () => {
    const bodies: Uint8Array[] = [];
    let at = 0;
    const { A, pp } = await ready((r) => ({ ...r, submit: async (b) => { bodies.push(b); at = Date.now(); throw httpError('relayer ack', 413); } }));
    await expect(A.wal.send(pp, { waitLandingMs: 30_000, resendMs: 10 })).rejects.toThrow(/HTTP 413/);
    expect(Date.now() - at).toBeLessThan(5_000); // from the refusal, not the landing wait (30 s)
    expect(bodies.length).toBe(1);
    expect(kinds(A)).not.toContain('stillProcessing');
  });

  it('never acknowledged and nothing landed in the landing wait: the relayer failure is thrown, with no new proof', async () => {
    const bodies: Uint8Array[] = [];
    const { W, A, pp } = await ready((r) => ({ ...r, submit: async (b) => { bodies.push(b); throw httpError('relayer ack', 503); } }));
    await expect(A.wal.send(pp, { waitLandingMs: 300, resendMs: 10, statusPollMs: 20 })).rejects.toThrow(/HTTP 503/);
    expect(bodies.length).toBe(1 + HANDOVER_RESENDS);
    expect(W.sim.landed.length).toBe(0);
    expect(kinds(A).filter((x) => x === 'proofStarted').length).toBe(1);
    expect(kinds(A)).not.toContain('failed');
  });
});
