/**
 * RPC endpoints of the relayer and the bench (Node only). Every HTTP 429 answer
 * and its backoff is measured, together with any pacing the client applies to
 * stay under a limit: that sum is the RPC-limit wait of D-V19 reading (a),
 * published apart from the time without it. Confirmations go through a
 * WebSocket signature subscription at `confirmed`.
 */
import { Connection } from '@solana/web3.js';
import type { RpcLike } from './runner';

export interface RateMeter { count429: number; waitMs: number; paceMs: number }
export const newMeter = (): RateMeter => ({ count429: 0, waitMs: 0, paceMs: 0 });

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** A fetch that retries 429 answers with exponential backoff and charges the whole wait to the meter. */
export function rateAwareFetch(meter: () => RateMeter, base: FetchFn = fetch, opts: { minIntervalMs?: number; maxRetries?: number } = {}): FetchFn {
  let last = 0;
  return async (input, init) => {
    for (let attempt = 0; ; attempt++) {
      if (opts.minIntervalMs) {
        const gap = last + opts.minIntervalMs - Date.now();
        if (gap > 0) { meter().paceMs += gap; await new Promise((r) => setTimeout(r, gap)); }
        last = Date.now();
      }
      const t0 = Date.now();
      const res = await base(input, init);
      if (res.status !== 429 || attempt >= (opts.maxRetries ?? 8)) return res;
      const ra = Number(res.headers.get('retry-after'));
      const back = Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(8_000, 250 * 2 ** attempt);
      await new Promise((r) => setTimeout(r, back));
      const m = meter();
      m.count429 += 1;
      m.waitMs += Date.now() - t0;
    }
  };
}

/** An RpcLike over @solana/web3.js: HTTP through the metered fetch, confirmations over the WebSocket. */
export function connectionRpc(name: string, url: string, meter: () => RateMeter, wsUrl?: string, o: { pollMs?: number; timeoutMs?: number } = {}): RpcLike & { connection: Connection } {
  // WP10 devnet finding (run-live-3d): a confirmation the WebSocket never reported held a flow forever; the status
  // is polled too, and a transaction not confirmed by the deadline (past its blockhash life) fails the flow
  const pollMs = o.pollMs ?? 2_000;
  const timeoutMs = o.timeoutMs ?? 90_000;
  const connection = new Connection(url, {
    commitment: 'confirmed', wsEndpoint: wsUrl, disableRetryOnRateLimit: true,
    fetch: rateAwareFetch(meter) as unknown as typeof fetch,
  });
  return {
    name, connection,
    async latestBlockhash() { return connection.getLatestBlockhash('confirmed'); },
    // the RPC node rebroadcasts until the blockhash expires (a dropped transaction is common on devnet)
    async sendRaw(tx) { return connection.sendRawTransaction(tx, { skipPreflight: true }); },
    confirmed(signature) {
      return new Promise<void>((ok, fail) => {
        let done = false;
        let poll: ReturnType<typeof setTimeout> | undefined;
        const settle = (err: unknown, timeout = false) => {
          if (done) return;
          done = true;
          clearTimeout(poll); clearTimeout(deadline);
          void connection.removeSignatureListener(id).catch(() => {});
          if (timeout) fail(new Error(`tx ${signature}: not confirmed within ${timeoutMs} ms`));
          else if (err) fail(new Error(`tx ${signature}: ${JSON.stringify(err)}`));
          else ok();
        };
        const id = connection.onSignature(signature, (r) => settle(r.err), 'confirmed');
        const deadline = setTimeout(() => settle(null, true), timeoutMs);
        // status reads: a landing before the subscription, or one the WebSocket never reports (relayer side only)
        const read = () => {
          void connection.getSignatureStatus(signature).then((s) => {
            const v = s.value;
            if (v && (v.confirmationStatus === 'confirmed' || v.confirmationStatus === 'finalized')) settle(v.err);
          }).catch(() => {}).finally(() => { if (!done) poll = setTimeout(read, pollMs); });
        };
        read();
      });
    },
  };
}
