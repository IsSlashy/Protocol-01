/**
 * The threaded v2 build's plug-in point (founder decision D22; run2 lane threads, 2026-11-09). The prover lane builds
 * the threaded blob (nightly toolchain, wasm atomics, wasm-bindgen-rayon) and ships it into this package; it then
 * replaces this export with one whose `available` is true and whose `load(threads)` instantiates that blob on a shared
 * memory, starts its thread pool and resolves with its `vjs_prove` (the contract is ThreadedBuild in ./runtime.ts).
 * Until then every worker proves with the single-thread blob, whatever the page's isolation.
 *
 * Shipping the blob here does not turn threads on: PROVER_THREADS_ENABLED in ./runtime.ts does, and it waits for the
 * founder's decision on the timing signal. `dispose()` must terminate every pool worker and drop the shared memory
 * (the contract is on ThreadedBuild); the runtime calls it whenever it drops the build.
 */
import type { ThreadedBuild } from './runtime';

export const threadedBuild: ThreadedBuild = {
  available: false,
  load: () => Promise.reject(new Error('no threaded v2 build in this package')),
  dispose: () => {},
};
