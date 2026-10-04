/**
 * Proving client (SD 8 lever 4, reading (b) of D-V19): the proof starts as soon
 * as the payment is fully specified, while the user reviews it; a cancelled
 * proof is discarded on the device and never leaves it. The backend is a web
 * worker in the app (./worker.ts) or the wasm module in place (Node, tests).
 * The thread count never depends on the witness (M8).
 */
import type { V2Wasm } from '../hashes.js';
import { PROFILE_V48 } from '../constants.js';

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
      return w.vjs_prove(r.witness, r.statement, r.deployment, r.submitter, PROFILE_V48);
    },
  };
}

/** Browser backend: one dedicated worker (src/prover/worker.ts); messages carry only this request. */
export function workerBackend(makeWorker: () => Worker): ProverBackend {
  let worker: Worker | null = null;
  let seq = 0;
  const waiting = new Map<number, { ok: (p: Uint8Array) => void; err: (e: Error) => void }>();
  const get = () => {
    if (worker) return worker;
    worker = makeWorker();
    worker.onmessage = (ev: MessageEvent<{ id: number; proof?: Uint8Array; error?: string }>) => {
      const w = waiting.get(ev.data.id);
      if (!w) return;
      waiting.delete(ev.data.id);
      if (ev.data.proof) w.ok(ev.data.proof); else w.err(new Error(ev.data.error ?? 'prover'));
    };
    return worker;
  };
  return {
    prove(r) {
      const id = ++seq;
      return new Promise((ok, err) => {
        waiting.set(id, { ok, err });
        get().postMessage({ id, ...r });
      });
    },
  };
}
