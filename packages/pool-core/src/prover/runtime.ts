/**
 * The prover worker's runtime (founder decision D22, wasm threads; run2 lane threads, 2026-11-09, repaired 2026-11-10):
 * which v2 build proves. The threaded build (wasm threads over a shared memory) is used only when all of these hold,
 * in this order:
 *  1. the worker's global is cross-origin isolated (`self.crossOriginIsolated`): the page that started it was served
 *     with Document-Isolation-Policy (apps/web lib/isolation/headers.mjs), or with COOP same-origin and a COEP that
 *     isolates;
 *  2. `SharedArrayBuffer` exists there (an isolated context could still withhold it);
 *  3. the switch PROVER_THREADS_ENABLED is on (it is OFF: see its comment);
 *  4. the threaded build is shipped in this package (./threaded.ts) and its load starts the thread pool, without
 *     error and inside THREADED_LOAD_DEADLINE_MS.
 * Anything else proves with the single-thread blob (./v2WasmData.ts), the bytes every page proves with today: a page
 * that is not isolated (the partner frame /embed/<id>, Firefox and Safari while only Document-Isolation-Policy is
 * sent, an old browser) proves exactly as before.
 *
 * The threaded step is taken once per worker (`load` is never called twice). Once the threaded build is dropped it
 * stays dropped for this worker and `dispose()` is called on it, once. It is dropped when:
 *  - its load rejects (threaded-init-failed) or does not settle in time (threaded-init-timeout);
 *  - a threaded proof throws and the single-thread blob then makes that proof (threaded-prove-failed); when the
 *    single-thread blob refuses the request too, the request itself was at fault: the threaded error is answered and
 *    the threaded build stays;
 *  - a threaded proof does not settle inside THREADED_PROVE_DEADLINE_MS (threaded-prove-timeout);
 *  - a threaded proof has the wrong length or the single-thread blob's verifier refuses it, and the single-thread blob
 *    then makes the proof (threaded-proof-rejected): no threaded proof leaves the worker unchecked;
 *  - the page asks for it (page-forced-single: client.ts, after a worker that died or ran out of time).
 * Both deadlines are constants: they never depend on the witness or the request (M8).
 *
 * The thread count is one constant for every client, PROVER_THREAD_COUNT (founder decision D38): it depends neither
 * on the device nor on the witness (M8), and the device's core count is not read. A probe message
 * ({ id, probe: true }) answers the choice (mode, reason, threads) inside the device; nothing here logs, stores or
 * sends anything else.
 *
 * WHAT IS ZEROED, AND WHAT IS NOT. After every request the handler zeroes the worker's JS copy of the witness (the
 * message's Uint8Array). The copies inside a wasm memory are the blobs' to wipe, and both do (run2 lane prover-d22):
 * the wasm-bindgen glue copies the witness into the build's linear memory (wasm/p01_v2.js vjs_prove,
 * passArray8ToWasm0), and each blob zeroes every heap block as it frees it and wipes the stack below its exports
 * (single-thread: v2/wasm/src/seal.rs, scope item A6, 2026-11-28; threaded: v2/wasm-mt/src/wipe.rs, on every
 * thread). test/wipeV2.test.ts scans the single-thread blob's memory after a proof and after a refused witness and
 * finds none of the witness (its windows that are the blob's own public constants left out). A trap stops a blob
 * before it wipes: a threaded build that trapped is dropped, and its `dispose()` ends the pool workers and fills the
 * whole shared memory with zeros.
 */
import { PROFILE_V61, PROOF_BYTES_V61 } from '../constants';

/** A loaded build's proving entry: the blob's `vjs_prove` (a threaded build may answer asynchronously). */
export interface ProverEntry {
  vjs_prove(witness: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array, profile: number): Uint8Array | Promise<Uint8Array>;
}

/** The single-thread blob: it proves, and its verifier checks every proof a threaded build hands back. */
export interface SingleEntry extends ProverEntry {
  vjs_verify(proof: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array, profile: number): boolean;
}

/**
 * The threaded v2 build, as the prover lane ships it into this package (./threaded.ts). `available` is false while no
 * threaded blob is in the package. `load(threads)` instantiates the threaded blob on a shared memory and starts a pool
 * of `threads` wasm threads (wasm-bindgen-rayon's initThreadPool); it rejects on any failure and never resolves with a
 * pool that did not start. The runtime calls it at most once per worker and does not trust it to settle: a load still
 * pending after THREADED_LOAD_DEADLINE_MS is abandoned. `dispose()` terminates every pool worker and drops the
 * references to the shared memory and the instance; it must be safe to call after a load that failed, while a load or
 * a proof is still pending, and when nothing was loaded. The runtime calls it once, when it drops the build, does not
 * wait for it and ignores its errors.
 */
export interface ThreadedBuild {
  readonly available: boolean;
  load(threads: number): Promise<ProverEntry>;
  dispose(): void | Promise<void>;
}

export type ProverMode = 'threaded' | 'single';
export type SingleReason =
  | 'not-isolated'
  | 'no-shared-array-buffer'
  | 'threads-off'
  | 'threaded-unavailable'
  | 'threaded-init-failed'
  | 'threaded-init-timeout'
  | 'threaded-prove-failed'
  | 'threaded-prove-timeout'
  | 'threaded-proof-rejected'
  | 'page-forced-single';

/** What a worker global offers the choice. */
export interface WorkerEnv {
  crossOriginIsolated: boolean | undefined;
  hasSharedArrayBuffer: boolean;
}

/**
 * THE THREADS SWITCH. Off: every worker proves single-thread (reason "threads-off"), although ./threaded.ts ships the
 * threaded build (since 2026-11-28, scope item A2). Shipping it does not turn threads on; this constant does. The
 * founder's answer to the timing question is D38 (PLAN.md, 2026-11-10): threads on, with one thread count for every
 * client, once part 2 has measured them; until then this stays false. With threads on, proof time still depends on
 * the browser class (isolated Chromium proves threaded, every other browser single-thread); the thread count no longer
 * does (PROVER_THREAD_COUNT). Part 2's measurement and the five preconditions of reports/run2-threads.md 14.4 are in
 * logs/run2/prover-d22/RESULTS.txt (A2, 2026-11-28): one machine was measured, not two, so the switch stays off. The
 * test "the threads switch is off" (proverRuntime.test.ts) holds the value; whoever turns it on changes that test and
 * cites the decision there.
 */
export const PROVER_THREADS_ENABLED: boolean = false;

/**
 * The wasm threads of every threaded proof: one count for every client (founder decision D38, 2026-11-10), so the
 * count tells nothing of the device; the device's core count is not read. 4 is the loader's MT_THREADS
 * (./threadedLoader.ts; a test holds the two equal), the lane's recommendation. Its measurement, this PC only, is in
 * logs/run2/prover-d22/RESULTS.txt (A2, 2026-11-28).
 * OPEN, the founder's (scope item B7; reports/run2-threads.md 14.8, question 4): what a device with fewer logical
 * processors than this does. As coded it starts 4 threads anyway; the alternatives are the single-thread blob there
 * (one more class) or fewer threads (the count signal again). And whether one core is left to the page. Measured on
 * this PC restricted to 1 and 2 cores (A2, 2026-11-28, Chrome and Node): 4 threads were not slower than one thread
 * there (1 core: time ratio about 1.0, every interval holding 1; 2 cores: about 1.7 times faster).
 */
export const PROVER_THREAD_COUNT = 4;

/**
 * The deadlines of the threaded build, in milliseconds. Constants, never derived from the witness or the request.
 * They bound a hang, they are not performance targets. Measured on one machine only (this PC, A2, 2026-11-28, Chrome
 * and Node, 1 to 28 cores, RESULTS.txt): a threaded load 13 to 103 ms, a threaded proof at most 2.9 s, a single-thread
 * proof at most 3.6 s. The slowest supported device (a phone) is not measured, so the values stay as set on 2026-11-10.
 * A threaded load pending after the first is abandoned; a threaded proof pending after the second is abandoned and
 * made single-thread. The third is the page's (client.ts): a worker that announced a threaded attempt and has not
 * answered by then is terminated, the only way to stop a wasm call that blocks its thread. It is longer than the two
 * others together, so the worker's own fallback answers first whenever the worker can still run.
 */
export const THREADED_LOAD_DEADLINE_MS = 30_000;
export const THREADED_PROVE_DEADLINE_MS = 120_000;
export const THREADED_PAGE_DEADLINE_MS = 165_000;

export interface RuntimeOptions {
  threadsEnabled: boolean;
  loadDeadlineMs: number;
  proveDeadlineMs: number;
}

/** What the shipped worker runs with (worker.ts passes nothing else). */
export const SHIPPED_OPTIONS: Readonly<RuntimeOptions> = Object.freeze({
  threadsEnabled: PROVER_THREADS_ENABLED,
  loadDeadlineMs: THREADED_LOAD_DEADLINE_MS,
  proveDeadlineMs: THREADED_PROVE_DEADLINE_MS,
});

/** The worker's environment, read from its global (`self` in a worker): isolation and SharedArrayBuffer, never the core count. */
export function envOf(g: { crossOriginIsolated?: boolean; SharedArrayBuffer?: unknown }): WorkerEnv {
  return {
    crossOriginIsolated: g.crossOriginIsolated,
    hasSharedArrayBuffer: typeof g.SharedArrayBuffer === 'function',
  };
}

export interface ChosenProver {
  mode: ProverMode;
  /** why the single-thread blob proves; null in threaded mode */
  reason: SingleReason | null;
  /** the wasm threads that prove: 1 in single mode */
  threads: number;
  entry: ProverEntry;
}

const TIMED_OUT = Symbol('timed out');

/** `p`, or TIMED_OUT when it has not settled after `ms`; a late rejection of `p` is swallowed. */
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  return new Promise((ok, err) => {
    const t = setTimeout(() => ok(TIMED_OUT), ms);
    p.then(
      (v) => { clearTimeout(t); ok(v); },
      (e: unknown) => { clearTimeout(t); err(e); },
    );
  });
}

/** dispose() of a dropped threaded build: not waited for, its errors ignored */
function release(threaded: ThreadedBuild): void {
  try {
    void Promise.resolve(threaded.dispose()).catch(() => {});
  } catch {
    /* a dispose that throws changes nothing: the build is not used again */
  }
}

/** why no threaded attempt can be made here, before any load; null when one can */
function threadedRefusal(env: WorkerEnv, threaded: ThreadedBuild, opts: RuntimeOptions): SingleReason | null {
  if (env.crossOriginIsolated !== true) return 'not-isolated';
  if (!env.hasSharedArrayBuffer) return 'no-shared-array-buffer';
  if (opts.threadsEnabled !== true) return 'threads-off';
  if (!threaded.available) return 'threaded-unavailable';
  return null;
}

/**
 * The threaded step, steps 1 to 4 of the header comment: the started threaded build, or why there is none. Never
 * rejects. Calls `threaded.load` at most once, and `threaded.dispose` after a load that rejected or ran out of time.
 */
export async function startThreaded(env: WorkerEnv, threaded: ThreadedBuild, opts: RuntimeOptions = SHIPPED_OPTIONS): Promise<{ threads: number; entry: ProverEntry } | SingleReason> {
  const refusal = threadedRefusal(env, threaded, opts);
  if (refusal !== null) return refusal;
  const threads = PROVER_THREAD_COUNT;
  try {
    const entry = await within(Promise.resolve().then(() => threaded.load(threads)), opts.loadDeadlineMs);
    if (entry === TIMED_OUT) {
      release(threaded);
      return 'threaded-init-timeout';
    }
    return { threads, entry };
  } catch {
    release(threaded);
    return 'threaded-init-failed';
  }
}

/** The choice of the header comment. `single` loads the single-thread blob (called at most once here). */
export async function chooseProver(env: WorkerEnv, threaded: ThreadedBuild, single: () => ProverEntry, opts: RuntimeOptions = SHIPPED_OPTIONS): Promise<ChosenProver> {
  const step = await startThreaded(env, threaded, opts);
  if (typeof step === 'string') return { mode: 'single', reason: step, threads: 1, entry: single() };
  return { mode: 'threaded', reason: null, threads: step.threads, entry: step.entry };
}

export interface ProveMessage {
  id: number;
  witness: Uint8Array;
  statement: Uint8Array;
  deployment: Uint8Array;
  submitter: Uint8Array;
  /** the page's order to drop the threaded build first (client.ts, after a worker that died or ran out of time) */
  single?: true;
}
export interface ProbeMessage {
  id: number;
  probe: true;
  single?: true;
}
export type ProverReply =
  | { id: number; proof: Uint8Array }
  | { id: number; error: string }
  | { id: number; mode: ProverMode; reason: SingleReason | null; threads: number }
  /** a notice, not an answer: request `id` is about to use the threaded build (the page arms its deadline) */
  | { id: number; threaded: true };

/** A proof the worker can hand over: a plain ArrayBuffer of its own, never a view into a (shared) wasm memory. */
function ownBytes(p: Uint8Array): Uint8Array {
  return p.buffer instanceof ArrayBuffer && p.byteOffset === 0 && p.byteLength === p.buffer.byteLength ? p : p.slice();
}

/**
 * The worker's message handler: one request at a time, in arrival order. `post` is the worker's postMessage. Every
 * request is answered, by a proof, a probe answer or an error, and a request that fails in any way leaves the queue
 * usable for the next one. The JS copy of the witness is zeroed after every request, proved or refused (the header
 * comment says what that does not cover).
 */
export function proverWorker(
  env: WorkerEnv,
  threaded: ThreadedBuild,
  single: () => SingleEntry,
  post: (reply: ProverReply, transfer: Transferable[]) => void,
  opts: RuntimeOptions = SHIPPED_OPTIONS,
): (msg: ProveMessage | ProbeMessage) => Promise<void> {
  let singleEntry: SingleEntry | null = null;
  // a single-thread blob that did not load is loaded again by the next request, as before D22
  const loadSingle = () => (singleEntry ??= single());
  // the threaded step: taken once per worker, whatever the single-thread blob does
  let step: Promise<{ threads: number; entry: ProverEntry } | SingleReason> | null = null;
  // why this worker proves single-thread; null while the threaded build may still prove
  let off: SingleReason | null = null;
  let tail: Promise<void> = Promise.resolve();

  /** the threaded build is not used again by this worker, and is disposed (once: `off` is set once) */
  function drop(reason: SingleReason): void {
    if (off !== null) return;
    off = reason;
    release(threaded);
  }

  async function current(): Promise<ChosenProver> {
    if (off === null) {
      const s = await (step ??= startThreaded(env, threaded, opts));
      if (off === null) {
        if (typeof s !== 'string') return { mode: 'threaded', reason: null, threads: s.threads, entry: s.entry };
        off = s; // startThreaded disposed what it had to
      }
    }
    return { mode: 'single', reason: off, threads: 1, entry: loadSingle() };
  }

  async function forceSingle(): Promise<void> {
    if (off !== null) return;
    if (step === null) {
      off = 'page-forced-single'; // nothing was loaded: nothing to dispose
      return;
    }
    const s = await step;
    if (off !== null) return;
    if (typeof s === 'string') off = s;
    else drop('page-forced-single');
  }

  async function prove(id: number, witness: Uint8Array, statement: Uint8Array, deployment: Uint8Array, submitter: Uint8Array): Promise<Uint8Array> {
    // the notice comes before the load and before the proof: either may block this thread for good
    if (off === null && threadedRefusal(env, threaded, opts) === null) post({ id, threaded: true }, []);
    const c = await current();
    if (c.mode === 'single') return c.entry.vjs_prove(witness, statement, deployment, submitter, PROFILE_V61);

    let failure: SingleReason;
    let threadedError: unknown = null;
    try {
      const r = await within(Promise.resolve().then(() => c.entry.vjs_prove(witness, statement, deployment, submitter, PROFILE_V61)), opts.proveDeadlineMs);
      // a private copy first: the bytes the verifier checks are the bytes that leave (a view into a shared memory
      // could change under a faulty pool between the check and the handover)
      const p = r instanceof Uint8Array ? ownBytes(r) : r;
      if (p === TIMED_OUT) {
        failure = 'threaded-prove-timeout';
      } else if (p instanceof Uint8Array && p.length === PROOF_BYTES_V61 && loadSingle().vjs_verify(ownBytes(p), statement, deployment, submitter, PROFILE_V61) === true) {
        return p;
      } else {
        failure = 'threaded-proof-rejected';
      }
    } catch (e) {
      failure = 'threaded-prove-failed';
      threadedError = e;
    }
    // a pool that did not answer cannot be used again, whatever the single-thread blob says of this request
    if (failure === 'threaded-prove-timeout') drop(failure);
    let proof: Uint8Array;
    try {
      proof = await loadSingle().vjs_prove(witness, statement, deployment, submitter, PROFILE_V61);
    } catch (singleError) {
      // both builds refuse: the request is at fault; the threaded build's own error answers when it gave one
      throw threadedError ?? singleError;
    }
    // the single-thread blob made the proof the threaded build did not: the threaded build is at fault
    drop(failure);
    return proof;
  }

  async function one(msg: unknown): Promise<void> {
    const m = (typeof msg === 'object' && msg !== null ? msg : {}) as Partial<ProveMessage> & Partial<ProbeMessage>;
    const id = m.id as number;
    const witness = m.witness instanceof Uint8Array ? m.witness : null;
    try {
      if (m.single === true) await forceSingle();
      if (m.probe === true) {
        const c = await current();
        post({ id, mode: c.mode, reason: c.reason, threads: c.threads }, []);
        return;
      }
      const { statement, deployment, submitter } = m;
      if (witness === null || !(statement instanceof Uint8Array) || !(deployment instanceof Uint8Array) || !(submitter instanceof Uint8Array)) {
        throw new Error('malformed prover request');
      }
      const out = ownBytes(await prove(id, witness, statement, deployment, submitter));
      post({ id, proof: out }, [out.buffer as ArrayBuffer]);
    } catch (e) {
      try {
        post({ id, error: (e as Error)?.message ?? String(e) }, []);
      } catch {
        /* the reply could not be posted: the next request still runs */
      }
    } finally {
      witness?.fill(0);
    }
  }

  // the queue never holds a rejection: one() catches everything, and the catch here covers what it could not
  return (msg) => (tail = tail.then(() => one(msg)).catch(() => {}));
}
