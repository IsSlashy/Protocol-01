/** WP10c (point 47b): solve the relayer's proof of work in a Web Worker; one short-lived worker per solve. */
import type { PowChallenge } from "@protocol-01/pool-core/envelope/pow";

export function workerPowSolver(make: () => Worker = () => new Worker(new URL("./pow.worker.ts", import.meta.url), { type: "module" })) {
  return (ch: PowChallenge, body: Uint8Array): Promise<string> => new Promise((resolve, reject) => {
    const wk = make();
    wk.onmessage = (e: MessageEvent<{ header?: string; error?: string }>) => {
      wk.terminate();
      if (e.data.header) resolve(e.data.header); else reject(new Error(e.data.error ?? "pow"));
    };
    wk.onerror = (e) => { wk.terminate(); reject(new Error(e.message || "pow worker")); };
    wk.postMessage({ ch, body });
  });
}
