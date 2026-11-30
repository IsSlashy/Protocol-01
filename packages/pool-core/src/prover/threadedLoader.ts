/**
 * The loader of the threaded v2 prover build (founder decisions D22 and D38; run2 lane prover-d22, 2026-11-27).
 *
 * The threaded blob (crate v2/wasm-mt, files wasm/p01_v2_mt_bg.wasm and wasm/p01_v2_mt.js, recipe
 * scripts/ci/wasm-repro-v2-mt.mjs) is a second file beside the single-thread blob, which stays what every page that is
 * not cross-origin isolated proves with. This module starts it: one instance on the prover worker's thread, and one Web
 * Worker per extra thread, all on one shared WebAssembly memory. `threadedBuild(deps)` has the shape the prover
 * worker's runtime expects of a threaded build (`available`, `load(threads)`, `dispose()`).
 *
 * This file imports nothing, so that a client bundle takes it only where it is asked for, and Node can run it as it is.
 * It never reads `navigator.hardwareConcurrency`: the thread count is the caller's, and D38 fixes one count for every
 * client (MT_THREADS).
 *
 * A pool worker runs MT_POOL_WORKER_SOURCE, a script with no import: it instantiates the module it is handed on the
 * shared memory, with every imported function replaced by one that throws (a pool thread only computes: it never draws
 * randomness and never calls into JavaScript), and blocks inside the blob's `mt_worker_entry` until the pool shuts
 * down. No file is fetched per thread.
 *
 * Failure: a pool thread whose call traps reports itself to the blob (`mt_worker_died`); the proof in flight still
 * completes on the other threads, and this loader then drops the build, so the next proof is refused here and the
 * runtime goes back to the single-thread blob. Any exception out of `vjs_prove` drops the build before it is rethrown:
 * a trap leaves the instance where it stopped, a JS exception (an import that threw, an engine stack overflow) abandons
 * the blob's frames in the same way (the pool's job lock and the proof's heap with them), and a refusal of the blob (a
 * witness it does not accept) is not told apart from those (D22 review F-B, 2026-11-28). So after a refusal too the
 * next proof goes to the single-thread blob.
 *
 * One glue per build: a wasm-bindgen glue keeps the first instance it was given (its `initSync` returns that one ever
 * after), and `dispose()` zero-fills that instance's memory. Each `threadedBuild` therefore needs a freshly imported
 * glue module; `load` refuses a glue that already ran a build, or that already holds an instance (D22 review F-A).
 *
 * What is zeroed: the blob zeroes its heap blocks as they are freed, the stack of every thread after its work and the
 * OS source's scratch (v2/wasm-mt/src/wipe.rs). Nothing of that runs after a trap, so `dispose()` ends the pool workers
 * and then fills the whole shared memory with zeros. Not zeroed by this file: the caller's own copy of the witness.
 * `dispose()` hands every caller the one teardown: it settles when the pool workers are ended and the memory is zero.
 */

/** One thread count for every client (D38); the runtime's PROVER_THREAD_COUNT. Measured in Chrome and Node on one machine (A2, 2026-11-28). */
export const MT_THREADS = 4;

/** A pool thread's stack, in bytes (a multiple of 65,536). The proving thread's stack is the blob's own, 1 MiB too. */
export const MT_THREAD_STACK_BYTES = 1 << 20;

/** The interface version of the threaded blob this loader drives. */
export const MT_ABI_VERSION = 1;

/** How long `dispose()` waits for the pool workers to leave by themselves before it terminates them, in ms. */
export const MT_DISPOSE_GRACE_MS = 1_000;

/** The wasm-bindgen glue of the threaded blob (wasm/p01_v2_mt.js). */
export interface MtGlue {
  initSync(o: { module: WebAssembly.Module; memory?: WebAssembly.Memory }): { memory: WebAssembly.Memory };
  mt_abi_version(): number;
  vjs_prove_mt(witness: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array, profile: number): Uint8Array;
  mt_pool_joined(): number;
  mt_pool_dead(): number;
  mt_pool_shutdown(): void;
}

/** One pool worker, as the loader needs it. */
export interface MtPoolWorker {
  post(message: unknown): void;
  onMessage(handler: (data: unknown) => void): void;
  onError(handler: (error: unknown) => void): void;
  terminate(): void | Promise<unknown>;
}

export interface MtDeps {
  /** The threaded glue, imported lazily and freshly for this build (one glue module runs one build: see above). */
  glue(): MtGlue | Promise<MtGlue>;
  /** The threaded blob: its bytes, or a compiled module. */
  wasm(): BufferSource | WebAssembly.Module | Promise<BufferSource | WebAssembly.Module>;
  /** Start one worker that runs `source` (MT_POOL_WORKER_SOURCE). In a browser: `webSpawn`. */
  spawn(source: string): MtPoolWorker;
  /** A shared memory to use in place of the module's default (tests: a smaller maximum). */
  memory?: WebAssembly.Memory;
}

/** The loaded build's proving entry: `vjs_prove` of the single-thread blob, same arguments, same proof. */
export interface MtEntry {
  vjs_prove(witness: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array, profile: number): Uint8Array;
}

export interface MtBuild {
  readonly available: true;
  load(threads: number): Promise<MtEntry>;
  dispose(): Promise<void>;
}

/**
 * The whole script of a pool worker (a classic script, no import; it also runs in a Node worker thread). Messages to
 * the loader: { ready } once the instance is started, then { exit } when `mt_worker_entry` returned (shutdown) or
 * { died } when it trapped (the blob has been told), or { failed } when the instance could not be started.
 */
export const MT_POOL_WORKER_SOURCE = `(function () {
  var nodePort = null;
  if (typeof self === 'undefined' || typeof self.postMessage !== 'function') nodePort = require('node:worker_threads').parentPort;
  function post(m) { if (nodePort) nodePort.postMessage(m); else self.postMessage(m); }
  function run(d) {
    var inst = null;
    var imports = {};
    WebAssembly.Module.imports(d.module).forEach(function (im) {
      var ns = imports[im.module] || (imports[im.module] = {});
      if (im.kind === 'memory') {
        ns[im.name] = d.memory;
      } else if (im.kind === 'function' && im.name === '__wbindgen_init_externref_table') {
        ns[im.name] = function () {
          var t = inst.exports.__wbindgen_externrefs;
          var o = t.grow(4);
          t.set(0, undefined); t.set(o, undefined); t.set(o + 1, null); t.set(o + 2, true); t.set(o + 3, false);
        };
      } else if (im.kind === 'function') {
        ns[im.name] = function () { throw new Error('a pool thread called the import ' + im.name); };
      } else {
        throw new Error('unexpected import ' + im.kind + ' ' + im.name);
      }
    });
    inst = new WebAssembly.Instance(d.module, imports);
    inst.exports.__wbindgen_start(d.stack);
    post({ ready: true });
    try {
      inst.exports.mt_worker_entry();
    } catch (e) {
      try { inst.exports.mt_worker_died(); } catch (e2) {}
      post({ died: String(e) });
      return;
    }
    post({ exit: true });
  }
  function guarded(d) { try { run(d); } catch (e) { post({ failed: String(e) }); } }
  if (nodePort) nodePort.once('message', guarded);
  else self.onmessage = function (ev) { self.onmessage = null; guarded(ev.data); };
})();
`;

/** A pool worker in a browser: a classic Worker from a Blob URL of `source`, so that no file is fetched for it. */
export function webSpawn(source: string): MtPoolWorker {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const w = new Worker(url);
  return {
    post: (m) => w.postMessage(m),
    onMessage: (h) => w.addEventListener('message', (ev) => h((ev as MessageEvent).data)),
    onError: (h) => {
      w.addEventListener('error', h);
      w.addEventListener('messageerror', h);
    },
    terminate: () => {
      w.terminate();
      URL.revokeObjectURL(url);
    },
  };
}

type State = 'new' | 'loading' | 'ready' | 'disposed';

/** Every glue a build has taken: their instance is the old one, zero-filled by its build's `dispose` (F-A). */
const usedGlue = new WeakSet<object>();

/** A wasm-bindgen glue answers its exports once it holds an instance; before, they throw (there is none). */
function holdsInstance(g: MtGlue): boolean {
  try {
    g.mt_abi_version();
    return true;
  } catch {
    return false;
  }
}

/** The threaded build over `deps`. `load` is taken once; after `dispose` every call refuses. */
export function threadedBuild(deps: MtDeps): MtBuild {
  let state: State = 'new';
  let glue: MtGlue | null = null;
  let memory: WebAssembly.Memory | null = null;
  let workers: MtPoolWorker[] = [];
  let exited: Promise<unknown>[] = [];
  let starting: ((e: Error) => void)[] = [];
  let degraded = false;

  let teardown: Promise<void> | null = null;

  const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  function startWorker(module: WebAssembly.Module, mem: WebAssembly.Memory): Promise<void> {
    const w = deps.spawn(MT_POOL_WORKER_SOURCE);
    workers.push(w);
    let left: () => void = () => {};
    exited.push(new Promise<void>((r) => (left = r)));
    return new Promise<void>((ready, failed) => {
      starting.push(failed);
      w.onMessage((data) => {
        const m = data as { ready?: boolean; exit?: boolean; died?: string; failed?: string };
        if (m.ready) return ready();
        if (!m.exit) degraded = true;
        left();
        failed(new Error(`a pool worker of the threaded build ${m.exit ? 'left' : `failed: ${m.died ?? m.failed}`}`));
      });
      w.onError((e) => {
        degraded = true;
        left();
        failed(e instanceof Error ? e : new Error('a pool worker of the threaded build raised an error'));
      });
      w.post({ module, memory: mem, stack: MT_THREAD_STACK_BYTES });
    });
  }

  /** The one teardown of this build: every call, the first and the later ones, gets the same promise. */
  function dispose(): Promise<void> {
    if (!teardown) teardown = end();
    return teardown;
  }

  async function end(): Promise<void> {
    state = 'disposed';
    const [g, mem, ws, gone, pending] = [glue, memory, workers, exited, starting];
    glue = null;
    memory = null;
    workers = [];
    exited = [];
    starting = [];
    // A load still waiting for a pool worker ends here (a worker that already answered ignores this).
    for (const fail of pending) fail(new Error('the threaded build was dropped while it loaded'));
    // Let the pool workers leave their loop (a worker in the middle of a chunk ends it first), then end them all.
    try {
      g?.mt_pool_shutdown();
    } catch {
      /* an instance that trapped: the workers are terminated below */
    }
    if (ws.length > 0) await Promise.race([Promise.all(gone), pause(MT_DISPOSE_GRACE_MS)]);
    for (const w of ws) {
      try {
        await w.terminate();
      } catch {
        /* already gone */
      }
    }
    // Every byte the build ever held: nothing in the blob ran after a trap.
    if (mem) new Uint8Array(mem.buffer).fill(0);
  }

  function vjs_prove(witness: Uint8Array, pub: Uint8Array, deployment: Uint8Array, submitter: Uint8Array, profile: number): Uint8Array {
    if (state !== 'ready' || !glue) throw new Error('the threaded build is not loaded');
    if (degraded) {
      void dispose();
      throw new Error('the threaded build lost a pool worker');
    }
    let proof: Uint8Array;
    try {
      proof = glue.vjs_prove_mt(witness, pub, deployment, submitter, profile);
    } catch (e) {
      // Whatever was thrown, the build is over (see the file's comment, Failure).
      void dispose();
      throw e;
    }
    // A pool thread died during this proof: the proof is whole (its stage ran again on this thread), the build is not.
    if (glue.mt_pool_dead() > 0) void dispose();
    return proof;
  }

  async function load(threads: number): Promise<MtEntry> {
    if (state !== 'new') throw new Error('the threaded build loads once');
    if (!Number.isInteger(threads) || threads < 1 || threads > 64) throw new Error(`threads must be 1 to 64, got ${threads}`);
    state = 'loading';
    try {
      const g = await deps.glue();
      if (usedGlue.has(g) || holdsInstance(g)) {
        throw new Error('this glue already holds an instance: each threaded build needs a freshly imported glue');
      }
      usedGlue.add(g);
      const blob = await deps.wasm();
      if ((state as State) === 'disposed') throw new Error('the threaded build was dropped while it loaded');
      const module = blob instanceof WebAssembly.Module ? blob : new WebAssembly.Module(blob);
      const exports = g.initSync({ module, memory: deps.memory });
      glue = g;
      memory = exports.memory;
      if (g.mt_abi_version() !== MT_ABI_VERSION) throw new Error('the threaded blob has another interface version');
      await Promise.all(Array.from({ length: threads - 1 }, () => startWorker(module, exports.memory)));
      // `ready` comes just before a worker enters the pool: wait until the blob counts them all.
      for (let i = 0; ; i++) {
        // A dispose meanwhile: the instance is being zero-filled, never call it again (D22 review F-J).
        if ((state as State) === 'disposed') throw new Error('the threaded build was dropped while it loaded');
        if (g.mt_pool_joined() >= threads - 1) break;
        if (i >= 5_000 || degraded || g.mt_pool_dead() > 0) throw new Error('the pool of the threaded build did not start');
        await pause(1);
      }
      if ((state as State) === 'disposed') throw new Error('the threaded build was dropped while it loaded');
      state = 'ready';
      return { vjs_prove };
    } catch (e) {
      await dispose();
      throw e;
    }
  }

  return { available: true, load, dispose };
}
