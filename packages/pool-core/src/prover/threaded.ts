/**
 * The threaded v2 build, shipped (founder decisions D22 and D38; run2 lane threads 2026-11-09, wired by the prover lane
 * prover-d22, scope item A2, 2026-11-28). The prover worker's runtime (./runtime.ts) takes it only when its page is
 * cross-origin isolated, SharedArrayBuffer exists and the switch PROVER_THREADS_ENABLED is on. The switch is OFF:
 * shipping this build does not turn threads on (see the switch's comment).
 *
 * `load(threads)` (./threadedLoader.ts) imports the threaded glue (wasm/p01_v2_mt.js) and the blob's inlined twin
 * (./v2MtWasmData.ts, sha256 378433b3..., recipe scripts/ci/wasm-repro-v2-mt.mjs), both lazily: a worker that never
 * takes the threaded step never loads them, so the single-thread path's bundle and fetches do not change. The pool
 * workers are classic workers made from a Blob URL of one script (MT_POOL_WORKER_SOURCE): no file is fetched per
 * thread, so the number of threads shows in no request. The thread count is the runtime's PROVER_THREAD_COUNT, one
 * constant for every client.
 *
 * `dispose()` is the loader's: it ends every pool worker and zero-fills the shared memory, and it is safe after a failed
 * load, during a pending load or proof, and when nothing was loaded (the contract is ThreadedBuild in ./runtime.ts).
 * One build per glue module: a worker calls `load` at most once, so the worker's one glue import is enough there.
 */
import type { ThreadedBuild } from './runtime';
import { threadedBuild as threadedOver, webSpawn, type MtPoolWorker } from './threadedLoader';

/** The threaded blob's bytes, decoded from its inlined twin only when a build loads. */
async function blobBytes(): Promise<Uint8Array> {
  const base64: string = (await import('./v2MtWasmData')).V2_MT_WASM_BASE64;
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

/** The shipped threaded build, its pool workers started by `spawn` (a browser: `webSpawn`; Node tests: a worker thread). */
export function shippedThreadedBuild(spawn: (source: string) => MtPoolWorker = webSpawn): ThreadedBuild {
  return threadedOver({
    // @ts-ignore: generated wasm-bindgen glue (types in p01_v2_mt.d.ts)
    glue: () => import('../../wasm/p01_v2_mt'),
    wasm: blobBytes,
    spawn,
  });
}

/** What the prover worker (./worker.ts) hands its runtime. */
export const threadedBuild: ThreadedBuild = shippedThreadedBuild();
