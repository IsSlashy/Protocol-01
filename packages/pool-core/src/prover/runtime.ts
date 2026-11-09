/**
 * The prover worker's runtime (founder decision D22, wasm threads; run2 lane threads, 2026-11-09): which v2 build
 * proves, chosen once per worker. The threaded build (wasm threads over a shared memory) is used only when all three
 * hold, in this order:
 *  1. the worker's global is cross-origin isolated (`self.crossOriginIsolated`): the page that started it was served
 *     with Document-Isolation-Policy (apps/web lib/isolation/headers.mjs), or with COOP same-origin and a COEP that
 *     isolates;
 *  2. `SharedArrayBuffer` exists there (an isolated context could still withhold it);
 *  3. the threaded build is shipped in this package (./threaded.ts) and its load starts the thread pool without error.
 * Anything else proves with the single-thread blob (./v2WasmData.ts), the bytes every page proves with today: a page
 * that is not isolated (the partner frame /embed/<id>, Firefox and Safari while only Document-Isolation-Policy is
 * sent, an old browser) proves exactly as before. A threaded proof that throws is proved again by the single-thread
 * blob; when that one succeeds, the threaded build is dropped for this worker's later requests, and when it fails too
 * the request itself was refused and the threaded build stays.
 *
 * The thread count depends on the device alone (`navigator.hardwareConcurrency`, at most MAX_PROVER_THREADS), never on
 * the witness (M8). A probe message ({ id, probe: true }) answers the choice (mode, reason, threads) inside the
 * device; nothing here logs, stores or sends anything else.
 */
import { PROFILE_V61 } from '../constants';

/** A loaded build's proving entry: the blob's `vjs_prove` (a threaded build may answer asynchronously). */
export interface ProverEntry {
  vjs_prove(witness: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array, profile: number): Uint8Array | Promise<Uint8Array>;
}

/**
 * The threaded v2 build, as the prover lane ships it into this package (./threaded.ts). `available` is false while no
 * threaded blob is in the package. `load(threads)` instantiates the threaded blob on a shared memory and starts a pool
 * of `threads` wasm threads (wasm-bindgen-rayon's initThreadPool); it rejects on any failure and never resolves with a
 * pool that did not start. It is called at most once per worker.
 */
export interface ThreadedBuild {
  readonly available: boolean;
  load(threads: number): Promise<ProverEntry>;
}

export type ProverMode = 'threaded' | 'single';
export type SingleReason = 'not-isolated' | 'no-shared-array-buffer' | 'threaded-unavailable' | 'threaded-init-failed' | 'threaded-prove-failed';

/** What a worker global offers the choice. */
export interface WorkerEnv {
  crossOriginIsolated: boolean | undefined;
  hasSharedArrayBuffer: boolean;
  hardwareConcurrency: number | undefined;
}

/** The most wasm threads a proof uses, whatever the device reports. */
export const MAX_PROVER_THREADS = 8;

/** The worker's environment, read from its global (`self` in a worker). */
export function envOf(g: { crossOriginIsolated?: boolean; SharedArrayBuffer?: unknown; navigator?: { hardwareConcurrency?: number } }): WorkerEnv {
  return {
    crossOriginIsolated: g.crossOriginIsolated,
    hasSharedArrayBuffer: typeof g.SharedArrayBuffer === 'function',
    hardwareConcurrency: g.navigator?.hardwareConcurrency,
  };
}

/** The thread count: the device's logical processors, at least 1, at most MAX_PROVER_THREADS; never the witness. */
export function proverThreads(hardwareConcurrency: number | undefined): number {
  const n = typeof hardwareConcurrency === 'number' && Number.isFinite(hardwareConcurrency) ? Math.floor(hardwareConcurrency) : 1;
  return Math.min(MAX_PROVER_THREADS, Math.max(1, n));
}

export interface ChosenProver {
  mode: ProverMode;
  /** why the single-thread blob proves; null in threaded mode */
  reason: SingleReason | null;
  /** the wasm threads that prove: 1 in single mode */
  threads: number;
  entry: ProverEntry;
}

/** The choice of the header comment, steps 1 to 3. `single` loads the single-thread blob (called at most once here). */
export async function chooseProver(env: WorkerEnv, threaded: ThreadedBuild, single: () => ProverEntry): Promise<ChosenProver> {
  const one = (reason: SingleReason): ChosenProver => ({ mode: 'single', reason, threads: 1, entry: single() });
  if (env.crossOriginIsolated !== true) return one('not-isolated');
  if (!env.hasSharedArrayBuffer) return one('no-shared-array-buffer');
  if (!threaded.available) return one('threaded-unavailable');
  const threads = proverThreads(env.hardwareConcurrency);
  let entry: ProverEntry;
  try {
    entry = await threaded.load(threads);
  } catch {
    return one('threaded-init-failed');
  }
  return { mode: 'threaded', reason: null, threads, entry };
}

export interface ProveMessage {
  id: number;
  witness: Uint8Array;
  statement: Uint8Array;
  deployment: Uint8Array;
  submitter: Uint8Array;
}
export interface ProbeMessage {
  id: number;
  probe: true;
}
export type ProverReply =
  | { id: number; proof: Uint8Array }
  | { id: number; error: string }
  | { id: number; mode: ProverMode; reason: SingleReason | null; threads: number };

/** A proof the worker can hand over: a plain ArrayBuffer of its own, never a view into a (shared) wasm memory. */
function ownBytes(p: Uint8Array): Uint8Array {
  return p.buffer instanceof ArrayBuffer && p.byteOffset === 0 && p.byteLength === p.buffer.byteLength ? p : p.slice();
}

/**
 * The worker's message handler: one request at a time, in arrival order. `post` is the worker's postMessage. The
 * witness is zeroed after every request, proved or refused.
 */
export function proverWorker(
  env: WorkerEnv,
  threaded: ThreadedBuild,
  single: () => ProverEntry,
  post: (reply: ProverReply, transfer: Transferable[]) => void,
): (msg: ProveMessage | ProbeMessage) => Promise<void> {
  let singleEntry: ProverEntry | null = null;
  const loadSingle = () => (singleEntry ??= single());
  let chosen: Promise<ChosenProver> | null = null;
  // a choice that threw (the single-thread blob did not load) is made again by the next request, as before D22
  const pick = () =>
    (chosen ??= chooseProver(env, threaded, loadSingle).catch((e: unknown) => {
      chosen = null;
      throw e;
    }));
  let tail: Promise<void> = Promise.resolve();

  async function one(msg: ProveMessage | ProbeMessage): Promise<void> {
    if ('probe' in msg && msg.probe === true) {
      const c = await pick();
      post({ id: msg.id, mode: c.mode, reason: c.reason, threads: c.threads }, []);
      return;
    }
    const { id, witness, statement, deployment, submitter } = msg as ProveMessage;
    try {
      const c = await pick();
      let proof: Uint8Array;
      if (c.mode === 'threaded') {
        try {
          proof = await c.entry.vjs_prove(witness, statement, deployment, submitter, PROFILE_V61);
        } catch (threadedError) {
          // the same request on the single-thread blob: its success means the threaded build is at fault
          try {
            proof = await loadSingle().vjs_prove(witness, statement, deployment, submitter, PROFILE_V61);
          } catch {
            throw threadedError;
          }
          chosen = Promise.resolve({ mode: 'single', reason: 'threaded-prove-failed', threads: 1, entry: loadSingle() });
        }
      } else {
        proof = await c.entry.vjs_prove(witness, statement, deployment, submitter, PROFILE_V61);
      }
      const out = ownBytes(proof);
      post({ id, proof: out }, [out.buffer as ArrayBuffer]);
    } catch (e) {
      post({ id, error: (e as Error)?.message ?? String(e) }, []);
    } finally {
      witness.fill(0);
    }
  }

  return (msg) => (tail = tail.then(() => one(msg)));
}
