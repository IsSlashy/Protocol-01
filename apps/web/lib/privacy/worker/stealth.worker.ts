/// <reference lib="webworker" />
/**
 * Stealth worker entry — the ONLY place stealth secrets live in apps/web.
 *
 * Thin pipe around @protocol-01/pay-core's workerCore: Buffer polyfill for
 * @solana/web3.js, one `config` message wiring the RPC endpoint, then a
 * request/response envelope keyed by `id` so the main-thread client can
 * correlate concurrent calls. No crypto and no secret handling happen here.
 */
// FIRST import on purpose: installs the global Buffer before the pay-core /
// web3.js module graph evaluates (ESM hoisting would defeat an inline guard).
import './bufferPolyfill';

import { configureWorkerCore, handleWorkerRequest } from '@protocol-01/pay-core/worker/workerCore';
import type {
  SolanaWorkerConfig,
  WorkerRequest,
  WorkerResponse,
} from '@protocol-01/pay-core/worker/messages';
import { createReadRoute, ohttpReadRouteFromEnv, readRouteBase } from '@/lib/net/readRoute';
import {
  clearPoolState,
  configurePoolHandlers,
  handlePoolRequest,
  setPoolSeed,
  type PoolRequest,
  type PoolResponse,
} from './poolHandlers';

/**
 * The worker's configuration. `routedReads` (founder 2026-10-07 point 86): the app's reads go through our site (the
 * v2 read route, lib/net/readRoute.ts); the worker then builds the same route for its own Connections, so its reads
 * never reach a third-party RPC either.
 */
export type StealthWorkerConfig = SolanaWorkerConfig & { routedReads?: boolean };

/** Main thread -> worker. */
export type StealthWorkerIn =
  | { id: number; type: 'config'; cfg: StealthWorkerConfig }
  | { id: number; type: 'request'; req: WorkerRequest }
  | { id: number; type: 'pool'; req: PoolRequest };

/** Worker -> main thread. */
export type StealthWorkerOut =
  | { id: number; ok: true; res: WorkerResponse | PoolResponse | null }
  | { id: number; ok: false; error: string }
  /** Intermediate step of a long pool job; never terminal. */
  | { id: number; progress: string }
  /**
   * Partial RESULT of a long pool job; never terminal either. Today only
   * `poolScan` emits these: the blinded pass's notes, so the page can paint
   * tens of seconds before the legacy epoch search finishes. The payload marks
   * itself `complete: false`. Version skew is one-directional by construction —
   * the worker bundle's URL is pinned by the page bundle, so a page that
   * predates this variant also runs a worker that never sends it.
   */
  | { id: number; interim: PoolResponse };

function post(msg: StealthWorkerOut): void {
  (self as unknown as Worker).postMessage(msg);
}

self.onmessage = async (e: MessageEvent<StealthWorkerIn>) => {
  const msg = e.data;
  try {
    if (msg.type === 'config') {
      const { routedReads, ...cfg } = msg.cfg;
      const origin = (self as unknown as { location: Location }).location.origin;
      // the page's read route: our site, or the .onion under Tor (its sealed reads then go through the onion too)
      const base = readRouteBase(cfg.rpcUrl) ?? origin;
      const routed = routedReads ? createReadRoute({ origin: base, ohttp: ohttpReadRouteFromEnv(origin, base === origin ? null : base) }).fetch : undefined;
      configureWorkerCore({ ...cfg, fetch: routed });
      configurePoolHandlers(cfg.rpcUrl, routed);
      post({ id: msg.id, ok: true, res: null });
      return;
    }

    if (msg.type === 'pool') {
      const res = await handlePoolRequest(
        msg.req,
        (step) => post({ id: msg.id, progress: step }),
        (partial) => post({ id: msg.id, interim: partial }),
      );
      post({ id: msg.id, ok: true, res });
      return;
    }

    const res = await handleWorkerRequest(msg.req);

    // The pool's note secrets derive from the same wallet signature as the
    // stealth keys, so the seed is derived here, in the worker, at the moment
    // the signature arrives — it is never sent as a separate message and never
    // returns to the main thread.
    if (msg.req.kind === 'deriveMeta' && res.kind === 'deriveMeta') {
      setPoolSeed(res.identity.meta, msg.req.signature);
    }
    if (msg.req.kind === 'clearSessions') {
      clearPoolState();
    }

    post({ id: msg.id, ok: true, res });
  } catch (err) {
    post({ id: msg.id, ok: false, error: (err as Error).message || String(err) });
  }
};
