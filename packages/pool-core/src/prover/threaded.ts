/**
 * The threaded v2 build's plug-in point (founder decision D22; run2 lane threads, 2026-11-09). The prover lane builds
 * the threaded blob (nightly toolchain, wasm atomics, wasm-bindgen-rayon) and ships it into this package; it then
 * replaces this export with one whose `available` is true and whose `load(threads)` instantiates that blob on a shared
 * memory, starts its thread pool and resolves with its `vjs_prove` (the contract is ThreadedBuild in ./runtime.ts).
 * Until then every worker reports "threaded-unavailable" and proves with the single-thread blob, whatever the page's
 * isolation.
 */
import type { ThreadedBuild } from './runtime';

export const threadedBuild: ThreadedBuild = {
  available: false,
  load: () => Promise.reject(new Error('no threaded v2 build in this package')),
};
