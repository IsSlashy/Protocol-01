/// <reference lib="webworker" />
/**
 * The prover web worker: proves one request per message, in arrival order, and answers every request. The build that
 * proves is chosen by ./runtime.ts: the threaded build (./threaded.ts) only when the threads switch is on (it is off),
 * this worker is cross-origin isolated, has SharedArrayBuffer and the threaded build loads in time; else the inlined
 * single-thread v2 blob (twin of ../../wasm/p01_v2_bg.wasm, the A6 blob pinned by scripts/ci/wasm-repro-v2.mjs ENVELOPE),
 * which also verifies every proof a threaded build hands back. A probe message ({ id, probe: true }) answers that
 * choice. Nothing is logged or persisted.
 */
// @ts-ignore: generated wasm-bindgen glue (types in p01_v2.d.ts)
import * as glue from '../../wasm/p01_v2.js';
import { V2_WASM_BASE64 } from './v2WasmData';
import type { V2Wasm } from '../hashes';
import { envOf, proverWorker, type ProbeMessage, type ProveMessage } from './runtime';
import { threadedBuild } from './threaded';

let w: (V2Wasm & { initSync(o: { module: BufferSource }): unknown }) | null = null;

function load() {
  if (w) return w;
  const bin = Uint8Array.from(atob(V2_WASM_BASE64), (c) => c.charCodeAt(0));
  const g = glue as unknown as V2Wasm & { initSync(o: { module: BufferSource }): unknown };
  g.initSync({ module: bin });
  w = g;
  return g;
}

const handle = proverWorker(envOf(self), threadedBuild, load, (reply, transfer) => (self as unknown as Worker).postMessage(reply, transfer));

self.onmessage = (ev: MessageEvent<ProveMessage | ProbeMessage>) => {
  void handle(ev.data);
};
