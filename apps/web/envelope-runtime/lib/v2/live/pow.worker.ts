/// <reference lib="webworker" />
/** WP10c (point 47b): the proof-of-work solver of the app, off the main thread (one solve per message). */
import { solvePow, type PowChallenge } from "@protocol-01/pool-core/envelope/pow";

self.onmessage = (e: MessageEvent<{ ch: PowChallenge; body: Uint8Array }>) => {
  try {
    const t0 = performance.now();
    const r = solvePow(e.data.ch, e.data.body);
    (self as unknown as Worker).postMessage({ header: r.header, iters: r.iters, ms: performance.now() - t0 });
  } catch (x) {
    (self as unknown as Worker).postMessage({ error: (x as Error).message });
  }
};
