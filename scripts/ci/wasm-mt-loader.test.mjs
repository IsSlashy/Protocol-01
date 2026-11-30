// Tests for packages/pool-core/src/prover/threadedLoader.ts, the loader of the threaded v2 blob, against the SHIPPED
// blob (packages/pool-core/wasm/p01_v2_mt_bg.wasm and its glue p01_v2_mt.js), with its pool workers on Node worker
// threads. Run: node --test scripts/ci/wasm-mt-loader.test.mjs
//
// Node 23.6 or later: the loader's .ts file is imported as it is (type annotations only, as Node strips them). No proof
// is made here, since the repository holds no witness fixture: what is proved, and that the proofs are the
// single-thread bytes, is the work of the threaded recipe and of the lane's wasm32 probe. Here: the loader's own
// contract on the real blob. A build loads and tears down; a glue is never run twice (D22 review F-A, 2026-11-28);
// any exception out of a proof drops the build (F-B); a dispose during the wait for the pool ends that wait (F-J).

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../..');
const WASM_DIR = join(REPO, 'packages/pool-core/wasm');
const loader = await import(pathToFileURL(join(REPO, 'packages/pool-core/src/prover/threadedLoader.ts')).href);
const BYTES = readFileSync(join(WASM_DIR, 'p01_v2_mt_bg.wasm'));

let imports = 0;
/** A freshly imported glue: the query string makes it a module instance of its own. */
const freshGlue = () => import(`${pathToFileURL(join(WASM_DIR, 'p01_v2_mt.js')).href}?test=${imports++}`);

const workers = { started: 0, exited: 0 };
/** A pool worker on a Node worker thread running `source` (the loader's MT_POOL_WORKER_SOURCE, or a test's). */
function nodeSpawn(source) {
  const w = new Worker(source, { eval: true });
  workers.started++;
  w.on('exit', () => workers.exited++);
  return {
    post: (m) => w.postMessage(m),
    onMessage: (h) => w.on('message', h),
    onError: (h) => w.on('error', h),
    terminate: () => w.terminate(),
  };
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const nonZero = (memory) => {
  const v = new Uint8Array(memory.buffer);
  let n = 0;
  for (let i = 0; i < v.length; i++) if (v[i] !== 0) n++;
  return n;
};
const builds = [];
const build = (glue, spawn = nodeSpawn) => {
  const b = loader.threadedBuild({ glue: () => glue, wasm: () => BYTES, spawn });
  builds.push(b);
  return b;
};
// A test that fails midway must not leave pool workers running (they would keep this process alive).
after(() => Promise.all(builds.map((b) => b.dispose())));
// Arguments the blob refuses before any proving work: an empty witness does not decode.
const REFUSED = [new Uint8Array(0), new Uint8Array(0), new Uint8Array(32), new Uint8Array(32), 61];

test('the shipped threaded blob loads on 4 threads, and dispose ends its pool workers and zero-fills its memory', { timeout: 60_000 }, async () => {
  const glue = await freshGlue();
  const before = { ...workers };
  const b = build(glue);
  const entry = await b.load(4);
  assert.equal(glue.mt_abi_version(), loader.MT_ABI_VERSION);
  assert.equal(glue.mt_pool_joined(), 3);
  assert.equal(glue.mt_pool_dead(), 0);
  const memory = glue.initSync().memory;
  assert.ok(memory.buffer instanceof SharedArrayBuffer, 'one shared memory for every thread');
  assert.ok(nonZero(memory) > 0);
  await b.dispose();
  assert.equal(nonZero(memory), 0, 'every byte of the shared memory is zero after dispose');
  await pause(100);
  assert.equal(workers.started - before.started, 3);
  assert.equal(workers.exited - before.exited, 3, 'every pool worker ended');
  assert.throws(() => entry.vjs_prove(...REFUSED), /not loaded/);
});

test('F-A: a second build on the same glue is refused: the glue keeps its first instance, which dispose zero-filled', { timeout: 60_000 }, async () => {
  const glue = await freshGlue();
  const first = build(glue);
  await first.load(2);
  await first.dispose();
  const before = workers.started;
  await assert.rejects(build(glue).load(2), /freshly imported glue/);
  assert.equal(workers.started, before, 'no pool worker was started for the refused build');
  // The same glue behind another object, and a glue that someone else has already started: refused too.
  await assert.rejects(build({ ...glue }).load(2), /freshly imported glue/);
  const started = await freshGlue();
  started.initSync({ module: new WebAssembly.Module(BYTES) });
  await assert.rejects(build(started).load(2), /freshly imported glue/);
});

test('F-B: a refusal of the blob drops the build: the next proof is refused by the loader and the memory is zero-filled', { timeout: 60_000 }, async () => {
  const glue = await freshGlue();
  const b = build(glue);
  const entry = await b.load(4);
  const memory = glue.initSync().memory;
  let refusal = null;
  try {
    entry.vjs_prove(...REFUSED);
  } catch (e) {
    refusal = e;
  }
  assert.ok(refusal instanceof Error && !(refusal instanceof WebAssembly.RuntimeError), `an Error of the blob, not a trap: ${refusal}`);
  assert.throws(() => entry.vjs_prove(...REFUSED), /not loaded/);
  // dispose() hands every caller the one teardown: it settles once the memory is zero-filled.
  await b.dispose();
  assert.equal(nonZero(memory), 0);
});

test('F-B: a JS exception out of the proving call (an engine stack overflow, an import that throws) drops the build', { timeout: 60_000 }, async () => {
  const real = await freshGlue();
  const overflow = new RangeError('Maximum call stack size exceeded');
  const glue = {
    ...real,
    vjs_prove_mt: () => {
      throw overflow;
    },
  };
  const b = build(glue);
  const entry = await b.load(4);
  const memory = real.initSync().memory;
  assert.throws(() => entry.vjs_prove(...REFUSED), (e) => e === overflow);
  assert.throws(() => entry.vjs_prove(...REFUSED), /not loaded/);
  await b.dispose();
  assert.equal(nonZero(memory), 0);
});

test('F-J: a dispose while load waits for the pool to join ends that wait at once, as dropped', { timeout: 60_000 }, async () => {
  const real = await freshGlue();
  let polls = 0;
  const glue = {
    ...real,
    mt_pool_joined: () => {
      polls++;
      return real.mt_pool_joined();
    },
  };
  // Pool workers that say ready and then never join the pool: load keeps polling mt_pool_joined.
  const silent = () => nodeSpawn("const { parentPort } = require('node:worker_threads'); parentPort.once('message', () => parentPort.postMessage({ ready: true })); setInterval(() => {}, 1000);");
  const b = build(glue, silent);
  const loading = b.load(3).then(
    () => 'loaded',
    (e) => e,
  );
  for (let i = 0; polls < 3 && i < 2_000; i++) await pause(5);
  assert.ok(polls >= 3, `load is in its wait for the pool (${polls} polls)`);
  const t0 = performance.now();
  const dropped = b.dispose();
  const atDispose = polls;
  const outcome = await loading;
  const ms = performance.now() - t0;
  assert.ok(outcome instanceof Error && /dropped/.test(outcome.message), `the load ends as dropped: ${outcome}`);
  assert.equal(polls, atDispose, 'no poll of the dropped instance after dispose');
  assert.ok(ms < 5_000, `the load ended ${Math.round(ms)} ms after dispose (the teardown's grace is ${loader.MT_DISPOSE_GRACE_MS} ms)`);
  await dropped;
});
