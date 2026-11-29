/**
 * Founder decision 2026-10-04 point 10 (f): the load test of the relayer, over
 * its own Node HTTP service with ipMode 'none' (no client address read, as
 * behind Tor or OHTTP). A flood of garbage, a flood of valid-looking replays and
 * slow-loris partial requests, with honest submissions in the middle. Measured:
 * honest success rate and latency (POST to flow start), queue and memory bounds,
 * and the fee committed (none for garbage or replays). The proof check is a stub
 * here: garbage never reaches it (abuse.test.ts measures that), and the flow is a
 * fake transport of fixed duration; the chain path is not under test.
 */
import { describe, expect, it } from 'vitest';
import { connect, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { createRelayer, encodeSubmission, SUBMISSION_BYTES, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { DEFAULT_ABUSE } from '../src/relayer/guards.js';
import { createRelayerHttpServer } from '../src/server/node.js';
import { computeExt, decodeStatement, encodeStatement, type Statement } from '../src/vjs.js';
import { F, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';
import { toHex } from '../src/felt.js';

const POOL = new Uint8Array(32).fill(7);
const rb = (n: number) => randomBytes(platformCsprng, n);
const BOUNDS = { cNote: 10_000_000_000n, vMin: 2_250_000n, vExit: 1_600_000n, windowSlots: 1_500n };

function makeSub(over: Partial<Statement> = {}): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32),
    a: 0n, vOut: 0n, fee: F, cNote: BOUNDS.cNote, bDep: 10n, bExit: 10n, tLo: 1_000n, tHi: 2_500n,
    pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: BOUNDS.vMin, g: 0n, era: 0n, ...over,
  };
  st.ext = computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode: 'immediate', kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
}

const view = (): RelayerPoolView => ({
  era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 10n ** 15n, L_fee: 10n ** 12n },
  inFlight: [], queueFree: 4_096, currentTreeRoom: 100_000, nextTreeOpen: false, canOpenNextTree: true,
  slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL,
});

const pct = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };

describe('point 10 (f): load test over the relayer HTTP service', () => {
  it('garbage, replay and slow-loris floods: honest submissions land, queue and memory stay bounded, no fee on garbage', async () => {
    const flowStart = new Map<string, number>();
    let flows = 0;
    const abuse = { ...DEFAULT_ABUSE, maxRunning: 4, maxQueued: 32 };
    const relayer = createRelayer({
      endpoints: ['https://a.example'],
      transport: { runFlow: async (s) => { flows++; flowStart.set(toHex(decodeStatement(s.statement).nf1), performance.now()); await new Promise((r) => setTimeout(r, 20)); return 'sig' + flows; } },
      view: async () => view(), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(),
      ratePerWindow: 1_000_000, ohttpPerWindow: 1_000_000, bounds: BOUNDS, abuse,
    });
    const server = createRelayerHttpServer({
      relayer, submitterKey: new Uint8Array(32), ipMode: 'none', maxBodyBytes: SUBMISSION_BYTES,
      requestTimeoutMs: 2_000, headersTimeoutMs: 1_500, maxConnections: 512,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    const url = `http://127.0.0.1:${port}/api/v2/relay`;
    const post = (b: Uint8Array) => fetch(url, { method: 'POST', body: Buffer.from(b) }).then(async (r) => ({ status: r.status, n: (await r.arrayBuffer()).byteLength })).catch(() => ({ status: 0, n: 0 }));

    // inputs, built before the clock starts
    const HONEST = 20;
    const honest = Array.from({ length: HONEST }, () => makeSub());
    const replay = encodeSubmission(makeSub());
    const garbage: Uint8Array[] = [];
    for (let i = 0; i < 1_000; i++) {
      const k = i % 4;
      garbage.push(k === 0 ? rb(1 + ((i * 37) % 5_000)) : k === 1 ? rb(SUBMISSION_BYTES) : k === 2 ? encodeSubmission(makeSub({ fee: 1n })) : encodeSubmission(makeSub({ era: 9n })));
    }
    const replays = Array.from({ length: 300 }, () => replay);

    (globalThis as { gc?: () => void }).gc?.();
    const heap0 = process.memoryUsage().heapUsed;

    // slow-loris: 60 sockets that send partial headers, then one byte every 300 ms
    const loris: { s: Socket; closedAt: number | null; t0: number }[] = [];
    for (let i = 0; i < 60; i++) {
      const s = connect(port, '127.0.0.1');
      const e = { s, closedAt: null as number | null, t0: performance.now() };
      s.on('close', () => { e.closedAt = performance.now(); });
      s.on('error', () => {});
      s.write(`POST /api/v2/relay HTTP/1.1\r\nHost: x\r\nContent-Length: ${SUBMISSION_BYTES}\r\n`);
      const iv = setInterval(() => { if (e.closedAt === null) s.write('X'); else clearInterval(iv); }, 300);
      s.on('close', () => clearInterval(iv));
      loris.push(e);
    }

    // the flood, 64 at a time, with the honest submissions spread through it
    const queue: { body: Uint8Array; honest?: number }[] = [];
    const all = [...garbage, ...replays];
    const step = Math.floor(all.length / HONEST);
    for (let i = 0; i < all.length; i++) {
      if (i % step === 0 && i / step < HONEST) queue.push({ body: encodeSubmission(honest[i / step]), honest: i / step });
      queue.push({ body: all[i] });
    }
    const sentAt = new Map<number, number>();
    const statuses: number[] = [];
    let qi = 0;
    let maxQueued = 0;
    const worker = async () => {
      while (qi < queue.length) {
        const j = queue[qi++];
        if (j.honest !== undefined) sentAt.set(j.honest, performance.now());
        const r = await post(j.body);
        statuses.push(r.status);
        maxQueued = Math.max(maxQueued, relayer.counters().queued);
      }
    };
    const t0 = performance.now();
    await Promise.all(Array.from({ length: 64 }, worker));
    const floodMs = performance.now() - t0;
    await new Promise((r) => setTimeout(r, 2_500)); // flows finish, slow-loris sockets get cut
    (globalThis as { gc?: () => void }).gc?.();
    const heap1 = process.memoryUsage().heapUsed;

    // honest outcomes
    const lat: number[] = [];
    let landed = 0;
    for (let k = 0; k < HONEST; k++) {
      const st = flowStart.get(toHex(decodeStatement(honest[k].statement).nf1));
      if (st !== undefined) { landed++; lat.push(st - sentAt.get(k)!); }
    }
    const c = relayer.counters();
    const lorisCut = loris.filter((e) => e.closedAt !== null);
    const lorisLife = lorisCut.map((e) => e.closedAt! - e.t0);
    for (const e of loris) e.s.destroy();
    await new Promise<void>((r) => server.close(() => r()));

    console.log(
      `point 10 (f) load: ${queue.length} requests (${garbage.length} garbage, ${replays.length} replays, ${HONEST} honest) in ${floodMs.toFixed(0)} ms at 64 concurrent; ` +
      `honest landed ${landed}/${HONEST}, POST-to-flow-start median ${pct(lat, 0.5).toFixed(0)} ms, max ${Math.max(...lat).toFixed(0)} ms; ` +
      `queue max ${c.maxQueuedSeen} (cap ${abuse.maxQueued}); heap delta ${((heap1 - heap0) / 1e6).toFixed(1)} MB; ` +
      `slow-loris cut ${lorisCut.length}/${loris.length}, after median ${pct(lorisLife, 0.5).toFixed(0)} ms, max ${Math.max(...lorisLife).toFixed(0)} ms; ` +
      `flows ${flows}, float committed ${c.floatCommitted} lamports; rejected ${JSON.stringify(c.rejected)}`,
    );
    expect(landed).toBe(HONEST);
    expect(c.maxQueuedSeen).toBeLessThanOrEqual(abuse.maxQueued);
    expect(maxQueued).toBeLessThanOrEqual(abuse.maxQueued);
    expect(flows).toBe(HONEST + 1); // the honest ones and the first copy of the replay; nothing for garbage
    expect(c.floatCommitted).toBe(BigInt(HONEST + 1) * abuse.flowCostLamports);
    expect(c.rejected.nullifier).toBe(replays.length - 1);
    expect(lorisCut.length).toBe(loris.length);
    expect(Math.max(...lorisLife)).toBeLessThan(5_000);
    expect(heap1 - heap0).toBeLessThan(64e6);
    expect(statuses.every((s) => s === 200 || s === 413)).toBe(true);
  }, 120_000);
});
