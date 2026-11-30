/**
 * The prover worker's runtime (D22, run2 lane threads, repaired 2026-11-10): the threaded build only when the switch is
 * on, the worker is cross-origin isolated, has SharedArrayBuffer and the threaded build loads in time; the
 * single-thread blob otherwise, and after a threaded proof that threw, did not settle or was refused by the
 * single-thread verifier. Every request is answered and none can stall the queue. The thread count is one constant
 * (D38), never the device's or the witness's. The JS copy of the witness is zeroed after every request. The last block
 * proves with the real blobs, the shipped threaded build among them (A2, 2026-11-28: its pool workers on Node threads).
 */
import { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import {
  chooseProver, envOf, PROVER_THREAD_COUNT, PROVER_THREADS_ENABLED, proverWorker, SHIPPED_OPTIONS, startThreaded,
  THREADED_LOAD_DEADLINE_MS, THREADED_PAGE_DEADLINE_MS, THREADED_PROVE_DEADLINE_MS,
  type ProverEntry, type ProverReply, type RuntimeOptions, type SingleEntry, type ThreadedBuild, type WorkerEnv,
} from '../src/prover/runtime.js';
import { shippedThreadedBuild, threadedBuild } from '../src/prover/threaded.js';
import { MT_THREADS, type MtPoolWorker } from '../src/prover/threadedLoader.js';
import { buildAttempt, encodeStatement, planVjs } from '../src/vjs.js';
import { DEFAULT_POOL_PARAMS as P, PROFILE_V61, PROOF_BYTES_V61 } from '../src/constants.js';
import { builder, makeTree, makeWallet, rootCtx, w } from './fixture.js';

const ISOLATED: WorkerEnv = { crossOriginIsolated: true, hasSharedArrayBuffer: true };
/** the switch on, deadlines far away: the tests of everything but the deadlines */
const ON: RuntimeOptions = { threadsEnabled: true, loadDeadlineMs: 60_000, proveDeadlineMs: 60_000 };
/** the switch on, short deadlines: the tests of a load or a proof that never settles */
const FAST: RuntimeOptions = { threadsEnabled: true, loadDeadlineMs: 40, proveDeadlineMs: 40 };
const never = <T>() => new Promise<T>(() => {});

/** a stand-in proof of the real length: [tag, the witness's first byte, 0...]; byte 2 set marks a proof the fake verifier refuses */
function proofOf(tag: number, first: number, bad = false): Uint8Array {
  const p = new Uint8Array(PROOF_BYTES_V61);
  p[0] = tag;
  p[1] = first;
  if (bad) p[2] = 1;
  return p;
}
const headOf = (r: ProverReply | undefined) => [...(r as { proof: Uint8Array }).proof.subarray(0, 3)];

type FakeEntry = SingleEntry & { calls: Uint8Array[]; verified: Uint8Array[] };
function entry(tag: number, fail?: string): FakeEntry {
  const calls: Uint8Array[] = [];
  const verified: Uint8Array[] = [];
  return {
    calls,
    verified,
    vjs_prove(witness, _pub, _dep, _sub, profile) {
      calls.push(witness.slice());
      expect(profile).toBe(PROFILE_V61);
      if (fail) throw new Error(fail);
      return proofOf(tag, witness[0]!);
    },
    vjs_verify(proof, _pub, _dep, _sub, profile) {
      verified.push(proof);
      expect(profile).toBe(PROFILE_V61);
      // length is the runtime's check, not this stand-in's: a short proof passes here
      return proof[2] !== 1;
    },
  };
}

type FakeThreaded = ThreadedBuild & { load: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> };
function threadedOf(e: ProverEntry | Error | Promise<ProverEntry>, available = true): FakeThreaded {
  return {
    available,
    load: vi.fn(async () => { if (e instanceof Error) throw e; return e; }),
    dispose: vi.fn(() => {}),
  };
}

const mk = (id: number, first = 7) => ({ id, witness: new Uint8Array([first, 2, 3, 4]), statement: new Uint8Array(1), deployment: new Uint8Array(32), submitter: new Uint8Array(32) });

function harness(env: WorkerEnv, threaded: ThreadedBuild, singleEntry: SingleEntry = entry(1), opts: RuntimeOptions = ON) {
  const all: { reply: ProverReply; transfer: Transferable[] }[] = [];
  const single = vi.fn(() => singleEntry);
  const handle = proverWorker(env, threaded, single, (reply, transfer) => all.push({ reply, transfer }), opts);
  /** the answers, without the "threaded attempt" notices */
  const answers = () => all.filter((x) => !('threaded' in x.reply));
  const notices = () => all.filter((x) => 'threaded' in x.reply).map((x) => x.reply.id);
  const prove = async (id: number, first = 7) => {
    const msg = mk(id, first);
    await handle(msg);
    return msg.witness;
  };
  const probe = async (id: number) => { await handle({ id, probe: true }); return answers().at(-1)!.reply; };
  return { all, answers, notices, single, handle, prove, probe };
}

describe('thread count', () => {
  it('is one constant for every client (D38): 4, the loader\'s MT_THREADS', () => {
    expect(PROVER_THREAD_COUNT).toBe(4);
    expect(PROVER_THREAD_COUNT).toBe(MT_THREADS);
  });
});

describe('the environment', () => {
  it('reads isolation and SharedArrayBuffer (a constructor, nothing else) from a worker global, never the core count', () => {
    const g = { crossOriginIsolated: true, SharedArrayBuffer, navigator: { hardwareConcurrency: 12 } };
    expect(envOf(g)).toEqual({ crossOriginIsolated: true, hasSharedArrayBuffer: true });
    expect(envOf({ crossOriginIsolated: false })).toEqual({ crossOriginIsolated: false, hasSharedArrayBuffer: false });
    expect(envOf({ SharedArrayBuffer: {} }).hasSharedArrayBuffer).toBe(false);
    expect(envOf({ SharedArrayBuffer: undefined }).hasSharedArrayBuffer).toBe(false);
    expect(envOf({}).crossOriginIsolated).toBeUndefined();
  });
});

describe('the threads switch', () => {
  // FOUNDER DECISION D38 (PLAN.md, 2026-11-10): threads on, with one thread count for everyone, once part 2 has
  // measured them; until then the switch stays false. Part 2 (2026-11-28) measured one machine, and condition 1 of
  // reports/run2-threads.md 14.4 asks for two: it stays false. Turning it on means changing this test and citing the
  // decision (PLAN.md number and date) here. Shipping the threaded build in ./threaded.ts is not that decision.
  it('the threads switch is off', () => {
    expect(PROVER_THREADS_ENABLED).toBe(false);
    expect(SHIPPED_OPTIONS).toEqual({ threadsEnabled: false, loadDeadlineMs: THREADED_LOAD_DEADLINE_MS, proveDeadlineMs: THREADED_PROVE_DEADLINE_MS });
    expect(Object.isFrozen(SHIPPED_OPTIONS)).toBe(true);
  });

  it('with the switch off, an isolated worker with a threaded build that would load proves single-thread and never loads it', async () => {
    const t = threadedOf(entry(9));
    // no options: what worker.ts runs with
    const all: ProverReply[] = [];
    const single = entry(1);
    const handle = proverWorker(ISOLATED, t, () => single, (r) => all.push(r));
    await handle({ id: 1, probe: true });
    await handle(mk(2, 33));
    expect(all[0]).toEqual({ id: 1, mode: 'single', reason: 'threads-off', threads: 1 });
    expect(headOf(all[1])).toEqual([1, 33, 0]);
    expect(all).toHaveLength(2); // no threaded notice either
    expect(t.load).not.toHaveBeenCalled();
    expect(t.dispose).not.toHaveBeenCalled();
    expect(await startThreaded(ISOLATED, t)).toBe('threads-off');
    expect(await chooseProver(ISOLATED, t, () => single)).toMatchObject({ mode: 'single', reason: 'threads-off' });
  });

  it('the deadlines are fixed numbers, and the page waits longer than the worker\'s two deadlines together', () => {
    expect(THREADED_LOAD_DEADLINE_MS).toBe(30_000);
    expect(THREADED_PROVE_DEADLINE_MS).toBe(120_000);
    expect(THREADED_PAGE_DEADLINE_MS).toBe(165_000);
    expect(THREADED_PAGE_DEADLINE_MS).toBeGreaterThan(THREADED_LOAD_DEADLINE_MS + THREADED_PROVE_DEADLINE_MS);
  });
});

describe('the choice', () => {
  it('a worker that is not cross-origin isolated proves single-thread and never touches the threaded build', async () => {
    for (const coi of [false, undefined]) {
      const t = threadedOf(entry(9));
      const single = vi.fn(() => entry(1));
      const c = await chooseProver({ ...ISOLATED, crossOriginIsolated: coi }, t, single, ON);
      expect(c).toMatchObject({ mode: 'single', reason: 'not-isolated', threads: 1 });
      expect(t.load).not.toHaveBeenCalled();
      expect(single).toHaveBeenCalledTimes(1);
    }
  });

  it('isolated without SharedArrayBuffer: single-thread, the threaded build untouched', async () => {
    const t = threadedOf(entry(9));
    const c = await chooseProver({ ...ISOLATED, hasSharedArrayBuffer: false }, t, () => entry(1), ON);
    expect(c).toMatchObject({ mode: 'single', reason: 'no-shared-array-buffer', threads: 1 });
    expect(t.load).not.toHaveBeenCalled();
  });

  it('the reasons come in order: isolation, SharedArrayBuffer, the switch, the build', async () => {
    const t = threadedOf(entry(9), false);
    const off = { ...ON, threadsEnabled: false };
    expect(await startThreaded({ ...ISOLATED, crossOriginIsolated: false, hasSharedArrayBuffer: false }, t, off)).toBe('not-isolated');
    expect(await startThreaded({ ...ISOLATED, hasSharedArrayBuffer: false }, t, off)).toBe('no-shared-array-buffer');
    expect(await startThreaded(ISOLATED, t, off)).toBe('threads-off');
    expect(await startThreaded(ISOLATED, t, ON)).toBe('threaded-unavailable');
    expect(t.load).not.toHaveBeenCalled();
  });

  it('isolated with SharedArrayBuffer but no threaded build shipped: single-thread, load never called', async () => {
    const t = threadedOf(entry(9), false);
    const c = await chooseProver(ISOLATED, t, () => entry(1), ON);
    expect(c).toMatchObject({ mode: 'single', reason: 'threaded-unavailable', threads: 1 });
    expect(t.load).not.toHaveBeenCalled();
  });

  it('the package ships the threaded build (A2): available, and with the shipped options an isolated worker never loads it', async () => {
    expect(threadedBuild.available).toBe(true);
    const load = vi.spyOn(threadedBuild, 'load');
    try {
      const c = await chooseProver(ISOLATED, threadedBuild, () => entry(1));
      expect(c).toMatchObject({ mode: 'single', reason: 'threads-off', threads: 1 });
      const hs = harness(ISOLATED, threadedBuild, entry(1), SHIPPED_OPTIONS);
      expect(await hs.probe(1)).toEqual({ id: 1, mode: 'single', reason: 'threads-off', threads: 1 });
      await hs.prove(2);
      expect(hs.notices()).toEqual([]);
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });

  it('a threaded build that fails to start: single-thread (threaded-init-failed), and it is disposed', async () => {
    const t = threadedOf(new Error('pool did not start'));
    const single = vi.fn(() => entry(1));
    const c = await chooseProver(ISOLATED, t, single, ON);
    expect(c).toMatchObject({ mode: 'single', reason: 'threaded-init-failed', threads: 1 });
    expect(t.load).toHaveBeenCalledTimes(1);
    expect(t.dispose).toHaveBeenCalledTimes(1);
    expect(single).toHaveBeenCalledTimes(1);
  });

  it('a threaded build whose load throws at once, not by a rejection: the same', async () => {
    const t: FakeThreaded = { available: true, load: vi.fn(() => { throw new Error('sync'); }), dispose: vi.fn() };
    expect(await startThreaded(ISOLATED, t, ON)).toBe('threaded-init-failed');
    expect(t.dispose).toHaveBeenCalledTimes(1);
  });

  it('a threaded build whose load never settles: single-thread after the load deadline (threaded-init-timeout), disposed', async () => {
    const t = threadedOf(never<ProverEntry>());
    const t0 = Date.now();
    const c = await chooseProver(ISOLATED, t, () => entry(1), FAST);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(30);
    expect(c).toMatchObject({ mode: 'single', reason: 'threaded-init-timeout', threads: 1 });
    expect(t.load).toHaveBeenCalledTimes(1);
    expect(t.dispose).toHaveBeenCalledTimes(1);
  });

  it('isolated, SharedArrayBuffer, the switch on, a threaded build that starts: threaded, on PROVER_THREAD_COUNT threads', async () => {
    const e = entry(9);
    const t = threadedOf(e);
    const single = vi.fn(() => entry(1));
    const c = await chooseProver(ISOLATED, t, single, ON);
    expect(c.mode).toBe('threaded');
    expect(c.reason).toBeNull();
    expect(c.threads).toBe(4);
    expect(c.entry).toBe(e);
    expect(t.load).toHaveBeenCalledWith(4);
    expect(t.dispose).not.toHaveBeenCalled();
    expect(single).not.toHaveBeenCalled();
  });
});

describe('the worker handler', () => {
  it('a probe answers the choice and transfers nothing; the choice is made once', async () => {
    const t = threadedOf(entry(9));
    const hs = harness(ISOLATED, t);
    expect(await hs.probe(1)).toEqual({ id: 1, mode: 'threaded', reason: null, threads: 4 });
    expect(hs.all[0]!.transfer).toEqual([]);
    await hs.prove(2);
    await hs.probe(3);
    expect(t.load).toHaveBeenCalledTimes(1);
    expect(hs.single).toHaveBeenCalledTimes(1); // the verifier of the threaded proof, never a single-thread proof
  });

  it('single-thread: the proof comes back with its buffer transferred and the witness zeroed; no notice, no verifier', async () => {
    const s = entry(1);
    const hs = harness({ ...ISOLATED, crossOriginIsolated: false }, threadedOf(entry(9)), s);
    const witness = await hs.prove(5, 42);
    const { reply, transfer } = hs.all[0]!;
    expect(reply.id).toBe(5);
    expect(headOf(reply)).toEqual([1, 42, 0]);
    expect(transfer).toEqual([(reply as { proof: Uint8Array }).proof.buffer]);
    expect([...witness]).toEqual([0, 0, 0, 0]);
    expect(await hs.probe(6)).toEqual({ id: 6, mode: 'single', reason: 'not-isolated', threads: 1 });
    expect(hs.notices()).toEqual([]);
    expect(s.verified).toHaveLength(0);
  });

  it('a refused request answers its error and still zeroes the witness', async () => {
    const hs = harness({ ...ISOLATED, crossOriginIsolated: false }, threadedOf(entry(9)), entry(1, 'witness refused'));
    const witness = await hs.prove(8);
    expect(hs.all[0]!.reply).toEqual({ id: 8, error: 'witness refused' });
    expect(hs.all[0]!.transfer).toEqual([]);
    expect([...witness]).toEqual([0, 0, 0, 0]);
  });

  it('threaded: a notice first, the threaded entry proves, the single-thread verifier checks the proof and never proves', async () => {
    const e = entry(9);
    const s = entry(1);
    const t = threadedOf(e);
    const hs = harness(ISOLATED, t, s);
    const witness = await hs.prove(1, 11);
    expect(hs.all[0]!.reply).toEqual({ id: 1, threaded: true });
    expect(hs.all[0]!.transfer).toEqual([]);
    expect(hs.all).toHaveLength(2);
    expect(headOf(hs.all[1]!.reply)).toEqual([9, 11, 0]);
    expect(e.calls).toHaveLength(1);
    expect(e.calls[0]![0]).toBe(11);
    expect([...witness]).toEqual([0, 0, 0, 0]);
    expect(s.calls).toHaveLength(0);
    expect(s.verified).toHaveLength(1);
    expect([...s.verified[0]!.subarray(0, 2)]).toEqual([9, 11]);
    expect(t.dispose).not.toHaveBeenCalled();
  });

  it('the notice comes before the threaded build is loaded', async () => {
    const order: string[] = [];
    const t: FakeThreaded = { available: true, load: vi.fn(async () => { order.push('load'); return entry(9); }), dispose: vi.fn() };
    const handle = proverWorker(ISOLATED, t, () => entry(1), (r) => order.push('threaded' in r ? 'notice' : 'answer'), ON);
    await handle(mk(1));
    expect(order).toEqual(['notice', 'load', 'answer']);
  });

  it('a threaded proof that throws is made by the single-thread blob, which then proves every later request; disposed once', async () => {
    const bad = entry(9, 'rayon worker died');
    const good = entry(1);
    const t = threadedOf(bad);
    const hs = harness(ISOLATED, t, good);
    await hs.prove(1, 21);
    expect(headOf(hs.answers()[0]!.reply)).toEqual([1, 21, 0]);
    // the single-thread blob saw the request's witness before it was zeroed
    expect(good.calls[0]![0]).toBe(21);
    expect(t.dispose).toHaveBeenCalledTimes(1);
    expect(await hs.probe(2)).toEqual({ id: 2, mode: 'single', reason: 'threaded-prove-failed', threads: 1 });
    await hs.prove(3, 23);
    expect(headOf(hs.answers().at(-1)!.reply)).toEqual([1, 23, 0]);
    expect(bad.calls).toHaveLength(1);
    expect(good.calls).toHaveLength(2);
    expect(hs.single).toHaveBeenCalledTimes(1);
    expect(hs.notices()).toEqual([1]); // the later request is not announced as threaded
    expect(t.dispose).toHaveBeenCalledTimes(1);
    expect(t.load).toHaveBeenCalledTimes(1);
  });

  it('a request both builds refuse answers the threaded error and keeps the threaded build, undisposed', async () => {
    const te = entry(9, 'threaded: witness refused');
    const s = entry(1, 'single: witness refused');
    const t = threadedOf(te);
    const hs = harness(ISOLATED, t, s);
    const witness = await hs.prove(1);
    expect(hs.answers()[0]!.reply).toEqual({ id: 1, error: 'threaded: witness refused' });
    expect([...witness]).toEqual([0, 0, 0, 0]);
    expect(await hs.probe(2)).toEqual({ id: 2, mode: 'threaded', reason: null, threads: 4 });
    await hs.prove(3);
    expect(te.calls).toHaveLength(2);
    expect(t.dispose).not.toHaveBeenCalled();
  });

  it('a single-thread blob that fails to load answers an error, and the next request loads it again', async () => {
    let n = 0;
    const replies: ProverReply[] = [];
    const handle = proverWorker({ ...ISOLATED, crossOriginIsolated: false }, threadedOf(entry(9)), () => {
      n++;
      if (n === 1) throw new Error('CompileError: wasm');
      return entry(1);
    }, (r) => replies.push(r), ON);
    await handle(mk(1, 5));
    await handle(mk(2, 5));
    expect(replies[0]).toEqual({ id: 1, error: 'CompileError: wasm' });
    expect(replies[1]!.id).toBe(2);
    expect(headOf(replies[1])).toEqual([1, 5, 0]);
    expect(n).toBe(2);
  });

  it('requests run one at a time, in arrival order, even when the threaded entry answers asynchronously', async () => {
    const order: string[] = [];
    const gates: (() => void)[] = [];
    const slow: ProverEntry = {
      vjs_prove(witness) {
        const id = witness[0]!;
        order.push(`start ${id}`);
        return new Promise((ok) => gates.push(() => { order.push(`end ${id}`); ok(proofOf(9, id)); }));
      },
    };
    const replies: ProverReply[] = [];
    const handle = proverWorker(ISOLATED, threadedOf(slow), () => entry(1), (r) => { if (!('threaded' in r)) replies.push(r); }, ON);
    const a = handle(mk(1, 1));
    const b = handle(mk(2, 2));
    for (let i = 0; i < 50 && gates.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['start 1']);
    gates.shift()!();
    for (let i = 0; i < 50 && gates.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['start 1', 'end 1', 'start 2']);
    gates.shift()!();
    await Promise.all([a, b]);
    expect(replies.map((r) => r.id)).toEqual([1, 2]);
  });
});

describe('a proof never leaves as a view into a wasm memory', () => {
  /** the reply as the worker's postMessage would take it: structuredClone throws DataCloneError on a shared buffer in the transfer list */
  const sent = (x: { reply: ProverReply; transfer: Transferable[] }) => structuredClone(x.reply, { transfer: x.transfer }) as { proof: Uint8Array };

  it('a view into a larger plain memory is copied before it is transferred', async () => {
    const memory = new Uint8Array(PROOF_BYTES_V61 + 64).fill(0);
    memory[8] = 9;
    const view: ProverEntry = { vjs_prove: () => memory.subarray(8, 8 + PROOF_BYTES_V61) };
    const hs = harness(ISOLATED, threadedOf(view));
    await hs.prove(1);
    const x = hs.answers()[0]!;
    const proof = (x.reply as { proof: Uint8Array }).proof;
    expect(proof[0]).toBe(9);
    expect(proof.buffer).not.toBe(memory.buffer);
    expect(proof.byteOffset).toBe(0);
    expect(proof.buffer.byteLength).toBe(PROOF_BYTES_V61);
    expect(x.transfer).toEqual([proof.buffer]);
    expect(memory.byteLength).toBe(PROOF_BYTES_V61 + 64);
    expect(sent(x).proof[0]).toBe(9);
  });

  it('a proof that is a whole SharedArrayBuffer is copied to a plain ArrayBuffer: the reply can be transferred', async () => {
    const shared = new Uint8Array(new SharedArrayBuffer(PROOF_BYTES_V61));
    shared[0] = 9;
    const s = entry(1);
    const hs = harness(ISOLATED, threadedOf({ vjs_prove: () => shared }), s);
    await hs.prove(1);
    const x = hs.answers()[0]!;
    const proof = (x.reply as { proof: Uint8Array }).proof;
    expect(proof.buffer).toBeInstanceOf(ArrayBuffer);
    expect(proof.buffer).not.toBe(shared.buffer);
    expect(x.transfer).toEqual([proof.buffer]);
    expect(sent(x).proof[0]).toBe(9);
    // the verifier got a private copy too: the glue cannot be handed a shared view
    expect(s.verified[0]!.buffer).toBeInstanceOf(ArrayBuffer);
    expect(s.calls).toHaveLength(0);
  });

  it('a proof that is a part of a SharedArrayBuffer (a wasm shared memory) is copied too', async () => {
    const memory = new Uint8Array(new SharedArrayBuffer(PROOF_BYTES_V61 + 16));
    memory[16] = 9;
    const hs = harness(ISOLATED, threadedOf({ vjs_prove: () => memory.subarray(16) }));
    await hs.prove(1);
    const x = hs.answers()[0]!;
    const proof = (x.reply as { proof: Uint8Array }).proof;
    expect(proof.buffer).toBeInstanceOf(ArrayBuffer);
    expect(proof.buffer.byteLength).toBe(PROOF_BYTES_V61);
    expect(sent(x).proof[0]).toBe(9);
  });
});

describe('no request can stall the queue', () => {
  it('a probe while the single-thread blob fails to load answers an error, and the next request is proved', async () => {
    let n = 0;
    const replies: ProverReply[] = [];
    const handle = proverWorker({ ...ISOLATED, crossOriginIsolated: false }, threadedOf(entry(9)), () => {
      n++;
      if (n === 1) throw new Error('CompileError: wasm');
      return entry(1);
    }, (r) => replies.push(r), ON);
    await handle({ id: 1, probe: true });
    await handle(mk(2, 6));
    await handle({ id: 3, probe: true });
    expect(replies[0]).toEqual({ id: 1, error: 'CompileError: wasm' });
    expect(headOf(replies[1])).toEqual([1, 6, 0]);
    expect(replies[2]).toEqual({ id: 3, mode: 'single', reason: 'not-isolated', threads: 1 });
  });

  it('a malformed message answers an error and the next request is proved', async () => {
    const hs = harness({ ...ISOLATED, crossOriginIsolated: false }, threadedOf(entry(9)));
    const bad: unknown[] = [
      { id: 1 },
      { id: 2, witness: [1, 2], statement: new Uint8Array(1), deployment: new Uint8Array(1), submitter: new Uint8Array(1) },
      { id: 3, witness: new Uint8Array([9]), statement: 'x', deployment: new Uint8Array(1), submitter: new Uint8Array(1) },
      null,
      'text',
      7,
    ];
    for (const m of bad) await hs.handle(m as never);
    expect(hs.all.slice(0, 3).map((x) => x.reply)).toEqual([
      { id: 1, error: 'malformed prover request' },
      { id: 2, error: 'malformed prover request' },
      { id: 3, error: 'malformed prover request' },
    ]);
    expect(hs.all).toHaveLength(6);
    for (const x of hs.all) expect(x.reply).toMatchObject({ error: 'malformed prover request' });
    // a witness that came in a malformed request is zeroed like any other
    expect([...(bad[2] as { witness: Uint8Array }).witness]).toEqual([0]);
    await hs.prove(8, 44);
    expect(headOf(hs.all.at(-1)!.reply)).toEqual([1, 44, 0]);
  });

  it('a reply that cannot be posted does not stop the next request', async () => {
    const replies: ProverReply[] = [];
    let n = 0;
    const handle = proverWorker({ ...ISOLATED, crossOriginIsolated: false }, threadedOf(entry(9)), () => entry(1), (r) => {
      n++;
      if (n <= 2) throw new Error('DataCloneError');
      replies.push(r);
    }, ON);
    const first = mk(1);
    await handle(first); // the proof reply throws, then the error reply throws
    expect([...first.witness]).toEqual([0, 0, 0, 0]);
    await handle(mk(2, 3));
    expect(replies).toHaveLength(1);
    expect(headOf(replies[0])).toEqual([1, 3, 0]);
  });

  it('a request whose end throws after its answer (a witness that cannot be zeroed) does not stop the next request', async () => {
    const hs = harness({ ...ISOLATED, crossOriginIsolated: false }, threadedOf(entry(9)));
    const msg = mk(1, 4);
    Object.defineProperty(msg.witness, 'fill', { value: () => { throw new TypeError('detached'); } });
    await hs.handle(msg); // resolves: the queue swallowed the throw of the finally block
    expect(headOf(hs.all[0]!.reply)).toEqual([1, 4, 0]);
    await hs.prove(2, 5);
    expect(hs.all).toHaveLength(2);
    expect(headOf(hs.all[1]!.reply)).toEqual([1, 5, 0]);
  });

  it('a threaded load that never settles: the request is proved single-thread after the deadline, load is not called again', async () => {
    const t = threadedOf(never<ProverEntry>());
    const s = entry(1);
    const hs = harness(ISOLATED, t, s, FAST);
    await hs.prove(1, 51);
    expect(headOf(hs.answers()[0]!.reply)).toEqual([1, 51, 0]);
    expect(await hs.probe(2)).toEqual({ id: 2, mode: 'single', reason: 'threaded-init-timeout', threads: 1 });
    await hs.prove(3, 53);
    expect(headOf(hs.answers().at(-1)!.reply)).toEqual([1, 53, 0]);
    expect(t.load).toHaveBeenCalledTimes(1);
    expect(t.dispose).toHaveBeenCalledTimes(1);
    expect(hs.notices()).toEqual([1]);
  });

  it('a threaded proof that never settles: proved single-thread after the deadline, the threaded build dropped and disposed', async () => {
    const stuck: ProverEntry & { n: number } = { n: 0, vjs_prove() { this.n++; return never<Uint8Array>(); } };
    const t = threadedOf(stuck);
    const s = entry(1);
    const hs = harness(ISOLATED, t, s, FAST);
    const t0 = Date.now();
    const witness = await hs.prove(1, 61);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(30);
    expect(headOf(hs.answers()[0]!.reply)).toEqual([1, 61, 0]);
    expect([...witness]).toEqual([0, 0, 0, 0]);
    expect(t.dispose).toHaveBeenCalledTimes(1);
    expect(await hs.probe(2)).toEqual({ id: 2, mode: 'single', reason: 'threaded-prove-timeout', threads: 1 });
    await hs.prove(3, 63);
    expect(stuck.n).toBe(1);
    expect(s.calls).toHaveLength(2);
    expect(t.dispose).toHaveBeenCalledTimes(1);
  });

  it('a threaded proof that never settles, on a request the single-thread blob refuses: the error is answered and the pool is dropped all the same', async () => {
    const t = threadedOf({ vjs_prove: () => never<Uint8Array>() });
    const hs = harness(ISOLATED, t, entry(1, 'single: witness refused'), FAST);
    await hs.prove(1);
    expect(hs.answers()[0]!.reply).toEqual({ id: 1, error: 'single: witness refused' });
    expect(t.dispose).toHaveBeenCalledTimes(1);
    await hs.handle({ id: 2, probe: true });
    expect(hs.answers()[1]!.reply).toMatchObject({ mode: 'single', reason: 'threaded-prove-timeout' });
  });

  it('a threaded load that fails, then a single-thread blob that fails once: load is still called once, dispose once', async () => {
    const t = threadedOf(new Error('pool did not start'));
    let n = 0;
    const replies: ProverReply[] = [];
    const handle = proverWorker(ISOLATED, t, () => {
      n++;
      if (n === 1) throw new Error('CompileError: wasm');
      return entry(1);
    }, (r) => { if (!('threaded' in r)) replies.push(r); }, ON);
    await handle(mk(1));
    await handle(mk(2, 9));
    await handle({ id: 3, probe: true });
    expect(replies[0]).toEqual({ id: 1, error: 'CompileError: wasm' });
    expect(headOf(replies[1])).toEqual([1, 9, 0]);
    expect(replies[2]).toEqual({ id: 3, mode: 'single', reason: 'threaded-init-failed', threads: 1 });
    expect(t.load).toHaveBeenCalledTimes(1);
    expect(t.dispose).toHaveBeenCalledTimes(1);
  });

  it('a dispose that throws or rejects changes nothing', async () => {
    for (const dispose of [() => { throw new Error('dispose'); }, () => Promise.reject(new Error('dispose'))]) {
      const t: FakeThreaded = { available: true, load: vi.fn(async () => entry(9, 'trap')), dispose: vi.fn(dispose) };
      const hs = harness(ISOLATED, t);
      await hs.prove(1, 71);
      expect(headOf(hs.answers()[0]!.reply)).toEqual([1, 71, 0]);
      expect(t.dispose).toHaveBeenCalledTimes(1);
      await hs.prove(2, 72);
      expect(headOf(hs.answers()[1]!.reply)).toEqual([1, 72, 0]);
    }
  });
});

describe('no threaded proof leaves the worker unchecked', () => {
  const cases: [string, () => unknown][] = [
    ['a proof the single-thread verifier refuses', () => proofOf(9, 0, true)],
    ['a proof one byte short', () => new Uint8Array(PROOF_BYTES_V61 - 1)],
    ['a proof one byte long', () => new Uint8Array(PROOF_BYTES_V61 + 1)],
    ['an empty proof', () => new Uint8Array(0)],
    ['something that is not bytes', () => 'proof'],
    ['nothing', () => undefined],
  ];
  for (const [name, make] of cases) {
    it(`${name}: the single-thread blob makes the proof, the threaded build is dropped and disposed`, async () => {
      const t = threadedOf({ vjs_prove: () => make() as Uint8Array });
      const s = entry(1);
      const hs = harness(ISOLATED, t, s);
      const witness = await hs.prove(1, 81);
      expect(hs.answers()).toHaveLength(1);
      expect(headOf(hs.answers()[0]!.reply)).toEqual([1, 81, 0]);
      expect(s.calls[0]![0]).toBe(81);
      expect([...witness]).toEqual([0, 0, 0, 0]);
      expect(t.dispose).toHaveBeenCalledTimes(1);
      expect(await hs.probe(2)).toEqual({ id: 2, mode: 'single', reason: 'threaded-proof-rejected', threads: 1 });
    });
  }

  it('the bytes checked are the bytes handed over: a shared memory that changes after the check changes nothing', async () => {
    const memory = new Uint8Array(new SharedArrayBuffer(PROOF_BYTES_V61 + 16));
    memory[16] = 9;
    const s = entry(1);
    const check = s.vjs_verify.bind(s);
    // a pool thread still writing: the memory the proof was a view of changes as soon as the proof is checked
    s.vjs_verify = (...a) => { const ok = check(...a); memory.fill(0xee); return ok; };
    const hs = harness(ISOLATED, threadedOf({ vjs_prove: () => memory.subarray(16) }), s);
    await hs.prove(1);
    const proof = (hs.answers()[0]!.reply as { proof: Uint8Array }).proof;
    expect(s.verified).toHaveLength(1);
    // compared as a boolean: a failure must not print two proofs of 230,144 bytes
    expect(proof === s.verified[0]).toBe(true);
    expect([...proof.subarray(0, 3)]).toEqual([9, 0, 0]);
    expect(s.calls).toHaveLength(0);
  });

  it('a refused threaded proof on a request the single-thread blob refuses: the error is answered, never the proof', async () => {
    const t = threadedOf({ vjs_prove: () => proofOf(9, 0, true) });
    const hs = harness(ISOLATED, t, entry(1, 'single: witness refused'));
    await hs.prove(1);
    expect(hs.answers()).toHaveLength(1);
    expect(hs.answers()[0]!.reply).toEqual({ id: 1, error: 'single: witness refused' });
    expect(t.dispose).not.toHaveBeenCalled();
  });

  it('a verifier that cannot run (the single-thread blob does not load): the error is answered, never the unchecked proof', async () => {
    const t = threadedOf(entry(9));
    const replies: ProverReply[] = [];
    const handle = proverWorker(ISOLATED, t, () => { throw new Error('CompileError: wasm'); }, (r) => { if (!('threaded' in r)) replies.push(r); }, ON);
    await handle(mk(1));
    expect(replies).toEqual([{ id: 1, error: 'CompileError: wasm' }]);
  });
});

describe('the page\'s order to prove single-thread', () => {
  it('on a fresh worker: the threaded build is never loaded and never announced', async () => {
    const t = threadedOf(entry(9));
    const hs = harness(ISOLATED, t);
    await hs.handle({ ...mk(1, 91), single: true });
    expect(hs.all).toHaveLength(1);
    expect(headOf(hs.all[0]!.reply)).toEqual([1, 91, 0]);
    expect(await hs.probe(2)).toEqual({ id: 2, mode: 'single', reason: 'page-forced-single', threads: 1 });
    await hs.prove(3);
    expect(t.load).not.toHaveBeenCalled();
    expect(t.dispose).not.toHaveBeenCalled();
    expect(hs.notices()).toEqual([]);
  });

  it('on a worker whose threaded build is loaded: it is dropped and disposed once', async () => {
    const e = entry(9);
    const t = threadedOf(e);
    const hs = harness(ISOLATED, t);
    await hs.prove(1);
    await hs.handle({ id: 2, probe: true, single: true });
    expect(hs.answers()[1]!.reply).toEqual({ id: 2, mode: 'single', reason: 'page-forced-single', threads: 1 });
    await hs.handle({ ...mk(3, 93), single: true });
    expect(headOf(hs.answers()[2]!.reply)).toEqual([1, 93, 0]);
    expect(e.calls).toHaveLength(1);
    expect(t.dispose).toHaveBeenCalledTimes(1);
  });

  it('on a worker that already left the threaded build: the first reason stays, nothing is disposed twice', async () => {
    const t = threadedOf(new Error('pool did not start'));
    const hs = harness(ISOLATED, t);
    await hs.prove(1);
    await hs.handle({ id: 2, probe: true, single: true });
    expect(hs.answers()[1]!.reply).toMatchObject({ reason: 'threaded-init-failed' });
    expect(t.dispose).toHaveBeenCalledTimes(1);
  });
});

/** A pool worker of the threaded build on a Node worker thread (in a browser: webSpawn's Blob URL worker). */
function nodeSpawn(source: string): MtPoolWorker {
  const t = new Worker(source, { eval: true });
  return {
    post: (m) => t.postMessage(m),
    onMessage: (h) => t.on('message', h),
    onError: (h) => t.on('error', h),
    terminate: () => t.terminate(),
  };
}

describe('with the real v2 blobs', () => {
  it('the handler proves a payment witness single-thread, through a threaded entry and with the shipped threaded build; a tampered threaded proof is refused and proved again', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [1_000_000_000n]);
    const ctx = builder(wal);
    const plan = planVjs(notes, { kind: 'exit', recipient: new Uint8Array(32).fill(3), amount: 100_000_000n }, P, 'p');
    const a = await buildAttempt(ctx, plan, rootCtx(tree));
    const pub = encodeStatement(a.statement);
    let tampered = 0;
    const tamper: ProverEntry = {
      vjs_prove(...args) {
        const p = w.vjs_prove(...args);
        p[p.length >> 1] ^= 1;
        tampered++;
        return p;
      },
    };
    // the shipped threaded build (../src/prover/threaded.ts: the blob's twin and its glue, imported by `load`)
    const shipped = shippedThreadedBuild(nodeSpawn);
    for (const [env, threaded, mode, after] of [
      [{ ...ISOLATED, crossOriginIsolated: false }, threadedBuild, 'single', 'not-isolated'],
      // the shipped threaded build on PROVER_THREAD_COUNT threads, its pool workers on Node threads
      [ISOLATED, shipped, 'threaded', null],
      // the same blob standing in for a threaded build: the plumbing a threaded build goes through
      [ISOLATED, { available: true, load: async () => w, dispose: () => {} }, 'threaded', null],
      // a threaded build whose proof has one bit wrong
      [ISOLATED, { available: true, load: async () => tamper, dispose: () => {} }, 'threaded', 'threaded-proof-rejected'],
    ] as const) {
      const replies: ProverReply[] = [];
      const handle = proverWorker(env, threaded, () => w, (r) => { if (!('threaded' in r)) replies.push(r); }, ON);
      await handle({ id: 1, probe: true });
      expect(replies[0]).toMatchObject({ mode, threads: mode === 'threaded' ? 4 : 1 });
      const witness = a.witness.slice();
      await handle({ id: 2, witness, statement: pub, deployment: ctx.deployment, submitter: ctx.submitter });
      const proof = (replies[1] as { proof: Uint8Array }).proof;
      expect(proof.length).toBe(PROOF_BYTES_V61);
      const t0 = performance.now();
      expect(w.vjs_verify(proof, pub, ctx.deployment, ctx.submitter, PROFILE_V61)).toBe(true);
      // the cost of the guard on a threaded proof: one verification by the single-thread blob (native Node wasm, this PC)
      console.log(`[proverRuntime] vjs_verify of one proof (${mode}): ${(performance.now() - t0).toFixed(1)} ms`);
      expect(witness.every((b) => b === 0)).toBe(true);
      await handle({ id: 3, probe: true });
      expect(replies[2]).toMatchObject({ reason: after });
    }
    expect(tampered).toBe(1);
    await shipped.dispose();
  }, 900_000);
});
