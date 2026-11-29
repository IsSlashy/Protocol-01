/// <reference lib="webworker" />
/**
 * The v2 prover web worker of the app: the pool-core worker module (one proof per message). It proves with the
 * threaded build only when the threads switch is on (it is off), this page is cross-origin isolated
 * (lib/isolation/headers.mjs) and that build loads, else with the inlined single-thread blob (pool-core
 * src/prover/runtime.ts).
 */
import "@protocol-01/pool-core/envelope/prover/worker";
