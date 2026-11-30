/**
 * verify9-2026-10-18: the verifier's own tests of fix/worker-catchup (w1fix). The chunk read's early stop (fix a) in the
 * cases the author's test leaves out; the last epoch read again all along a long pass (fix b); a payment refused as "not
 * ready" and sent again runs once; a job acked before a restart runs on a worker still catching up. Repair: a worker
 * whose volume already holds its windows is ready at once (they replay from the disk, no RPC), while a fresh volume,
 * or one with a hole, ending early, a truncated window or a window the replay refuses, still refuses until the replica
 * holds them; a job taken during the replay waits for it and runs once; the volume is listed only while behind.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { getBase58Decoder } from '@solana/kit';
import { connectionMirrorRpc, recordsFromChunks } from '../src/mirror/rpcSource.js';
import { VERIFIER_V2 } from '../src/chain/ix.js';
import { compactWindow, createMirror, encodeWindow, WINDOW_BYTES, type EpochSource } from '../src/mirror/index.js';
import { concat } from '../src/felt.js';
import { FileStore } from '../src/server/fileStore.js';
import { createCatchUp, heldWindows, type CatchUp } from '../src/relayer/catchUp.js';
import { createService } from '../src/relayer/service.js';
import { PoolReplica, type MirrorClient } from '../src/sync.js';
import { ACK_BYTES, createRelayer, encodeSubmission, jobIdOf, NotReadyError, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { computeExt, encodeStatement, type Statement } from '../src/vjs.js';
import { CHUNK_BYTES, CHUNKS, F, LAST_CHUNK_BYTES, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';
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

/** a relayer on `store` whose readiness the test sets; runFlow records each job (or never ends, `hang`) */
function relayerOn(store: MemoryStore, ready: { now: boolean }, o: { hang?: boolean } = {}) {
  const ran: string[] = [];
  const logs: string[] = [];
  const relayer = createRelayer({
    endpoints: ['https://a.example'],
    transport: { runFlow: async (s) => { ran.push(jobIdOf(s.statement)); if (o.hang) await new Promise(() => {}); return 'sig'; } },
    view: async () => view(), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store, bounds: BOUNDS,
    sleep: async () => {}, ready: () => ready.now, log: (l) => logs.push(l),
  });
  return { relayer, ran, logs };
}

/** completed epochs 0..n.last, each window empty; every build is counted and `hooks` see it */
function source(n: { last: bigint }) {
  const built = new Map<bigint, number>();
  const hooks: ((e: bigint) => void)[] = [];
  const src: EpochSource = {
    lastCompletedEpoch: async () => n.last,
    async events(e) {
      for (const f of hooks) f(e);
      await new Promise((r) => setTimeout(r, 0));
      built.set(e, (built.get(e) ?? 0) + 1);
      return [];
    },
  };
  return { src, built, hooks };
}
/** the worker's volume (FileStore keys windows as cwin:<epoch> since D74, win:<epoch> before) */
const volume = () => {
  const m = new Map<string, Uint8Array>();
  return { m, get: async (k: string) => m.get(k), put: async (k: string, v: Uint8Array) => { m.set(k, v); }, keys: async () => [...m.keys()], size: async (k: string) => m.get(k)?.length };
};
/** the replica, with a look at the catch-up's readiness when it pulls the windows in `at` */
function watched(at: bigint[], cu: () => CatchUp) {
  const real = new PoolReplica(h);
  const seen: [bigint, boolean][] = [];
  return {
    real, seen,
    get nextEpoch() { return real.nextEpoch; },
    pull: (m: MirrorClient) => real.pull({ lastCompletedEpoch: () => m.lastCompletedEpoch(), window: async (e) => { if (at.includes(e)) seen.push([e, cu().ready()]); return m.window(e); } }),
  };
}

describe('verify9 (fix a): the buffer read stops at this flow\'s last chunk, and never reads more than before', () => {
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
  const mid = () => Uint8Array.of(3, 0, 0, 0, 0);
  const hashOf = (fill: number) => createHash('sha256').update(new Uint8Array(2 * RECORD_BYTES).fill(fill)).digest('hex');
  /** the buffer's transactions newest first before the pool tx (null: one with no write_chunk) */
  function onBuffer(txs: (Uint8Array | null)[]) {
    const reads: string[] = [];
    const raw = async (method: string, params: unknown[]) => {
      if (method === 'getSignaturesForAddress') return txs.map((_d, i) => ({ signature: `S${i}`, slot: 100 - i, err: null }));
      const i = Number(String(params[0]).slice(1));
      reads.push(String(params[0]));
      const d = txs[i];
      const ixs = d ? [{ programIdIndex: 2, accounts: [0, 1], data: getBase58Decoder().decode(new Uint8Array([...disc, ...d])) }] : [];
      return { slot: 100 - i, blockTime: 1, meta: { err: null }, transaction: { message: { accountKeys: ['relayer', 'buffer', VERIFIER_V2.toBase58()], instructions: ixs } } };
    };
    return { rpc: connectionMirrorRpc({ rpcEndpoint: 'http://unused' }, raw), reads };
  }
  const BUF = '11111111111111111111111111111111';
  const enough = (hex: string) => (d: Uint8Array[]) => !!recordsFromChunks(d, hex);

  it('this flow\'s last two chunks are the newest transactions: two reads', async () => {
    expect(LAST_CHUNK_BYTES).toBeLessThan(2 * RECORD_BYTES);
    const b = onBuffer([lastChunk(7), prevChunk(7), mid(), lastChunk(9), prevChunk(9), mid()]);
    const datas = await b.rpc.chunkData!(BUF, 'pool', 120, enough(hashOf(7)));
    expect(b.reads).toEqual(['S0', 'S1']);
    expect(recordsFromChunks(datas, hashOf(7))).toBeDefined();
  });

  it('the same last chunk written twice (a rebroadcast): the read goes on to the chunk before it, and stops there', async () => {
    const b = onBuffer([null, lastChunk(7), lastChunk(7), prevChunk(7), mid(), lastChunk(9), prevChunk(9)]);
    await b.rpc.chunkData!(BUF, 'pool', 120, enough(hashOf(7)));
    expect(b.reads).toEqual(['S0', 'S1', 'S2', 'S3']);
  });

  it('no chunk holds the landed records: the read ends where it ends without the predicate (two last chunks and two before them), nothing found', async () => {
    const txs = [mid(), lastChunk(5), prevChunk(5), mid(), lastChunk(6), prevChunk(6), mid(), lastChunk(8), prevChunk(8), mid()];
    const a = onBuffer(txs);
    const datas = await a.rpc.chunkData!(BUF, 'pool', 120, enough(hashOf(7)));
    const b = onBuffer(txs);
    await b.rpc.chunkData!(BUF, 'pool', 120);
    expect(a.reads).toEqual(b.reads);
    expect(a.reads).toEqual(['S0', 'S1', 'S2', 'S3', 'S4', 'S5']);
    expect(recordsFromChunks(datas, hashOf(7))).toBeUndefined();
  });
});

describe('verify9 (fix b): epochs that complete all along a long pass', () => {
  it('whenever it says ready the replica is within a few windows of the real last epoch; the pass ends caught up', async () => {
    const n = { last: 999n };
    const s = source(n);
    let cu!: CatchUp;
    const replica = new PoolReplica(h);
    let builds = 0;
    let worst = -1n;
    let readySeen = 0;
    s.hooks.push(() => {
      if (++builds % 40 === 0) n.last++; // an epoch completes every 40 windows built
      if (cu.ready()) { readySeen++; const lag = n.last + 1n - replica.nextEpoch; if (lag > worst) worst = lag; }
    });
    cu = createCatchUp(replica, createMirror(s.src, volume()), { concurrency: 2, progressEvery: 100 });
    await cu.pass();
    expect(n.last).toBeGreaterThan(1_020n);
    expect(readySeen).toBeGreaterThan(0);
    // lag 2, plus at most the epochs completed since the last read (one read every 100 windows, one epoch per 40)
    expect(worst).toBeLessThanOrEqual(5n);
    expect(cu.state()).toEqual({ next: n.last + 1n, last: n.last, ready: true });
  });
});

describe('verify9 (question 1): a refused payment lands once; an acked one survives a restart', () => {
  it('refused twice as "not ready", then sent again and again (the wallet\'s resend): one flow, one landing', async () => {
    const ready = { now: false };
    const g = relayerOn(new MemoryStore(), ready);
    const sub = makeSub();
    const body = encodeSubmission(sub);
    for (let k = 0; k < 2; k++) await expect(g.relayer.submit('ip', body)).rejects.toBeInstanceOf(NotReadyError);
    ready.now = true;
    expect((await g.relayer.submit('ip', body)).length).toBe(ACK_BYTES);
    expect((await g.relayer.submit('ip', body)).length).toBe(ACK_BYTES);
    await g.relayer.idle();
    expect(g.ran).toEqual([jobIdOf(sub.statement)]);
    expect(g.relayer.status(jobIdOf(sub.statement)).state).toBe('landed');
    expect(g.logs).toContain('duplicate: the job is already held');
  });

  it('a job acked before a restart runs on the next worker even while it is still catching up', async () => {
    const store = new MemoryStore();
    const before = relayerOn(store, { now: true }, { hang: true });
    const sub = makeSub();
    expect((await before.relayer.submit('ip', encodeSubmission(sub))).length).toBe(ACK_BYTES);
    for (let k = 0; k < 200 && before.ran.length === 0; k++) await new Promise((r) => setTimeout(r, 1));
    expect((await store.keys()).filter((k) => k.startsWith('job:'))).toHaveLength(1);
    // the worker restarts on the same volume, not ready
    const after = relayerOn(store, { now: false });
    expect(await after.relayer.resume()).toBe(1);
    await after.relayer.idle();
    expect(after.ran).toEqual([jobIdOf(sub.statement)]);
    await expect(after.relayer.submit('ip', encodeSubmission(makeSub()))).rejects.toBeInstanceOf(NotReadyError);
  });
});

describe('verify9 repair: the windows already on the volume count as pulled', () => {
  it('a restart on a volume that holds every window: ready during the replay, quiet, only the new epoch from the source', async () => {
    const n = { last: 299n };
    const vol = volume();
    await createCatchUp(new PoolReplica(h), createMirror(source(n).src, vol)).pass(); // the worker's life before
    n.last = 300n; // one more epoch completed while it restarted
    const s = source(n);
    const lines: string[] = [];
    let cu!: CatchUp;
    const rep = watched([0n, 150n, 299n], () => cu);
    cu = createCatchUp(rep, createMirror(s.src, vol), { log: (l) => lines.push(l), held: () => heldWindows(vol) });
    expect(cu.ready()).toBe(false); // the last completed epoch is not read yet
    await cu.pass();
    expect(rep.seen).toEqual([[0n, true], [150n, true], [299n, true]]);
    expect(lines).toEqual([]);
    expect([...s.built.keys()]).toEqual([300n]);
    expect(cu.state()).toEqual({ next: 301n, last: 300n, ready: true });
  });

  it('a fresh volume holding only the newest windows (a wallet asked for them): not ready until the replica holds the rest', async () => {
    const n = { last: 299n };
    const vol = volume();
    for (let e = 290n; e <= 299n; e++) await vol.put(`win:${e}`, encodeWindow(e, []));
    const s = source(n);
    const lines: string[] = [];
    let cu!: CatchUp;
    const rep = watched([150n, 280n], () => cu);
    cu = createCatchUp(rep, createMirror(s.src, vol), { log: (l) => lines.push(l), held: () => heldWindows(vol) });
    await cu.pass();
    expect(rep.seen).toEqual([[150n, false], [280n, false]]);
    expect(lines[0]).toMatch(/the replica is at window 0, 300 to pull/);
    expect(s.built.size).toBe(290);
    expect(cu.ready()).toBe(true);
  });

  it('a hole in the volume: not ready before it, the hole built from the source, ready at the end', async () => {
    const n = { last: 299n };
    const vol = volume();
    await createCatchUp(new PoolReplica(h), createMirror(source(n).src, vol)).pass();
    // D74: the worker keeps its windows compact, under cwin:<e>
    for (let e = 100n; e < 150n; e++) vol.m.delete(`cwin:${e}`);
    const s = source(n);
    let cu!: CatchUp;
    const rep = watched([50n, 200n], () => cu);
    cu = createCatchUp(rep, createMirror(s.src, vol), { held: () => heldWindows(vol) });
    await cu.pass();
    expect(rep.seen).toEqual([[50n, false], [200n, false]]);
    expect([...s.built.keys()].sort((a, b) => (a < b ? -1 : 1))).toEqual(Array.from({ length: 50 }, (_x, i) => 100n + BigInt(i)));
    expect(cu.ready()).toBe(true);
  });

  it('heldWindows counts whole windows only: a window key, a whole number of pages (with or without a size read)', async () => {
    const vol = volume();
    const put = (k: string, n: number) => vol.put(k, new Uint8Array(n));
    await put('win:0', WINDOW_BYTES); await put('win:12', 2 * WINDOW_BYTES); await put('win:13', 1_000); await put('win:14', 0);
    await put('win:15', WINDOW_BYTES + 1); await put('rec:00ab', WINDOW_BYTES); await put('range:0-15', WINDOW_BYTES); await put('job:ff', WINDOW_BYTES);
    await put('win:', WINDOW_BYTES); await put('win:1x', WINDOW_BYTES);
    expect(await heldWindows(vol)).toEqual([0n, 12n]);
    expect(await heldWindows({ keys: vol.keys, get: vol.get })).toEqual([0n, 12n]);
    // on the worker's FileStore, by a stat of each file
    const dir = mkdtempSync(join(tmpdir(), 'verify9-'));
    try {
      const fs = new FileStore(dir);
      await fs.put('win:3', new Uint8Array(WINDOW_BYTES));
      await fs.put('win:4', new Uint8Array(WINDOW_BYTES));
      await fs.put('win:5', new Uint8Array(WINDOW_BYTES));
      writeFileSync(join(dir, Buffer.from('win:4').toString('hex')), new Uint8Array(4_096)); // truncated
      expect(await fs.size('win:3')).toBe(WINDOW_BYTES);
      expect(await fs.size('win:9')).toBeUndefined();
      expect((await heldWindows(fs)).sort()).toEqual([3n, 5n]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a volume ending before the last completed epoch: not ready until the replica has pulled the windows after it', async () => {
    const n = { last: 199n };
    const vol = volume();
    await createCatchUp(new PoolReplica(h), createMirror(source(n).src, vol)).pass();
    n.last = 299n;
    const s = source(n);
    let cu!: CatchUp;
    const rep = watched([100n, 250n], () => cu);
    cu = createCatchUp(rep, createMirror(s.src, vol), { held: () => heldWindows(vol) });
    await cu.pass();
    expect(rep.seen).toEqual([[100n, false], [250n, false]]);
    expect(s.built.size).toBe(100);
    expect(cu.state()).toEqual({ next: 300n, last: 299n, ready: true });
  });

  it('a truncated window is not counted: not ready before it, built again from the source, ready at the end', async () => {
    const n = { last: 299n };
    const vol = volume();
    await createCatchUp(new PoolReplica(h), createMirror(source(n).src, vol)).pass();
    await vol.put('cwin:150', vol.m.get('cwin:150')!.subarray(0, 5)); // D74: a truncated compact window
    const s = source(n);
    let cu!: CatchUp;
    const rep = watched([100n, 200n], () => cu);
    cu = createCatchUp(rep, createMirror(s.src, vol), { held: () => heldWindows(vol) });
    await cu.pass();
    expect(rep.seen).toEqual([[100n, false], [200n, false]]);
    expect([...s.built.keys()]).toEqual([150n]);
    expect(cu.ready()).toBe(true);
  });

  it('a window the replay refuses: not ready from then on, and never counted again until the replica is past it', async () => {
    const n = { last: 299n };
    const vol = volume();
    await createCatchUp(new PoolReplica(h), createMirror(source(n).src, vol)).pass();
    // D74: the store now refuses a window of another epoch itself; a padded window whose first page is window 150 and
    // whose second page is not still passes the store's check, and the replica refuses it
    vol.m.delete('cwin:150');
    await vol.put('win:150', concat(encodeWindow(150n, []), encodeWindow(151n, [])));
    let cu!: CatchUp;
    const lines: string[] = [];
    const rep = watched([100n], () => cu);
    cu = createCatchUp(rep, createMirror(source(n).src, vol), { log: (l) => lines.push(l), held: () => heldWindows(vol) });
    await expect(cu.pass()).rejects.toThrow(/different epochs/);
    expect(rep.seen).toEqual([[100n, true]]); // counted until the replay reached it
    expect(cu.ready()).toBe(false);
    expect(lines.at(-1)).toMatch(/^catch-up: stopped at window 150 of 299: /);
    await expect(cu.pass()).rejects.toThrow(/different epochs/);
    expect(cu.ready()).toBe(false);
    expect(lines.some((l) => /the replica is at window 150, 150 to pull/.test(l))).toBe(true); // loud: 150 not counted
    // the window put right and the worker restarted (the mirror keeps the copy it read in memory): ready at once again
    await vol.put('cwin:150', compactWindow(encodeWindow(150n, [])));
    const again = createCatchUp(new PoolReplica(h), createMirror(source(n).src, vol), { held: () => heldWindows(vol) });
    await again.pass();
    expect(again.state()).toEqual({ next: 300n, last: 299n, ready: true });
  });

  it('a job taken during the replay waits for the whole replica before any check, and runs once', async () => {
    const n = { last: 299n };
    const vol = volume();
    await createCatchUp(new PoolReplica(h), createMirror(source(n).src, vol)).pass();
    n.last = 300n;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = { ...vol, get: async (k: string) => { if (k === 'cwin:200') await gate; return vol.get(k); } };
    const mirror = createMirror(source(n).src, slow);
    const replica = new PoolReplica(h);
    // D74: heldWindows reads each compact window to check it; only the replay's read of window 200 is slow here
    const cu = createCatchUp(replica, mirror, { held: () => heldWindows(vol) });
    const views: bigint[] = [];
    const ran: string[] = [];
    const logs: string[] = [];
    const relayer = createRelayer({
      endpoints: ['https://a.example'], transport: { runFlow: async (s) => { ran.push(jobIdOf(s.statement)); return 'sig'; } },
      // as relayer/service.ts: the view pulls the replica first (the pull waits for the one running)
      view: async () => { await replica.pull(mirror); views.push(replica.nextEpoch); return view(); },
      verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), bounds: BOUNDS,
      sleep: async () => {}, ready: cu.ready, log: (l) => logs.push(l),
    });
    const passing = cu.pass();
    for (let k = 0; k < 500 && replica.nextEpoch < 200n; k++) await new Promise((r) => setTimeout(r, 2));
    expect(replica.nextEpoch).toBe(200n);
    expect(cu.ready()).toBe(true);
    const sub = makeSub();
    const body = encodeSubmission(sub);
    expect((await relayer.submit('ip', body)).length).toBe(ACK_BYTES);
    expect((await relayer.submit('ip', body)).length).toBe(ACK_BYTES); // the wallet's resend
    await new Promise((r) => setTimeout(r, 30));
    expect(views).toEqual([]);
    expect(ran).toEqual([]);
    release();
    await passing;
    await relayer.idle();
    expect(views.length).toBeGreaterThan(0);
    expect(views.every((e) => e === 301n)).toBe(true);
    expect(ran).toEqual([jobIdOf(sub.statement)]);
    expect(logs).toContain('duplicate: the job is already held');
  });

  it('the volume is listed only while the replica is behind, never by ready() nor in the steady state', async () => {
    const n = { last: 299n };
    const vol = volume();
    await createCatchUp(new PoolReplica(h), createMirror(source(n).src, vol)).pass();
    let listings = 0;
    const cu = createCatchUp(new PoolReplica(h), createMirror(source(n).src, vol), { held: () => { listings++; return heldWindows(vol); } });
    await cu.pass();
    expect(listings).toBe(1); // the restart
    for (let k = 0; k < 1_000; k++) cu.ready();
    n.last = 301n; // two more epochs: within the lag
    await cu.pass();
    await cu.pass();
    expect(listings).toBe(1);
    expect(cu.state()).toEqual({ next: 302n, last: 301n, ready: true });
  });

  it('the worker service hands its volume to the catch-up: a restart on held windows asks the RPC for the slot only', async () => {
    const store = new MemoryStore();
    for (let e = 0n; e < 300n; e++) await store.put(`win:${e}`, encodeWindow(e, []));
    const calls: string[] = [];
    const raw = async (method: string) => {
      calls.push(method);
      if (method === 'getSlot') return 750 * 300 + 5; // epochs 0 to 299 completed
      throw new Error(`no ${method} for a window the volume holds`);
    };
    const lines: string[] = [];
    const svc = createService({
      rpcUrls: ['http://127.0.0.1:9'], era: 0n, firstSlot: 0, epochSlots: 750, bufferRentLamports: 0, tickMs: 0, reapEveryMs: 0,
      signer: Keypair.generate(), store, catchUp: { everyMs: 60_000 }, mirrorRaw: raw, log: (l) => lines.push(l),
    });
    try {
      await svc.catchUp!.pass();
      expect(svc.catchUp!.state()).toEqual({ next: 300n, last: 299n, ready: true });
      expect(lines.filter((l) => l.startsWith('catch-up: '))).toEqual([]);
      expect(new Set(calls)).toEqual(new Set(['getSlot']));
      expect((await svc.relayer.submit('ip', encodeSubmission(makeSub()))).length).toBe(ACK_BYTES);
    } finally { svc.stop(); }
  });
});
