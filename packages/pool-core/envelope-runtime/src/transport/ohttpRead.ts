/**
 * Chain reads over Oblivious HTTP (founder 2026-10-07 point 86: no user IP may reach Helius). Browser-safe.
 *
 * The wallet seals each JSON-RPC read to our gateway's key (RFC 9458) and posts it to our site's read relay
 * (OHTTP_READ_PATH): the site sees the IP and a sealed body, not the read; the gateway (the durable worker) opens it
 * and asks the RPC, so it sees the read but only the site's address; the RPC provider sees only the worker. Nothing
 * here is new cryptography: the same encapsulation as the submissions (transport/ohttp.ts), on its own route so a
 * read needs no proof of work (the site limits reads per address, as the relay of RFC 9458 does).
 *
 * Sizes: the inner request is padded with zeros (RFC 9292 padding) to a multiple of READ_REQUEST_UNIT, so a getSlot,
 * a wallet's own history and a signed deposit leave as the same number of bytes; the gateway pads the inner response
 * to responseBucket(). A batch above the server's bound (READ_MAX_BATCH) is sent in parts, one after the other, and
 * joined back in order. Same operator caveat as the submissions: the site and the worker are both ours, so the split
 * holds while their records are never joined; neither keeps one.
 */
import { decodeKeyConfig, encapsulateRequest, keyConfigPin, MEDIA_REQ, type FixedForTest } from '../../../src/ohttp/index';
import { decodeResponse, encodeRequest } from '../../../src/ohttp/bhttp';
import { READ_MAX_BATCH } from '../server/read';
import { relayerEndpointOk, type OhttpRoute } from './ohttp';
import type { FetchLike } from './http';

/** the read the gateway answers (the same path as the site's plain read proxy) */
export const READ_PATH = '/api/v2/read';
/** the site's read relay and the worker's read gateway */
export const OHTTP_READ_PATH = '/api/v2/ohttp-read';
/** the site proves to the worker that a read comes through it (server/read.ts readRelayToken) */
export const READ_RELAY_HEADER = 'x-styx-read-relay';
/**
 * F10 (verify3, team-lead 2026-10-16): the worker's short-link store generation (server/links.ts), 32 hex characters,
 * carried by the gateway in the padding every sealed read answer already has (handlers.ts handleOhttpRead), so every
 * wallet learns it from the reads it makes anyway: no request of its own, no size change.
 */
export const LINK_GENERATION_HEADER = 'x-styx-links-gen';
/** a read leaves the client as a multiple of this many bytes of inner request (one unit for every read the app makes) */
export const READ_REQUEST_UNIT = 2048;
const RESPONSE_MIN = 1024;
const RESPONSE_STEP = 65_536;

/** The padded size of an inner response: 1 KiB at least, then powers of two up to 64 KiB, then steps of 64 KiB. */
export function responseBucket(n: number): number {
  if (n <= RESPONSE_MIN) return RESPONSE_MIN;
  if (n <= RESPONSE_STEP) {
    let b = RESPONSE_MIN;
    while (b < n) b *= 2;
    return b;
  }
  return Math.ceil(n / RESPONSE_STEP) * RESPONSE_STEP;
}

/** b followed by zeros up to len bytes (a known-length binary HTTP message ignores them) */
export function padZeros(b: Uint8Array, len: number): Uint8Array {
  if (b.length >= len) return b;
  const out = new Uint8Array(len);
  out.set(b);
  return out;
}

/** The site has no read relay, or the gateway no read path (an older worker): the app falls back and says so. */
export class ReadRouteMissing extends Error {
  readonly code = 'read-route-missing';
}

export interface ReadReply { status: number; body: string }
/** one JSON-RPC request text in, the HTTP status and the JSON-RPC answer text out */
export type JsonRpcReader = (jsonText: string) => Promise<ReadReply>;

/** A batch longer than the server's bound goes in parts, one after the other, joined back in order. */
export function batched(one: JsonRpcReader, max = READ_MAX_BATCH): JsonRpcReader {
  return async (text) => {
    let parsed: unknown = null;
    try { parsed = JSON.parse(text); } catch { /* not ours to judge: the server refuses it */ }
    if (!Array.isArray(parsed) || parsed.length <= max) return one(text);
    const out: unknown[] = [];
    for (let i = 0; i < parsed.length; i += max) {
      const r = await one(JSON.stringify(parsed.slice(i, i + max)));
      if (r.status !== 200) return r;
      const part = JSON.parse(r.body) as unknown;
      if (!Array.isArray(part)) return r;
      out.push(...part);
    }
    return { status: 200, body: JSON.stringify(out) };
  };
}

/** Reads sealed to the gateway's pinned key, posted to the relay; `onGeneration` gets the short-link store generation. */
export function ohttpReader(r: OhttpRoute, fetchFn: FetchLike, fixed?: FixedForTest, o: { onGeneration?: (g: string) => void } = {}): JsonRpcReader {
  if (keyConfigPin(r.keyConfig) !== r.pin.toLowerCase()) throw new Error('OHTTP key config does not match the pinned key');
  if (!relayerEndpointOk(r.relayUrl)) throw new Error('OHTTP read relay URL refused');
  const cfg = decodeKeyConfig(r.keyConfig);
  const te = new TextEncoder();
  const td = new TextDecoder();
  return batched(async (text) => {
    const inner = encodeRequest({ method: 'POST', scheme: 'https', authority: r.authority, path: READ_PATH, headers: [['content-type', 'application/json']], body: te.encode(text) });
    const padded = padZeros(inner, Math.ceil(inner.length / READ_REQUEST_UNIT) * READ_REQUEST_UNIT);
    const { encRequest, openResponse } = await encapsulateRequest(cfg, padded, fixed);
    const res = await fetchFn(r.relayUrl, { method: 'POST', body: encRequest, headers: { 'content-type': MEDIA_REQ } });
    if (res.status === 404) throw new ReadRouteMissing('this site has no OHTTP read relay');
    // a busy or limited relay: its status goes back to the caller, which retries (web3.js retries a 429 itself)
    if (!res.ok) return { status: res.status, body: JSON.stringify({ error: `read relay: HTTP ${res.status}` }) };
    const out = decodeResponse(await openResponse(new Uint8Array(await res.arrayBuffer())));
    if (out.status === 404) throw new ReadRouteMissing('the gateway has no read path');
    const gen = out.headers.find(([k]) => k === LINK_GENERATION_HEADER)?.[1];
    if (o.onGeneration && gen && /^[0-9a-f]{32}$/.test(gen)) o.onGeneration(gen);
    return { status: out.status, body: td.decode(out.body) };
  });
}

/**
 * speed2-2026-10-15 item 4: the job status of the OHTTP route (the plain route has its own, relayer/index.ts status).
 * It is asked as one more sealed read, so it needs no proof of work and leaves and comes back at the size of any read
 * (the gateway answers it itself, never the RPC: server/handlers.ts handleOhttpRead). The worker learns a job id it
 * already holds, without the IP; the site sees one more sealed read from an IP that just sealed a submission.
 */
export const JOB_STATUS_METHOD = 'styxJobStatus';
export interface JobStatusAnswer { state: string; position?: number; reason?: string; signature?: string }

/** the job's status through a sealed reader, or null when the route cannot tell (an error, an older worker) */
export async function sealedJobStatus(reader: JsonRpcReader, id: string): Promise<JobStatusAnswer | null> {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('job id');
  const r = await reader(JSON.stringify({ jsonrpc: '2.0', id: 1, method: JOB_STATUS_METHOD, params: [id] }));
  if (r.status !== 200) return null;
  let j: { result?: JobStatusAnswer | null };
  try { j = JSON.parse(r.body) as typeof j; } catch { return null; }
  return j.result && typeof j.result.state === 'string' ? j.result : null;
}

/** Reads posted plainly to the site's read proxy: the site sees the IP and the read; the RPC sees only the site. */
export function plainReader(url: string, fetchFn: FetchLike): JsonRpcReader {
  const te = new TextEncoder();
  const td = new TextDecoder();
  return batched(async (text) => {
    const res = await fetchFn(url, { method: 'POST', body: te.encode(text), headers: { 'content-type': 'application/json' } });
    return { status: res.status, body: td.decode(new Uint8Array(await res.arrayBuffer())) };
  });
}
