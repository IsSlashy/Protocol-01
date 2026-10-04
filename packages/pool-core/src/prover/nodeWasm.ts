/**
 * Node loader of the v2 blob (tests, the relayer's pre-upload verification,
 * the bench, the merchant draw service). Never imported by a client bundle.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { V2Wasm } from '../hashes.js';
// @ts-ignore: generated wasm-bindgen glue (types in p01_v2.d.ts)
import * as glue from '../../wasm/p01_v2.js';

let loaded: V2Wasm | null = null;

export function wasmPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '../../wasm/p01_v2_bg.wasm');
}

export function loadV2WasmNode(): V2Wasm {
  if (loaded) return loaded;
  const g = glue as unknown as V2Wasm & { initSync(o: { module: BufferSource }): unknown };
  g.initSync({ module: readFileSync(wasmPath()) });
  loaded = g;
  return g;
}
