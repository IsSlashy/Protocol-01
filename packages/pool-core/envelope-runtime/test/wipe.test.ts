/**
 * The envelope runtime's single-thread v2 blob leaves nothing of the witness in its linear memory (scope item A6).
 *
 * The measurement of 2026-11-27 (run2 lane prover-d22, ZEROING) found 191 of 191 windows of the payment witness in the
 * memory of the blob before A6 (sha256 fdaf3076..., the bytes this runtime shipped until 2026-11-30) after one proof: it
 * wiped only the OS source's buffer. The A6 blob (sha256 4a6ef588..., built from feat/run2-prover 1378e011, shipped here
 * from bd8d028e) zeroes every heap block as it frees it and wipes the stack below every export that takes the caller's
 * data (v2/wasm/src/seal.rs on that branch). This file scans the memory of the blob the envelope pages prove with (the
 * inlined twin src/prover/v2WasmData.ts, the same bytes as wasm/p01_v2_bg.wasm) for the witness: 16-byte windows at
 * every 8-byte step, the near-constant ones left out, and so are the windows that are bytes of the module itself. Those
 * are public, in every instance's memory before any input: this fixture's tree is small, so most of the witness's
 * Merkle siblings are the empty-subtree roots, constants of the blob.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildAttempt, encodeStatement, planVjs } from '../src/vjs';
import { DEFAULT_POOL_PARAMS as P, PROFILE_V61 } from '../src/constants';
import { V2_WASM_BASE64 } from '../src/prover/v2WasmData';
import { builder, makeTree, makeWallet, rootCtx, tick, w } from './fixture';

interface Raw {
  memory: WebAssembly.Memory;
  __wbindgen_malloc(size: number, align: number): number;
  __wbindgen_free(ptr: number, size: number, align: number): void;
}
// `w` is the glue module itself (src/prover/inlineWasm.ts); its initSync returns the instance it already holds.
const raw = (w as unknown as { initSync(): Raw }).initSync();

// The module the fixture's `w` was instantiated from: the inlined twin. It must be the shipped file, byte for byte.
const blob = Buffer.from(V2_WASM_BASE64, 'base64');
const shipped = readFileSync(new URL('../wasm/p01_v2_bg.wasm', import.meta.url));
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
  it('the blob this file scans is the shipped file and the A6 build, with its pinned glue', () => {
    // The same pin as scripts/ci/wasm-repro-v2.mjs ENVELOPE (node --test scripts/ci/wasm-repro-v2.test.mjs).
    const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
    expect(blob.equals(shipped)).toBe(true);
    expect(sha(blob)).toBe('4a6ef588003917351ab043361c9c930c8cb25d32c0c6cc53551232b68131fd10');
    expect(sha(readFileSync(new URL('../wasm/p01_v2.js', import.meta.url)))).toBe('53a89f42ebc61cecc18b88b054801b83e0ccd3bad3c9028a6fe9916bbf3d5476');
  });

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
