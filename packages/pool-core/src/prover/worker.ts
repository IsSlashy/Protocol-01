/// <reference lib="webworker" />
/**
 * The prover web worker: loads the inlined v2 blob (twin of
 * packages/pool-core/wasm/p01_v2_bg.wasm, checked by scripts/ci/wasm-repro-v2.mjs)
 * and proves one request per message. Nothing is logged or persisted.
 */
// @ts-ignore: generated wasm-bindgen glue (types in p01_v2.d.ts)
import * as glue from '../../wasm/p01_v2.js';
import { V2_WASM_BASE64 } from './v2WasmData.js';
import { PROFILE_V48 } from '../constants.js';
import type { V2Wasm } from '../hashes.js';

let w: (V2Wasm & { initSync(o: { module: BufferSource }): unknown }) | null = null;

function load() {
  if (w) return w;
  const bin = Uint8Array.from(atob(V2_WASM_BASE64), (c) => c.charCodeAt(0));
  const g = glue as unknown as V2Wasm & { initSync(o: { module: BufferSource }): unknown };
  g.initSync({ module: bin });
  w = g;
  return g;
}

self.onmessage = (ev: MessageEvent<{ id: number; witness: Uint8Array; statement: Uint8Array; deployment: Uint8Array; submitter: Uint8Array }>) => {
  const { id, witness, statement, deployment, submitter } = ev.data;
  try {
    const proof = load().vjs_prove(witness, statement, deployment, submitter, PROFILE_V48);
    witness.fill(0);
    (self as unknown as Worker).postMessage({ id, proof }, [proof.buffer]);
  } catch (e) {
    (self as unknown as Worker).postMessage({ id, error: (e as Error).message });
  }
};
