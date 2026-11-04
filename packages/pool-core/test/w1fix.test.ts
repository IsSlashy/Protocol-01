/**
 * w1fix-2026-10-17 (finding W1, xlock lane): a worker on a fresh volume acknowledged submissions and ran none of them
 * until its replica had pulled every window from epoch 0, with no log line, a job status of "unknown", and mirror reads
 * with no timeout. Here: (1) every mirror read is cut at a timeout, tried again with a growing wait, one log line per
 * failure; (2) the catch-up runs out of any request and logs its progress; (3) while it is behind, the relayer answers
 * "not ready" (same size as an ack, sealed or plain) and keeps nothing; the wallet says so and sends the same bytes again.
 */
import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { createService } from '../src/relayer/service.js';
import { createHash } from 'node:crypto';
import { getBase58Decoder } from '@solana/kit';
import { connectionMirrorRpc, rawRpcOf, recordsFromChunks } from '../src/mirror/rpcSource.js';
import { VERIFIER_V2 } from '../src/chain/ix.js';
import { createMirror, encodeWindow, type EpochSource, type WindowStore } from '../src/mirror/index.js';
import { createCatchUp } from '../src/relayer/catchUp.js';
import { PoolReplica } from '../src/sync.js';
import { ACK_BYTES, createRelayer, encodeSubmission, isNotReadyBody, jobIdOf, NOT_READY_BODY, NotReadyError, coverSubmission, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { handleMirror, handleOhttp, handleOhttpRead, handleRelay, handleStatus } from '../src/server/handlers.js';
import { createLinkStore } from '../src/server/links.js';
import { createGateway, keyConfigPin } from '../src/ohttp/index.js';
import { catchingUpError, httpError, httpRelayer, isCatchingUp, type FetchLike } from '../src/transport/http.js';
import { ohttpRelayer } from '../src/transport/ohttp.js';
import { createReadGuard } from '../src/server/read.js';
import { computeExt, encodeStatement, type Statement } from '../src/vjs.js';
import { CHUNK_BYTES, CHUNKS, F, LAST_CHUNK_BYTES, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';
import { CATCH_UP_STOP_SLOTS, refusalStatus } from '../src/wallet/core.js';
import { LINK_PATH } from '../src/shortLink.js';
import { JOB_STATUS_METHOD, READ_PATH } from '../src/transport/ohttpRead.js';
import { decodeResponse, encodeRequest } from '../src/ohttp/bhttp.js';
import { encapsulateRequest, decodeKeyConfig } from '../src/ohttp/index.js';
import { padInner } from '../src/transport/ohttp.js';
import { crowd, fresh, world } from './world.js';
import type { PoolChain } from '../src/wallet/types.js';
import { h } from './fixture.js';

const rb = (n: number) => randomBytes(platformCsprng, n);
const POOL = new Uint8Array(32).fill(7);
const BOUNDS = { cNote: 10_000_000_000n, vMin: 2_250_000n, vExit: 1_600_000n, windowSlots: 1_500n };

function makeSub(): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32), a: 0n, vOut: 0n, fee: F, cNote: BOUNDS.cNote, bDep: 10n, bExit: 10n,
    tLo: 1_000n, tHi: 2_500n, pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: BOUNDS.vMin, g: 0n, era: 0n,
  };
  st.ext = computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode: 'immediate', kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
}
const view = (): RelayerPoolView => ({
  era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 10n ** 15n, L_fee: 10n ** 12n },
  inFlight: [], queueFree: 4_096, currentTreeRoom: 100_000, nextTreeOpen: false, canOpenNextTree: true,
  slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL,
});
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

/** a relayer whose readiness the test sets; the flows it runs and the delays it waits are recorded */
function gated(ready: { now: boolean }) {
  const ran: string[] = [];
  const waits: number[] = [];
  const store = new MemoryStore();
  const logs: string[] = [];
  const relayer = createRelayer({
    endpoints: ['https://a.example'], transport: { runFlow: async (s) => { ran.push(jobIdOf(s.statement)); return 'sig'; } },
    view: async () => view(), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store, bounds: BOUNDS,
    // a still clock: the fixed delay is waited whole (a busy machine made it 249 ms, the rebase check of 2026-10-17)
    now: () => 1_000_000, sleep: async (ms) => { waits.push(ms); }, ready: () => ready.now, log: (l) => logs.push(l),
  });
  return { relayer, ran, waits, store, logs };
}

describe('w1fix (1): the mirror reads have a timeout, tries with a growing wait, one log line per failure', () => {
  const URL_WITH_KEY = 'https://devnet.example-rpc.com/?api-key=SECRETKEY123';
  it('a read the RPC never answers is cut at the timeout and tried again; the endpoint and its key are never logged', async () => {
    const lines: string[] = [];
    const slept: number[] = [];
    let calls = 0;
    const hang: typeof fetch = (_u, init) => { calls++; return new Promise((_ok, no) => init!.signal!.addEventListener('abort', () => no(init!.signal!.reason))); };
    const raw = rawRpcOf(URL_WITH_KEY, { fetch: hang, timeoutMs: 40, tries: 3, backoffMs: 7, log: (l) => lines.push(l), sleep: async (ms) => { slept.push(ms); } });
    const t0 = Date.now();
    await expect(raw('getSlot', [])).rejects.toThrow(/getSlot: no answer in 40 ms/);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(calls).toBe(3);
    expect(slept).toEqual([7, 14]);
    expect(lines).toHaveLength(3);
    lines.forEach((l, i) => expect(l).toBe(`mirror rpc: getSlot failed (try ${i + 1} of 3): no answer in 40 ms`));
    expect(lines.join('\n')).not.toMatch(/SECRETKEY|api-key|example-rpc/);
  });

  it('a JSON-RPC error (a rate limit) and a non-JSON answer are tried again; the next good answer is returned', async () => {
    const lines: string[] = [];
    const answers = [
      () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32429, message: `rate limited at ${URL_WITH_KEY}` } })),
      () => new Response('<html>Too Many Requests</html>', { status: 429 }),
      () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 4242 })),
    ];
    let k = 0;
    const f: typeof fetch = async () => answers[k++]();
    const raw = rawRpcOf(URL_WITH_KEY, { fetch: f, tries: 4, backoffMs: 1, log: (l) => lines.push(l), sleep: async () => {} });
    expect(await raw('getSlot', [])).toBe(4242);
    expect(lines).toEqual([
      'mirror rpc: getSlot failed (try 1 of 4): rate limited at <rpc>',
      'mirror rpc: getSlot failed (try 2 of 4): HTTP 429',
    ]);
  });

  it('every read of the mirror goes through the raw call (the slot and the signatures too, not @solana/web3.js)', async () => {
    const seen: { method: string; params: unknown[] }[] = [];
    const raw = async (method: string, params: unknown[]) => {
      seen.push({ method, params });
      if (method === 'getSlot') return 777;
      if (method === 'getSignaturesForAddress') return [{ signature: 'S', slot: 5, err: null, memo: null }];
      return null;
    };
    const conn = { rpcEndpoint: 'http://unused', getSlot: () => { throw new Error('web3.js used'); }, getSignaturesForAddress: () => { throw new Error('web3.js used'); } };
    const rpc = connectionMirrorRpc(conn as never, raw);
    expect(await rpc.finalizedSlot()).toBe(777);
    const prog = new PublicKey(new Uint8Array(32).fill(3));
    expect(await rpc.signatures(prog, { before: 'B', limit: 1_000 })).toEqual([{ signature: 'S', slot: 5, err: null }]);
    expect(seen[0]).toEqual({ method: 'getSlot', params: [{ commitment: 'finalized' }] });
    expect(seen[1]).toEqual({ method: 'getSignaturesForAddress', params: [prog.toBase58(), { commitment: 'finalized', limit: 1_000, before: 'B' }] });
  });
});

describe('w1fix (4): a flow\'s records are read back only as far as its own last chunk', () => {
  it('the buffer read stops at the last chunk whose records hash to the landed value (not the flow before it)', async () => {
    const disc = createHash('sha256').update('global:write_chunk').digest().subarray(0, 8);
    const lastChunk = (fill: number) => {
      const d = new Uint8Array(5 + LAST_CHUNK_BYTES);
      d[0] = CHUNKS - 1;
      new DataView(d.buffer).setUint32(1, LAST_CHUNK_BYTES, true);
      d.fill(fill, 5);
      return d;
    };
    // at V61 the records (2,688 bytes) start in the chunk before the last one (2,432 bytes)
    const prevChunk = (fill: number) => {
      const d = new Uint8Array(5 + CHUNK_BYTES);
      d[0] = CHUNKS - 2;
      new DataView(d.buffer).setUint32(1, CHUNK_BYTES, true);
      d.fill(fill, 5);
      return d;
    };
    const midChunk = () => Uint8Array.of(3, 0, 0, 0, 0);
    // newest first before the pool tx: 2 verify-like txs, this flow's last two chunks, then the flow before
    const onBuffer = [null, null, prevChunk(7), lastChunk(7), midChunk(), midChunk(), lastChunk(9), prevChunk(9), midChunk(), midChunk()];
    const hashHex = createHash('sha256').update(new Uint8Array(2 * RECORD_BYTES).fill(7)).digest('hex');
    const reads: string[] = [];
    const raw = async (method: string, params: unknown[]) => {
      if (method === 'getSignaturesForAddress') return onBuffer.map((_d, i) => ({ signature: `S${i}`, slot: 100 - i, err: null }));
      const i = Number(String(params[0]).slice(1));
      reads.push(String(params[0]));
      const d = onBuffer[i];
      const ixs = d ? [{ programIdIndex: 2, accounts: [0, 1], data: getBase58Decoder().decode(new Uint8Array([...disc, ...d])) }] : [];
      return { slot: 100 - i, blockTime: 1, meta: { err: null }, transaction: { message: { accountKeys: ['relayer', 'buffer', VERIFIER_V2.toBase58()], instructions: ixs } } };
    };
    const rpc = connectionMirrorRpc({ rpcEndpoint: 'http://unused' }, raw);
    const datas = await rpc.chunkData!('11111111111111111111111111111111', 'pool', 120, (d) => !!recordsFromChunks(d, hashHex));
    expect(reads).toEqual(['S0', 'S1', 'S2', 'S3']);
    expect(recordsFromChunks(datas, hashHex)).toBeDefined();
    // without the predicate: on to the flow before's last two chunks
    reads.length = 0;
    await rpc.chunkData!('11111111111111111111111111111111', 'pool', 120);
    expect(reads).toHaveLength(8);
  });
});

/** a source of `n` empty completed epochs; each build waits `buildMs`; builds are counted and their overlap measured */
function source(n: { last: bigint }, o: { buildMs?: number; failAt?: { epoch: bigint; down: boolean }; gate?: (e: bigint) => Promise<void> } = {}) {
  const built = new Map<bigint, number>();
  let inFlight = 0;
  let maxInFlight = 0;
  const hooks: ((e: bigint) => void)[] = [];
  const src: EpochSource = {
    lastCompletedEpoch: async () => n.last,
    async events(e) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        for (const f of hooks) f(e);
        await o.gate?.(e);
        await new Promise((r) => setTimeout(r, o.buildMs ?? 0));
        if (o.failAt && o.failAt.epoch === e && o.failAt.down) throw new Error('getTransaction: no answer in 15000 ms');
        built.set(e, (built.get(e) ?? 0) + 1);
        return [];
      } finally { inFlight--; }
    },
  };
  return { src, built, hooks, maxInFlight: () => maxInFlight };
}
const volume = (): WindowStore & { m: Map<string, Uint8Array> } => {
  const m = new Map<string, Uint8Array>();
  return { m, get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); } };
};

describe('w1fix (2): the catch-up runs out of any request, logs its progress and says when it is ready', () => {
  it('a fresh replica is not ready until it holds every window; a line every 100 windows and one at the end', async () => {
    const n = { last: 249n };
    const s = source(n);
    const replica = new PoolReplica(h);
    const lines: string[] = [];
    let t = 0;
    const cu = createCatchUp(replica, createMirror(s.src, volume()), { log: (l) => lines.push(l), now: () => (t += 10), concurrency: 4 });
    expect(cu.ready()).toBe(false); // nothing read yet: not ready
    const mid: boolean[] = [];
    s.hooks.push((e) => { if (e === 120n) mid.push(cu.ready()); });
    await cu.pass();
    expect(mid).toEqual([false]);
    expect(cu.ready()).toBe(true);
    expect(replica.nextEpoch).toBe(250n);
    expect(lines[0]).toBe('catch-up: the replica is at window 0, 250 to pull (last completed epoch 249); payments are answered "catching up" until it is done');
    expect(lines[1]).toMatch(/^catch-up: 100 windows pulled, 150 left \(window 99 of 249\), \d+ s$/);
    expect(lines[2]).toMatch(/^catch-up: 200 windows pulled, 50 left \(window 199 of 249\), \d+ s$/);
    expect(lines[3]).toMatch(/^catch-up: done, 250 windows in \d+ s; payments are taken again$/);
    expect(lines).toHaveLength(4);
  });

  it('epochs completed during a long pass count: not ready near the last epoch read at its start', async () => {
    const n = { last: 249n };
    const s = source(n);
    const replica = new PoolReplica(h);
    const cu = createCatchUp(replica, createMirror(s.src, volume()), { concurrency: 1, progressEvery: 100 });
    const near: boolean[] = [];
    s.hooks.push((e) => { if (e === 150n) n.last = 400n; if (e === 249n) near.push(cu.ready()); });
    await cu.pass();
    expect(near).toEqual([false]); // 249 of 400, not 249 of 249
    expect(cu.state()).toEqual({ next: 401n, last: 400n, ready: true });
  });

  it('the windows are built `concurrency` at a time ahead of the replica, each once', async () => {
    const n = { last: 39n };
    const s = source(n, { buildMs: 15 });
    const replica = new PoolReplica(h);
    const t0 = Date.now();
    await createCatchUp(replica, createMirror(s.src, volume()), { concurrency: 4 }).pass();
    const ms = Date.now() - t0;
    expect(replica.nextEpoch).toBe(40n);
    expect(s.maxInFlight()).toBe(4);
    expect([...s.built.values()].every((x) => x === 1)).toBe(true);
    expect(s.built.size).toBe(40);
    expect(ms).toBeLessThan(40 * 15); // one at a time takes 600 ms at least
  });

  it('a replica within the lag stays ready and is pulled quietly; one further behind is not ready until pulled', async () => {
    const n = { last: 9n };
    const s = source(n);
    const replica = new PoolReplica(h);
    const lines: string[] = [];
    const cu = createCatchUp(replica, createMirror(s.src, volume()), { log: (l) => lines.push(l), lagWindows: 2 });
    await cu.pass();
    lines.length = 0;
    n.last = 11n; // two more completed epochs: within the lag
    await cu.pass();
    expect(lines).toEqual([]);
    expect(cu.ready()).toBe(true);
    n.last = 20n;
    await cu.pass();
    expect(lines[0]).toMatch(/the replica is at window 12, 9 to pull/);
    expect(cu.state()).toEqual({ next: 21n, last: 20n, ready: true });
  });

  it('readiness compares the replica with the last completed epoch read: 3 behind is not ready, 2 is (lag 2)', async () => {
    const n = { last: 7n };
    const rep = { nextEpoch: 5n, pull: async () => {} };
    const cu = createCatchUp(rep, createMirror(source(n).src, volume()), { lagWindows: 2 });
    expect(cu.ready()).toBe(false);
    await cu.pass(); // reads 7; this replica pulls nothing: 5, 6 and 7 missing
    expect(cu.state()).toEqual({ next: 5n, last: 7n, ready: false });
    rep.nextEpoch = 6n;
    expect(cu.ready()).toBe(true);
  });

  it('a window that cannot be built stops the pass with a line, stays not ready, and the next pass goes on from there', async () => {
    const n = { last: 59n };
    const failAt = { epoch: 30n, down: true };
    // window 29 waits until the lanes have built 59 (at most 2 s): the replica reaches 30 only once they could
    let s!: ReturnType<typeof source>;
    const t0 = Date.now();
    const gate = async (e: bigint) => { if (e !== 29n) return; while (!s.built.has(59n) && Date.now() - t0 < 2_000) await new Promise((r) => setTimeout(r, 5)); };
    s = source(n, { failAt, gate });
    const replica = new PoolReplica(h);
    const lines: string[] = [];
    const cu = createCatchUp(replica, createMirror(s.src, volume()), { log: (l) => lines.push(l), concurrency: 3, everyMs: 30_000 });
    await expect(cu.pass()).rejects.toThrow(/no answer/);
    expect(cu.ready()).toBe(false);
    expect(replica.nextEpoch).toBe(30n);
    expect(lines.at(-1)).toBe('catch-up: stopped at window 30 of 59: getTransaction: no answer in 15000 ms; again in 30 s');
    expect(s.built.has(59n)).toBe(true); // the lanes went on past the window that failed, to the last one
    failAt.down = false;
    await cu.pass();
    expect(cu.ready()).toBe(true);
    expect(replica.nextEpoch).toBe(60n);
  });

  it('start runs a pass at once and again every everyMs; stop ends the passes', async () => {
    const n = { last: 3n };
    const s = source(n);
    let reads = 0;
    const m = createMirror(s.src, volume());
    const counted = { ...m, lastCompletedEpoch: () => { reads++; return m.lastCompletedEpoch(); } };
    const cu = createCatchUp(new PoolReplica(h), counted, { everyMs: 15 });
    cu.start();
    await new Promise((r) => setTimeout(r, 120));
    cu.stop();
    const at = reads;
    expect(at).toBeGreaterThanOrEqual(3);
    await new Promise((r) => setTimeout(r, 60));
    expect(reads).toBe(at);
    expect(cu.ready()).toBe(true);
  });
});

describe('w1fix (2): the worker service wires the catch-up to the relayer; the site service stays as before', () => {
  const base = { rpcUrls: ['http://127.0.0.1:9'], era: 0n, firstSlot: 0, epochSlots: 750, bufferRentLamports: 0, tickMs: 0, reapEveryMs: 0 };
  it('with catchUp: "not ready" until the first pass has pulled every window, then the ack; its lines in the log', async () => {
    const lines: string[] = [];
    let gate!: () => void;
    const opened = new Promise<void>((r) => { gate = r; });
    const raw = async (method: string) => {
      if (method === 'getSlot') { await opened; return 750 * 300 + 5; } // epochs 0 to 299 completed
      if (method === 'getSignaturesForAddress') return [];
      return null;
    };
    const svc = createService({ ...base, signer: Keypair.generate(), catchUp: { everyMs: 60_000, progressEvery: 100 }, mirrorRaw: raw, log: (l) => lines.push(l) });
    try {
      expect(svc.catchUp?.ready()).toBe(false);
      await expect(svc.relayer.submit('ip', encodeSubmission(makeSub()))).rejects.toBeInstanceOf(NotReadyError);
      gate();
      await svc.catchUp!.pass();
      expect(svc.catchUp!.state()).toEqual({ next: 300n, last: 299n, ready: true });
      expect((await svc.relayer.submit('ip', encodeSubmission(makeSub()))).length).toBe(ACK_BYTES);
      expect(lines.filter((l) => l.startsWith('catch-up: '))[0]).toMatch(/the replica is at window 0, 300 to pull/);
      expect(lines.some((l) => /^catch-up: done, 300 windows in \d+ s; payments are taken again$/.test(l))).toBe(true);
    } finally { svc.stop(); }
  });

  it('without catchUp (the site service): no catch-up, every POST acked as before', async () => {
    const svc = createService({ ...base, signer: Keypair.generate(), mirrorRaw: async () => null });
    try {
      expect(svc.catchUp).toBeUndefined();
      expect((await svc.relayer.submit('ip', new Uint8Array(3))).length).toBe(ACK_BYTES);
    } finally { svc.stop(); }
  });
});

describe('w1fix (3): while not ready the relayer keeps nothing and answers "not ready", one size with the ack', () => {
  it('submit, migrate and sweep: NotReadyError after the same fixed delay; nothing taken, the job unknown; then the ack', async () => {
    const ready = { now: false };
    const g = gated(ready);
    const sub = makeSub();
    const body = encodeSubmission(sub);
    await expect(g.relayer.submit('ip', body)).rejects.toBeInstanceOf(NotReadyError);
    await expect(g.relayer.migrate('ip', new Uint8Array(10))).rejects.toBeInstanceOf(NotReadyError);
    await expect(g.relayer.sweep('ip', new Uint8Array(10))).rejects.toBeInstanceOf(NotReadyError);
    await settle();
    expect(g.waits).toEqual([250, 250, 250]);
    expect(g.relayer.counters().received).toBe(0);
    expect(g.relayer.status(jobIdOf(sub.statement)).state).toBe('unknown');
    expect(await g.store.keys()).toEqual([]);
    expect(g.ran).toEqual([]);
    expect(g.logs.filter((l) => l === 'refused: catching up')).toHaveLength(3);
    ready.now = true;
    const ack = await g.relayer.submit('ip', body);
    expect(ack.length).toBe(ACK_BYTES);
    await g.relayer.idle();
    expect(g.ran).toEqual([jobIdOf(sub.statement)]);
    expect(g.relayer.status(jobIdOf(sub.statement)).state).toBe('landed');
  });

  it('the HTTP answer: 503, the ack content type and size, a fixed body; a cover gets the same answer', async () => {
    const ready = { now: false };
    const g = gated(ready);
    const real = await handleRelay(g.relayer, new Uint8Array(32), { method: 'POST', ip: 'ip', body: encodeSubmission(makeSub()) });
    const cover = await handleRelay(g.relayer, new Uint8Array(32), { method: 'POST', ip: 'ip', body: coverSubmission(platformCsprng) });
    for (const r of [real, cover]) {
      expect(r.status).toBe(503);
      expect(r.contentType).toBe('application/octet-stream');
      expect((r.body as Uint8Array).length).toBe(ACK_BYTES);
      expect(isNotReadyBody(r.body as Uint8Array)).toBe(true);
    }
    expect(new TextDecoder().decode(NOT_READY_BODY).trim()).toBe('styx: the relayer is catching up with the pool, retry later');
    ready.now = true;
    const ok = await handleRelay(g.relayer, new Uint8Array(32), { method: 'POST', ip: 'ip', body: encodeSubmission(makeSub()) });
    expect(ok.status).toBe(200);
    expect(ok.contentType).toBe('application/octet-stream');
    expect((ok.body as Uint8Array).length).toBe(ACK_BYTES);
    expect(isNotReadyBody(ok.body as Uint8Array)).toBe(false);
  });

  it('sealed (OHTTP): "not ready", the ack and a short link answer leave the gateway at one size; the wallet tells them apart', async () => {
    const ready = { now: false };
    const g = gated(ready);
    const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const links = createLinkStore({ store: new MemoryStore() });
    await links.load();
    const sizes: Record<string, number[]> = {};
    const via = (label: string): FetchLike => async (_url, init) => {
      const r = await handleOhttp(gw, g.relayer, new Uint8Array(32), init!.body!, links);
      const b = r.body as Uint8Array;
      (sizes[label] ??= []).push(b.length);
      return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) };
    };
    const route = { relayUrl: 'https://styx.test/api/v2/ohttp', keyConfig: gw.config, pin: keyConfigPin(gw.config), authority: 'styx.test' };
    const body = encodeSubmission(makeSub());
    const e = await ohttpRelayer(route, via('notReady')).submit(body).catch((x) => x);
    expect(isCatchingUp(e)).toBe(true);
    expect(refusalStatus(e)).toBeNull(); // not a refusal: the wallet sends it again
    // a short link's put does not depend on the replica: answered as today, at the same size
    const cfg = decodeKeyConfig(gw.config);
    const inner = encodeRequest({ method: 'POST', scheme: 'https', authority: 'styx.test', path: LINK_PATH, headers: [['content-type', 'application/octet-stream']], body: new Uint8Array(100) });
    const { encRequest, openResponse } = await encapsulateRequest(cfg, padInner(inner, 'POST'));
    const lr = await handleOhttp(gw, g.relayer, new Uint8Array(32), encRequest, links);
    (sizes.link ??= []).push((lr.body as Uint8Array).length);
    expect(decodeResponse(await openResponse(lr.body as Uint8Array)).status).toBe(200);
    ready.now = true;
    expect((await ohttpRelayer(route, via('ack')).submit(encodeSubmission(makeSub()))).length).toBe(ACK_BYTES);
    expect(sizes.notReady).toHaveLength(1);
    expect(sizes.notReady[0]).toBe(sizes.ack[0]);
    expect(sizes.link[0]).toBe(sizes.ack[0]);
  });

  it('plain route: the "not ready" answer is told from any other 503 (the site forward that gave up)', async () => {
    const ready = { now: false };
    const g = gated(ready);
    const plain: FetchLike = async (_url, init) => {
      const r = await handleRelay(g.relayer, new Uint8Array(32), { method: init?.method ?? 'GET', ip: 'ip', body: init?.body });
      const b = typeof r.body === 'string' ? new TextEncoder().encode(r.body) : r.body;
      return { ok: r.status === 200, status: r.status, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) };
    };
    const e = await httpRelayer('https://styx.test', plain).submit(encodeSubmission(makeSub())).catch((x) => x);
    expect(isCatchingUp(e)).toBe(true);
    expect((e as { status: number }).status).toBe(503);
    const unavailable: FetchLike = async () => {
      const b = new TextEncoder().encode(JSON.stringify({ error: 'v2 worker unavailable' }));
      return { ok: false, status: 503, arrayBuffer: async () => b.slice().buffer, json: async () => ({}) };
    };
    const u = await httpRelayer('https://styx.test', unavailable).submit(encodeSubmission(makeSub())).catch((x) => x);
    expect(isCatchingUp(u)).toBe(false);
    expect(String(u)).toMatch(/HTTP 503/);
    expect(isCatchingUp(httpError('relayer ack', 503))).toBe(false);
    expect(isCatchingUp(catchingUpError('relayer ack'))).toBe(true);
  });

  it('reads that do not depend on the replica answer as today while not ready: mirror, job status, sealed status', async () => {
    const ready = { now: false };
    const g = gated(ready);
    const n = { last: 3n };
    const m = createMirror(source(n).src, volume());
    expect((await handleMirror(m, new URLSearchParams('last=1'))).status).toBe(200);
    expect((await handleMirror(m, new URLSearchParams('epoch=2'))).status).toBe(200);
    const st = handleStatus(g.relayer, new URLSearchParams(`id=${'ab'.repeat(16)}`));
    expect(st.status).toBe(200);
    expect(JSON.parse(st.body as string)).toEqual({ state: 'unknown' });
    const gw = await createGateway({ keyId: 1, secretKey: rb(32), randomBytes: rb });
    const cfg = decodeKeyConfig(gw.config);
    const inner = encodeRequest({ method: 'POST', scheme: 'https', authority: 'styx.test', path: READ_PATH, headers: [], body: new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: 1, method: JOB_STATUS_METHOD, params: ['ab'.repeat(16)] })) });
    const { encRequest, openResponse } = await encapsulateRequest(cfg, padInner(inner, 'POST'));
    const r = await handleOhttpRead(gw, { upstream: async () => ({ status: 200, body: '{}' }), guard: createReadGuard({ perHour: 10, maxInFlight: 2 }), status: (id) => g.relayer.status(id) }, encRequest);
    expect(r.status).toBe(200);
    const out = decodeResponse(await openResponse(r.body as Uint8Array));
    expect(JSON.parse(new TextDecoder().decode(out.body).replace(/\u0000+$/, '')).result).toEqual({ state: 'unknown' });
  });
});

describe('w1fix (3): the wallet says it plainly and sends the same bytes again', () => {
  async function prepared(ready: () => boolean, wrapChain?: (c: PoolChain) => PoolChain) {
    const W = world({ ready });
    const A = W.mk({ wrapChain }); const B = W.mk();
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
    const pp = await A.wal.prepare(plan);
    return { W, A, pp };
  }
  const kinds = (A: { events: { kind: string }[] }) => A.events.map((e) => e.kind);

  it('a worker catching up: "catching up" twice, the same bytes again, it lands once it is ready; never "still processing"', async () => {
    let isReady = false;
    const { W, A, pp } = await prepared(() => isReady);
    let seen = 0;
    A.wal.on((e) => { if (e.kind === 'relayerCatchingUp' && ++seen === 2) isReady = true; });
    const before = W.requests.filter((r) => r.url.endsWith('/api/v2/relay') && r.body).length;
    const res = await A.wal.send(pp, { waitLandingMs: 30_000, statusPollMs: 20, catchUpRetryMs: 5 });
    expect(res.attempts).toBe(1);
    expect(W.sim.landed.length).toBe(1);
    const posts = W.requests.filter((r) => r.url.endsWith('/api/v2/relay') && r.body).slice(before);
    expect(posts).toHaveLength(3);
    expect(posts.every((p) => Buffer.from(p.body!).equals(Buffer.from(posts[0].body!)))).toBe(true);
    const k = kinds(A);
    expect(k.filter((x) => x === 'relayerCatchingUp')).toHaveLength(2);
    expect(k.lastIndexOf('relayerCatchingUp')).toBeLessThan(k.indexOf('transactionSent'));
    expect(k).not.toContain('stillProcessing');
    expect(k).not.toContain('failed');
    const ev = A.events.find((e) => e.kind === 'relayerCatchingUp') as { retryInMs: number };
    expect(ev.retryInMs).toBe(5);
    expect(W.relayer.counters().received).toBe(1); // the two answered "not ready" were never taken
  });

  it('too close to its t_hi: the wallet stops with "catching-up", nothing sent, nothing proved again', async () => {
    let late = false;
    const { W, A, pp } = await prepared(() => false, (c) => ({ ...c, clock: async () => { const x = await c.clock(); return late ? { ...x, slot: 1n << 60n } : x; } }));
    A.wal.on((e) => { if (e.kind === 'relayerCatchingUp') late = true; });
    const e = await A.wal.send(pp, { waitLandingMs: 30_000, catchUpRetryMs: 5 }).catch((x) => x);
    expect((e as { code: string }).code).toBe('catching-up');
    expect(String((e as Error).message)).toMatch(/catching up with the pool: nothing was sent/);
    expect(W.sim.landed.length).toBe(0);
    expect(W.relayer.counters().received).toBe(0);
    const k = kinds(A);
    expect(k.filter((x) => x === 'relayerCatchingUp')).toHaveLength(1);
    expect(k.filter((x) => x === 'proofStarted')).toHaveLength(1);
    expect(k).not.toContain('transactionSent');
    expect(CATCH_UP_STOP_SLOTS).toBe(300n);
  });
});
