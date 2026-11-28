/**
 * The single-thread v2 blob leaves nothing of the witness in its linear memory (scope item A6, 2026-11-28).
 *
 * The measurement of 2026-11-27 (logs/run2/prover-d22/RESULTS.txt, ZEROING) found 191 of 191 windows of the payment
 * witness in the blob's memory after one proof: the blob wiped only the OS source's buffer. Since A6 the blob zeroes
 * every heap block as it frees it and wipes the stack below every export that takes the caller's data
 * (v2/wasm/src/seal.rs). This file scans the memory of the blob the tests prove with, the shipped one
 * (packages/pool-core/wasm/p01_v2_bg.wasm), for the witness: 16-byte windows at every 8-byte step, the near-constant
 * ones left out (as the lane's scan, run2/prover-d22/mt-scan.mjs), and so are the windows that are bytes of the module
 * itself. Those are public, in every instance's memory before any input: this fixture's tree is small, so most of the
 * witness's Merkle siblings are the empty-subtree roots, constants of the blob (83 of 196 windows on 2026-11-28).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-ignore: generated wasm-bindgen glue (types in p01_v2.d.ts); the same module instance as the fixture's `w`
import * as glue from '../wasm/p01_v2';
import { buildAttempt, encodeStatement, planVjs } from '../src/vjs.js';
import { DEFAULT_POOL_PARAMS as P, PROFILE_V61 } from '../src/constants.js';
import { wasmPath } from '../src/prover/nodeWasm.js';
import { builder, makeTree, makeWallet, rootCtx, tick, w } from './fixture.js';

interface Raw {
  memory: WebAssembly.Memory;
  __wbindgen_malloc(size: number, align: number): number;
  __wbindgen_free(ptr: number, size: number, align: number): void;
}
// The glue's initSync returns the instance it already holds (the one `w` proves with).
const raw = (glue as unknown as { initSync(): Raw }).initSync();

// The module the fixture's `w` was instantiated from (src/prover/nodeWasm.ts reads this file).
const blob = readFileSync(wasmPath());
const distinct = (b: Uint8Array) => new Set(b).size;
function windowsOf(bytes: Uint8Array, size = 16, step = 8): Buffer[] {
  const seen = new Set<string>();
  const out: Buffer[] = [];
  for (let i = 0; i + size <= bytes.length; i += step) {
    const win = Buffer.from(bytes.subarray(i, i + size));
    const hex = win.toString('hex');
    if (distinct(win) < size * 0.6 || seen.has(hex) || blob.indexOf(win) >= 0) continue;
    seen.add(hex);
    out.push(win);
  }
  return out;
}
/** How many of `windows` are somewhere in the blob's memory now. */
function found(windows: Buffer[]): number {
  const mem = Buffer.from(raw.memory.buffer, 0, raw.memory.buffer.byteLength);
  return windows.filter((win) => mem.indexOf(win) >= 0).length;
}

async function attempt() {
  const wal = makeWallet();
  const { tree, notes } = makeTree(wal, [1_000_000_000n]);
  const ctx = builder(wal);
  const plan = planVjs(notes, { kind: 'exit', recipient: new Uint8Array(32).fill(3), amount: 100_000_000n }, P, 'p');
  // buildAttempt hands the witness to the blob twice: vjs_derive_public and vjs_check.
  const a = await buildAttempt(ctx, plan, rootCtx(tree));
  return { ctx, a, pub: encodeStatement(a.statement) };
}

describe('single-thread v2 blob: what it leaves in its memory (A6)', () => {
  it('control: the scan finds bytes held in the blob, and a block the blob frees is zero', async () => {
    const { a } = await attempt();
    const wins = windowsOf(a.witness);
    expect(wins.length).toBeGreaterThan(80);
    const size = 4_096;
    const ptr = raw.__wbindgen_malloc(size, 1);
    const block = new Uint8Array(raw.memory.buffer, ptr, size);
    block.fill(0xa5);
    block.set(a.witness, 64);
    expect(found(wins), `${wins.length} windows of the witness`).toBe(wins.length);
    raw.__wbindgen_free(ptr, size, 1);
    // The allocator writes its own words at the start of a freed block (dlmalloc: at most 24 bytes of links).
    const after = new Uint8Array(raw.memory.buffer, ptr + 32, size - 32);
    expect(after.filter((b) => b !== 0).length, `of ${size - 32} bytes`).toBe(0);
    expect(found(wins), `${wins.length} windows of the witness`).toBe(0);
  });

  it('nothing of the witness after vjs_derive_public and vjs_check', async () => {
    const { a } = await attempt();
    const wins = windowsOf(a.witness);
    expect(found(wins), `${wins.length} windows of the witness`).toBe(0);
  });

  it('nothing of the witness after a proof, and the proof verifies', async () => {
    const { ctx, a, pub } = await attempt();
    const wins = windowsOf(a.witness);
    await tick();
    const proof = w.vjs_prove(a.witness, pub, ctx.deployment, ctx.submitter, PROFILE_V61);
    expect(w.vjs_verify(proof, pub, ctx.deployment, ctx.submitter, PROFILE_V61)).toBe(true);
    expect(found(wins), `${wins.length} windows of the witness`).toBe(0);
  }, 600_000);

  it('nothing of a refused witness after its refusal', async () => {
    const { ctx, a, pub } = await attempt();
    const bad = a.witness.slice();
    bad[40] ^= 1; // a canonical limb still: decoded, then refused by the relation check
    let refusal: unknown = null;
    try {
      w.vjs_prove(bad, pub, ctx.deployment, ctx.submitter, PROFILE_V61);
    } catch (e) {
      refusal = e;
    }
    expect(refusal instanceof Error && !(refusal instanceof WebAssembly.RuntimeError)).toBe(true);
    expect(String((refusal as Error).message)).toMatch(/witness outside the relation/);
    const wins = windowsOf(bad);
    expect(found(wins), `${wins.length} windows of the refused witness`).toBe(0);
  }, 600_000);
});
