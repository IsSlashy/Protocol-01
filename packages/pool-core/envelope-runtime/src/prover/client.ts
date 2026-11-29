/**
 * Proving client (SD 8 lever 4, reading (b) of D-V19): the proof starts as soon
 * as the payment is fully specified, while the user reviews it; a cancelled
 * proof is discarded on the device and never leaves it. The backend is a web
 * worker in the app (./worker.ts) or the wasm module in place (Node, tests).
 * The thread count never depends on the witness (M8).
 */
import type { V2Wasm } from '../hashes';
import { PROFILE_V61 } from '../constants';
import { THREADED_PAGE_DEADLINE_MS } from './runtime';

export interface ProveRequest {
  witness: Uint8Array;
  statement: Uint8Array;
  deployment: Uint8Array;
  submitter: Uint8Array;
}

export interface ProvedAttempt {
  proof: Uint8Array;
  /** the whole proving time (published apart, reading (b)) */
  proveMs: number;
  startedAt: number;
}

export interface ProofJob {
  id: number;
  done: Promise<ProvedAttempt>;
  /** discards the proof on the device: done rejects with 'cancelled', the bytes are zeroed */
  cancel(): void;
  readonly cancelled: boolean;
}

export interface ProverBackend {
  prove(req: ProveRequest): Promise<Uint8Array>;
}

export class ProofCancelled extends Error {
  constructor() { super('cancelled'); this.name = 'ProofCancelled'; }
}

export interface ProverClient {
  start(req: ProveRequest): ProofJob;
}

export function createProverClient(backend: ProverBackend, clock: () => number = () => performance.now()): ProverClient {
  let next = 1;
  return {
    start(req) {
      const id = next++;
      let cancelled = false;
      const startedAt = clock();
      const done = backend.prove(req).then((proof) => {
        if (cancelled) { proof.fill(0); throw new ProofCancelled(); }
        return { proof, proveMs: clock() - startedAt, startedAt };
      });
      // a cancelled job's rejection is expected: keep it from surfacing as unhandled
      done.catch(() => {});
      return {
        id,
        done,
        cancel() { cancelled = true; req.witness.fill(0); },
        get cancelled() { return cancelled; },
      };
    },
  };
}

/** In-place backend over a loaded wasm module (Node, tests, the merchant draw service). */
export function inlineBackend(w: V2Wasm): ProverBackend {
  return {
    async prove(r) {
      // a macrotask yield: the host's event loop (timers, I/O, a test runner's RPC) runs before the blocking proof
      await new Promise((ok) => setTimeout(ok, 0));
      return w.vjs_prove(r.witness, r.statement, r.deployment, r.submitter, PROFILE_V61);
    },
  };
}

/**
 * Browser backend: one dedicated worker (src/prover/worker.ts); messages carry only this request.
 *
 * A worker that dies or stops answering no longer leaves the wallet waiting for ever (run2 threads repair, 2026-11-10):
 *  - the worker's `error` and `messageerror` events end it;
 *  - a request the worker announced as a threaded attempt ({ id, threaded: true }, runtime.ts) and has not answered
 *    after `threadedDeadlineMs` ends it: terminating the worker is the only way to stop a wasm call that blocks its
 *    thread, and it ends the pool workers the threaded build started. The deadline is a constant
 *    (THREADED_PAGE_DEADLINE_MS), never derived from the request. A single-thread proof has no deadline, as before.
 * The first time a worker ends that way, a fresh worker is started and every waiting request is sent again with the
 * order to prove single-thread (`single: true`), and so is every later request. When that worker ends the same way,
 * the waiting requests are rejected; a later request starts a new single-thread worker. A request's bytes are kept
 * until its answer so it can be sent again: a request the caller cancelled meanwhile has a zeroed witness and is
 * refused by the prover.
 */
export function workerBackend(makeWorker: () => Worker, opts: { threadedDeadlineMs?: number } = {}): ProverBackend {
  const deadlineMs = opts.threadedDeadlineMs ?? THREADED_PAGE_DEADLINE_MS;
  type Job = { req: ProveRequest; ok: (p: Uint8Array) => void; err: (e: Error) => void; timer: ReturnType<typeof setTimeout> | null };
  let worker: Worker | null = null;
  /** set for good once a worker died or ran out of time: every worker after that proves single-thread */
  let single = false;
  let seq = 0;
  const waiting = new Map<number, Job>();

  const stop = () => {
    const w = worker;
    worker = null;
    for (const j of waiting.values()) {
      if (j.timer !== null) clearTimeout(j.timer);
      j.timer = null;
    }
    if (!w) return;
    w.onmessage = null;
    w.onerror = null;
    w.onmessageerror = null;
    try { w.terminate(); } catch { /* already gone */ }
  };

  const rejectAll = (why: Error) => {
    const jobs = [...waiting.values()];
    waiting.clear();
    for (const j of jobs) j.err(why);
  };

  const ended = (w: Worker, why: Error) => {
    if (w !== worker) return; // an event of a worker already replaced
    stop();
    if (single) return rejectAll(why);
    single = true;
    try {
      for (const [id, j] of waiting) send(id, j.req);
    } catch (e) {
      stop();
      rejectAll(e instanceof Error ? e : why);
    }
  };

  const get = () => {
    if (worker) return worker;
    const w = makeWorker();
    worker = w;
    w.onmessage = (ev: MessageEvent<{ id: number; proof?: Uint8Array; error?: string; threaded?: true }>) => {
      if (w !== worker) return;
      const j = waiting.get(ev.data?.id);
      if (!j) return;
      if (ev.data.threaded === true) {
        j.timer ??= setTimeout(() => ended(w, new Error('prover: no answer from the threaded build in time')), deadlineMs);
        return;
      }
      if (j.timer !== null) clearTimeout(j.timer);
      waiting.delete(ev.data.id);
      if (ev.data.proof) j.ok(ev.data.proof); else j.err(new Error(ev.data.error ?? 'prover'));
    };
    w.onerror = (ev) => {
      ev?.preventDefault?.();
      ended(w, new Error('prover: the worker failed'));
    };
    w.onmessageerror = () => ended(w, new Error('prover: a worker message could not be read'));
    return w;
  };

  const send = (id: number, r: ProveRequest) => {
    const { witness, statement, deployment, submitter } = r;
    get().postMessage(single ? { id, witness, statement, deployment, submitter, single: true } : { id, witness, statement, deployment, submitter });
  };

  return {
    prove(r) {
      const id = ++seq;
      return new Promise((ok, err) => {
        waiting.set(id, { req: r, ok, err, timer: null });
        try {
          send(id, r);
        } catch (e) {
          waiting.delete(id);
          err(e instanceof Error ? e : new Error(String(e)));
        }
      });
    },
  };
}
