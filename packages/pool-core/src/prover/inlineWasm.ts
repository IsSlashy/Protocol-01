/**
 * The v2 blob loaded from its inlined twin (src/prover/v2WasmData.ts): the
 * browser main thread (note hashes) and bundled servers (the Next.js routes),
 * where no file path to the .wasm survives bundling.
 */
// @ts-ignore: generated wasm-bindgen glue (types in p01_v2.d.ts)
import * as glue from '../../wasm/p01_v2.js';
import { V2_WASM_BASE64 } from './v2WasmData.js';
import type { V2Wasm } from '../hashes.js';

let loaded: V2Wasm | null = null;

export function loadV2WasmInline(): V2Wasm {
  if (loaded) return loaded;
  const bin = Uint8Array.from(atob(V2_WASM_BASE64), (c) => c.charCodeAt(0));
  const g = glue as unknown as V2Wasm & { initSync(o: { module: BufferSource }): unknown };
  g.initSync({ module: bin });
  loaded = g;
  return g;
}
