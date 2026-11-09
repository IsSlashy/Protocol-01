/**
 * The prover worker's runtime (D22, run2 lane threads): the threaded build only when the worker is cross-origin
 * isolated, has SharedArrayBuffer and the threaded build loads; the single-thread blob otherwise, and after a threaded
 * proof that the single-thread blob makes where the threaded one threw. The thread count is the device's, clamped,
 * never the witness's. The witness is zeroed after every request. The last block proves with the real blob.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  chooseProver, envOf, MAX_PROVER_THREADS, proverThreads, proverWorker,
  type ProverEntry, type ProverReply, type ThreadedBuild, type WorkerEnv,
} from '../src/prover/runtime.js';
import { threadedBuild } from '../src/prover/threaded.js';
import { buildAttempt, encodeStatement, planVjs } from '../src/vjs.js';
import { DEFAULT_POOL_PARAMS as P, PROFILE_V61, PROOF_BYTES_V61 } from '../src/constants.js';
import { builder, makeTree, makeWallet, rootCtx, w } from './fixture.js';

const ISOLATED: WorkerEnv = { crossOriginIsolated: true, hasSharedArrayBuffer: true, hardwareConcurrency: 6 };

function entry(tag: number, fail?: string): ProverEntry & { calls: Uint8Array[] } {
  const calls: Uint8Array[] = [];
  return {
    calls,
    vjs_prove(witness, _pub, _dep, _sub, profile) {
      calls.push(witness.slice());
      expect(profile).toBe(PROFILE_V61);
      if (fail) throw new Error(fail);
      return new Uint8Array([tag, witness[0]!]);
    },
  };
}

function threadedOf(e: ProverEntry | Error, available = true): ThreadedBuild & { load: ReturnType<typeof vi.fn> } {
  return { available, load: vi.fn(async () => { if (e instanceof Error) throw e; return e; }) };
}

function harness(env: WorkerEnv, threaded: ThreadedBuild, singleEntry: ProverEntry = entry(1)) {
  const replies: { reply: ProverReply; transfer: Transferable[] }[] = [];
  const single = vi.fn(() => singleEntry);
  const handle = proverWorker(env, threaded, single, (reply, transfer) => replies.push({ reply, transfer }));
  const prove = async (id: number, first = 7) => {
    const witness = new Uint8Array([first, 2, 3, 4]);
    await handle({ id, witness, statement: new Uint8Array(1), deployment: new Uint8Array(32), submitter: new Uint8Array(32) });
    return witness;
  };
  const probe = async (id: number) => { await handle({ id, probe: true }); return replies.at(-1)!.reply; };
  return { replies, single, handle, prove, probe };
}

describe('thread count', () => {
  it('is the device\'s logical processors, at least 1 and at most MAX_PROVER_THREADS', () => {
    expect(MAX_PROVER_THREADS).toBe(8);
    expect(proverThreads(undefined)).toBe(1);
    expect(proverThreads(0)).toBe(1);
    expect(proverThreads(-4)).toBe(1);
    expect(proverThreads(Number.NaN)).toBe(1);
    expect(proverThreads(Number.POSITIVE_INFINITY)).toBe(1);
    expect(proverThreads(1)).toBe(1);
    expect(proverThreads(4.9)).toBe(4);
    expect(proverThreads(7)).toBe(7);
    expect(proverThreads(8)).toBe(8);
    expect(proverThreads(9)).toBe(8);
    expect(proverThreads(32)).toBe(8);
  });
});

describe('the environment', () => {
  it('reads isolation, SharedArrayBuffer (a constructor, nothing else) and the core count from a worker global', () => {
    expect(envOf({ crossOriginIsolated: true, SharedArrayBuffer, navigator: { hardwareConcurrency: 12 } }))
      .toEqual({ crossOriginIsolated: true, hasSharedArrayBuffer: true, hardwareConcurrency: 12 });
    expect(envOf({ crossOriginIsolated: false })).toEqual({ crossOriginIsolated: false, hasSharedArrayBuffer: false, hardwareConcurrency: undefined });
    expect(envOf({ SharedArrayBuffer: {} }).hasSharedArrayBuffer).toBe(false);
    expect(envOf({ SharedArrayBuffer: undefined }).hasSharedArrayBuffer).toBe(false);
    expect(envOf({}).crossOriginIsolated).toBeUndefined();
  });
});

describe('the choice', () => {
  it('a worker that is not cross-origin isolated proves single-thread and never touches the threaded build', async () => {
    for (const coi of [false, undefined]) {
      const t = threadedOf(entry(9));
      const single = vi.fn(() => entry(1));
      const c = await chooseProver({ ...ISOLATED, crossOriginIsolated: coi }, t, single);
      expect(c).toMatchObject({ mode: 'single', reason: 'not-isolated', threads: 1 });
      expect(t.load).not.toHaveBeenCalled();
      expect(single).toHaveBeenCalledTimes(1);
    }
  });

  it('isolated without SharedArrayBuffer: single-thread, the threaded build untouched', async () => {
    const t = threadedOf(entry(9));
    const c = await chooseProver({ ...ISOLATED, hasSharedArrayBuffer: false }, t, () => entry(1));
    expect(c).toMatchObject({ mode: 'single', reason: 'no-shared-array-buffer', threads: 1 });
    expect(t.load).not.toHaveBeenCalled();
  });

  it('isolated with SharedArrayBuffer but no threaded build shipped: single-thread, load never called', async () => {
    const t = threadedOf(entry(9), false);
    const c = await chooseProver(ISOLATED, t, () => entry(1));
    expect(c).toMatchObject({ mode: 'single', reason: 'threaded-unavailable', threads: 1 });
    expect(t.load).not.toHaveBeenCalled();
  });

  it('the package ships no threaded build yet: an isolated worker proves single-thread (threaded-unavailable)', async () => {
    expect(threadedBuild.available).toBe(false);
    await expect(threadedBuild.load(4)).rejects.toThrow();
    const c = await chooseProver(ISOLATED, threadedBuild, () => entry(1));
    expect(c).toMatchObject({ mode: 'single', reason: 'threaded-unavailable', threads: 1 });
  });

  it('a threaded build that fails to start: single-thread (threaded-init-failed)', async () => {
    const t = threadedOf(new Error('pool did not start'));
    const single = vi.fn(() => entry(1));
    const c = await chooseProver(ISOLATED, t, single);
    expect(c).toMatchObject({ mode: 'single', reason: 'threaded-init-failed', threads: 1 });
    expect(t.load).toHaveBeenCalledTimes(1);
    expect(single).toHaveBeenCalledTimes(1);
  });

  it('isolated, SharedArrayBuffer, a threaded build that starts: threaded, with the device\'s clamped thread count', async () => {
    const e = entry(9);
    const t = threadedOf(e);
    const single = vi.fn(() => entry(1));
    const c = await chooseProver({ ...ISOLATED, hardwareConcurrency: 24 }, t, single);
    expect(c.mode).toBe('threaded');
    expect(c.reason).toBeNull();
    expect(c.threads).toBe(8);
    expect(c.entry).toBe(e);
    expect(t.load).toHaveBeenCalledWith(8);
    expect(single).not.toHaveBeenCalled();
  });
});

describe('the worker handler', () => {
  it('a probe answers the choice and transfers nothing; the choice is made once', async () => {
    const t = threadedOf(entry(9));
    const hs = harness({ ...ISOLATED, hardwareConcurrency: 3 }, t);
    expect(await hs.probe(1)).toEqual({ id: 1, mode: 'threaded', reason: null, threads: 3 });
    expect(hs.replies[0]!.transfer).toEqual([]);
    await hs.prove(2);
    await hs.probe(3);
    expect(t.load).toHaveBeenCalledTimes(1);
    expect(hs.single).not.toHaveBeenCalled();
  });

  it('single-thread: the proof comes back with its buffer transferred and the witness zeroed', async () => {
    const hs = harness({ ...ISOLATED, crossOriginIsolated: false }, threadedOf(entry(9)));
    const witness = await hs.prove(5, 42);
    const { reply, transfer } = hs.replies[0]!;
    expect(reply).toEqual({ id: 5, proof: new Uint8Array([1, 42]) });
    expect(transfer).toEqual([(reply as { proof: Uint8Array }).proof.buffer]);
    expect([...witness]).toEqual([0, 0, 0, 0]);
    expect(await hs.probe(6)).toEqual({ id: 6, mode: 'single', reason: 'not-isolated', threads: 1 });
  });

  it('a refused request answers its error and still zeroes the witness', async () => {
    const hs = harness({ ...ISOLATED, crossOriginIsolated: false }, threadedOf(entry(9)), entry(1, 'witness refused'));
    const witness = await hs.prove(8);
    expect(hs.replies[0]!.reply).toEqual({ id: 8, error: 'witness refused' });
    expect(hs.replies[0]!.transfer).toEqual([]);
    expect([...witness]).toEqual([0, 0, 0, 0]);
  });

  it('threaded: the threaded entry proves and the single-thread blob is never loaded', async () => {
    const e = entry(9);
    const hs = harness(ISOLATED, threadedOf(e));
    const witness = await hs.prove(1, 11);
    expect(hs.replies[0]!.reply).toEqual({ id: 1, proof: new Uint8Array([9, 11]) });
    expect(e.calls).toHaveLength(1);
    expect(e.calls[0]![0]).toBe(11);
    expect([...witness]).toEqual([0, 0, 0, 0]);
    expect(hs.single).not.toHaveBeenCalled();
  });

  it('a threaded proof that throws is made by the single-thread blob, which then proves every later request', async () => {
    const bad = entry(9, 'rayon worker died');
    const good = entry(1);
    const hs = harness(ISOLATED, threadedOf(bad), good);
    await hs.prove(1, 21);
    expect(hs.replies[0]!.reply).toEqual({ id: 1, proof: new Uint8Array([1, 21]) });
    // the single-thread blob saw the request's witness before it was zeroed
    expect(good.calls[0]![0]).toBe(21);
    expect(await hs.probe(2)).toEqual({ id: 2, mode: 'single', reason: 'threaded-prove-failed', threads: 1 });
    await hs.prove(3, 23);
    expect(hs.replies.at(-1)!.reply).toEqual({ id: 3, proof: new Uint8Array([1, 23]) });
    expect(bad.calls).toHaveLength(1);
    expect(good.calls).toHaveLength(2);
    expect(hs.single).toHaveBeenCalledTimes(1);
  });

  it('a request both builds refuse answers the threaded error and keeps the threaded build', async () => {
    const t = entry(9, 'threaded: witness refused');
    const s = entry(1, 'single: witness refused');
    const hs = harness(ISOLATED, threadedOf(t), s);
    const witness = await hs.prove(1);
    expect(hs.replies[0]!.reply).toEqual({ id: 1, error: 'threaded: witness refused' });
    expect([...witness]).toEqual([0, 0, 0, 0]);
    expect(await hs.probe(2)).toEqual({ id: 2, mode: 'threaded', reason: null, threads: 6 });
    await hs.prove(3);
    expect(t.calls).toHaveLength(2);
  });

  it('a single-thread blob that fails to load answers an error, and the next request loads it again', async () => {
    let n = 0;
    const replies: ProverReply[] = [];
    const handle = proverWorker({ ...ISOLATED, crossOriginIsolated: false }, threadedOf(entry(9)), () => {
      n++;
      if (n === 1) throw new Error('CompileError: wasm');
      return entry(1);
    }, (r) => replies.push(r));
    const mk = (id: number) => ({ id, witness: new Uint8Array([5]), statement: new Uint8Array(1), deployment: new Uint8Array(1), submitter: new Uint8Array(1) });
    await handle(mk(1));
    await handle(mk(2));
    expect(replies).toEqual([{ id: 1, error: 'CompileError: wasm' }, { id: 2, proof: new Uint8Array([1, 5]) }]);
    expect(n).toBe(2);
  });

  it('requests run one at a time, in arrival order, even when the threaded entry answers asynchronously', async () => {
    const order: string[] = [];
    const gates: (() => void)[] = [];
    const slow: ProverEntry = {
      vjs_prove(witness) {
        const id = witness[0]!;
        order.push(`start ${id}`);
        return new Promise((ok) => gates.push(() => { order.push(`end ${id}`); ok(new Uint8Array([id])); }));
      },
    };
    const replies: ProverReply[] = [];
    const handle = proverWorker(ISOLATED, threadedOf(slow), () => entry(1), (r) => replies.push(r));
    const mk = (id: number) => ({ id, witness: new Uint8Array([id]), statement: new Uint8Array(1), deployment: new Uint8Array(1), submitter: new Uint8Array(1) });
    const a = handle(mk(1));
    const b = handle(mk(2));
    for (let i = 0; i < 20 && gates.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['start 1']);
    gates.shift()!();
    for (let i = 0; i < 20 && gates.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual(['start 1', 'end 1', 'start 2']);
    gates.shift()!();
    await Promise.all([a, b]);
    expect(replies.map((r) => r.id)).toEqual([1, 2]);
  });

  it('a proof that is a view into a larger (shared) memory is copied before it is transferred', async () => {
    const memory = new Uint8Array(64).fill(0xab);
    const view: ProverEntry = { vjs_prove: () => memory.subarray(8, 12) };
    const hs = harness(ISOLATED, threadedOf(view));
    await hs.prove(1);
    const { reply, transfer } = hs.replies[0]!;
    const proof = (reply as { proof: Uint8Array }).proof;
    expect([...proof]).toEqual([0xab, 0xab, 0xab, 0xab]);
    expect(proof.buffer).not.toBe(memory.buffer);
    expect(proof.byteOffset).toBe(0);
    expect(proof.buffer.byteLength).toBe(4);
    expect(transfer).toEqual([proof.buffer]);
    expect(memory.byteLength).toBe(64);
  });
});

describe('with the real v2 blob', () => {
  it('the handler proves a payment witness single-thread and through a threaded entry; both proofs verify', async () => {
    const wal = makeWallet();
    const { tree, notes } = makeTree(wal, [1_000_000_000n]);
    const ctx = builder(wal);
    const plan = planVjs(notes, { kind: 'exit', recipient: new Uint8Array(32).fill(3), amount: 100_000_000n }, P, 'p');
    const a = await buildAttempt(ctx, plan, rootCtx(tree));
    const pub = encodeStatement(a.statement);
    for (const [env, threaded, mode] of [
      [{ ...ISOLATED, crossOriginIsolated: false }, threadedBuild, 'single'],
      // the same blob standing in for a threaded build: the plumbing a threaded build goes through
      [ISOLATED, { available: true, load: async () => w }, 'threaded'],
    ] as const) {
      const replies: ProverReply[] = [];
      const handle = proverWorker(env, threaded, () => w, (r) => replies.push(r));
      await handle({ id: 1, probe: true });
      expect(replies[0]).toMatchObject({ mode });
      const witness = a.witness.slice();
      await handle({ id: 2, witness, statement: pub, deployment: ctx.deployment, submitter: ctx.submitter });
      const proof = (replies[1] as { proof: Uint8Array }).proof;
      expect(proof.length).toBe(PROOF_BYTES_V61);
      expect(w.vjs_verify(proof, pub, ctx.deployment, ctx.submitter, PROFILE_V61)).toBe(true);
      expect(witness.every((b) => b === 0)).toBe(true);
    }
  }, 600_000);
});
