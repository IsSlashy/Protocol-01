/**
 * Wallet-side transport to our relayer and our mirror (D-V17), browser-safe.
 * Every request is one of: the mirror's last completed epoch, one fixed window
 * by epoch number (the same windows for every wallet), the relayer's submitter
 * key, or one padded submission. No request carries a leaf index, commitment,
 * nullifier, tag or address of the wallet (M10); there is no status query.
 */
import type { MirrorClient } from '../sync.js';
import type { RelayerClient } from '../wallet/types.js';
import { SUBMISSION_BYTES } from '../relayer/submission.js';

export type FetchLike = (url: string, init?: { method?: string; body?: Uint8Array; headers?: Record<string, string> }) => Promise<{
  ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>; json(): Promise<unknown>;
}>;

export const MIRROR_PATH = '/api/v2/mirror';
export const RELAY_PATH = '/api/v2/relay';
export const MIGRATE_PATH = '/api/v2/migrate';
export const SWEEP_PATH = '/api/v2/sweep';

async function bytes(r: Awaited<ReturnType<FetchLike>>, what: string): Promise<Uint8Array> {
  if (!r.ok) throw new Error(`${what}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

export function httpMirror(base: string, fetchFn: FetchLike): MirrorClient {
  return {
    async lastCompletedEpoch() {
      const r = await fetchFn(`${base}${MIRROR_PATH}?last=1`);
      if (!r.ok) throw new Error(`mirror: HTTP ${r.status}`);
      const j = (await r.json()) as { epoch: string };
      return BigInt(j.epoch);
    },
    async window(e) {
      return bytes(await fetchFn(`${base}${MIRROR_PATH}?epoch=${e.toString()}`), 'mirror window');
    },
  };
}

export function httpRelayer(base: string, fetchFn: FetchLike): RelayerClient {
  let submitter: Uint8Array | null = null;
  return {
    async submitter() {
      if (!submitter) submitter = await bytes(await fetchFn(`${base}${RELAY_PATH}`), 'relayer key');
      if (submitter.length !== 32) throw new Error('relayer key: 32 bytes');
      return submitter;
    },
    async submit(body) {
      if (body.length !== SUBMISSION_BYTES) throw new Error('submission size');
      return bytes(await fetchFn(`${base}${RELAY_PATH}`, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream' } }), 'relayer ack');
    },
    async migrate(body) {
      return bytes(await fetchFn(`${base}${MIGRATE_PATH}`, { method: 'POST', body, headers: { 'content-type': 'application/json' } }), 'relayer ack');
    },
    async sweep(body) {
      return bytes(await fetchFn(`${base}${SWEEP_PATH}`, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream' } }), 'relayer ack');
    },
  };
}
