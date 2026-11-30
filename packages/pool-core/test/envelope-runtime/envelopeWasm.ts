/**
 * The envelope runtime's own WASM (envelope-runtime/wasm, the T7 and trial blob) for Node tests. The shared loader
 * src/prover/nodeWasm.ts reads packages/pool-core/wasm, the classic blob, which differs from this one on master.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { V2Wasm } from '../../envelope-runtime/src/hashes.js';
// @ts-ignore: generated wasm-bindgen glue without a declaration file in the runtime copy
import * as glue from '../../envelope-runtime/wasm/p01_v2.js';

let loaded: V2Wasm | null = null;

export function loadEnvelopeWasm(): V2Wasm {
  if (loaded) return loaded;
  const g = glue as unknown as V2Wasm & { initSync(o: { module: BufferSource }): unknown };
  g.initSync({ module: readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../envelope-runtime/wasm/p01_v2_bg.wasm')) });
  loaded = g;
  return g;
}
