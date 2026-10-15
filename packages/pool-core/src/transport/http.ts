/**
 * Wallet-side transport to our relayer and our mirror (D-V17), browser-safe.
 * Every request is one of: the mirror's last completed epoch, one fixed window
 * by epoch number (the same windows for every wallet), the relayer's submitter
 * key, or one padded submission. No request carries a leaf index, commitment,
 * nullifier, tag or address of the wallet (M10). WP10c: the one status query names a job by the hash of the sender's
 * own statement, sent to the relayer that already received that statement (nothing new for it to learn).
 */
import type { MirrorClient } from '../sync';
import type { RelayerClient } from '../wallet/types';
import { SUBMISSION_BYTES } from '../relayer/submission';

export type FetchLike = (url: string, init?: { method?: string; body?: Uint8Array; headers?: Record<string, string> }) => Promise<{
  ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>; json(): Promise<unknown>;
}>;

export const MIRROR_PATH = '/api/v2/mirror';
export const RELAY_PATH = '/api/v2/relay';
export const MIGRATE_PATH = '/api/v2/migrate';
export const SWEEP_PATH = '/api/v2/sweep';

/** fix-2026-10-11 D1: a failed answer carries its HTTP status (wallet/core.ts refusalStatus: a refusal or not) */
export const httpError = (what: string, status: number): Error => Object.assign(new Error(`${what}: HTTP ${status}`), { status });

async function bytes(r: Awaited<ReturnType<FetchLike>>, what: string): Promise<Uint8Array> {
  if (!r.ok) throw httpError(what, r.status);
  return new Uint8Array(await r.arrayBuffer());
}

export function httpMirror(base: string, fetchFn: FetchLike, o: { retryMs?: number } = {}): MirrorClient {
  // WP10c (live flood 2026-10-06): a busy mirror (503) or a dropped connection is tried again, 3 times at most.
  // Production 2026-10-07 14:11Z: the worker's ?last=1 answered 500 once (its finalized-slot read failed) and the wallet's
  // sync stopped on it: every 5xx is tried again, ?last=1 included.
  const retry = async (url: string): Promise<Awaited<ReturnType<FetchLike>>> => {
    for (let k = 0; ; k++) {
      try {
        const r = await fetchFn(url);
        if (r.status < 500 || k >= 3) return r;
      } catch (e) { if (k >= 3) throw e; }
      await new Promise((ok) => setTimeout(ok, (o.retryMs ?? 1_000) * 2 ** k));
    }
  };
  return {
    async lastCompletedEpoch() {
      const r = await retry(`${base}${MIRROR_PATH}?last=1`);
      if (!r.ok) throw new Error(`mirror: HTTP ${r.status}`);
      const j = (await r.json()) as { epoch: string };
      return BigInt(j.epoch);
    },
    async window(e) {
      return bytes(await retry(`${base}${MIRROR_PATH}?epoch=${e.toString()}`), 'mirror window');
    },
  };
}

export function httpRelayer(base: string, fetchFn: FetchLike): RelayerClient {
  // speed2-2026-10-15 item 3: one read of the key however many ask at once; a failed read is asked again
  let submitter: Promise<Uint8Array> | null = null;
  return {
    async submitter() {
      const p = submitter ??= fetchFn(`${base}${RELAY_PATH}`).then((r) => bytes(r, 'relayer key'));
      p.catch(() => { if (submitter === p) submitter = null; });
      const key = await p;
      if (key.length !== 32) throw new Error('relayer key: 32 bytes');
      return key;
    },
    async submit(body) {
      if (body.length !== SUBMISSION_BYTES) throw new Error('submission size');
      return bytes(await fetchFn(`${base}${RELAY_PATH}`, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream' } }), 'relayer ack');
    },
    async status(id) {
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('job id');
      const r = await fetchFn(`${base}/api/v2/status?id=${id}`);
      if (!r.ok) throw new Error(`relayer status: HTTP ${r.status}`);
      return (await r.json()) as { state: string; reason?: string; position?: number };
    },
    async migrate(body) {
      return bytes(await fetchFn(`${base}${MIGRATE_PATH}`, { method: 'POST', body, headers: { 'content-type': 'application/json' } }), 'relayer ack');
    },
    async sweep(body) {
      return bytes(await fetchFn(`${base}${SWEEP_PATH}`, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream' } }), 'relayer ack');
    },
  };
}
