/**
 * The wallet's route to our relayer (founder decision 2026-10-04 points 9 and
 * 10): through a configurable third-party Oblivious HTTP relay when one is set
 * (the relay sees the IP, not the content; our gateway sees the content, not
 * the IP), plainly otherwise, and then the wallet says so before it sends.
 * Which OHTTP relay provider to use, its terms and its cost are an open
 * founder item: this code is provider-agnostic. Chain reads take their own
 * OHTTP route (transport/ohttpRead.ts, point 86); the mirror windows are the
 * same bytes for every wallet.
 */
import type { RelayerClient } from '../wallet/types';
import { isNotReadyBody, NOT_READY_STATUS, SUBMISSION_BYTES } from '../relayer/submission';
import { decodeKeyConfig, encapsulateRequest, keyConfigPin, MEDIA_REQ, type FixedForTest, type KeyConfig } from '../../../src/ohttp/index';
import { decodeResponse, encodeRequest } from '../../../src/ohttp/bhttp';
import { catchingUpError, httpError, httpRelayer, MIGRATE_PATH, RELAY_PATH, SWEEP_PATH, type FetchLike } from './http';

export const ROUTE_NOTICE_PLAIN =
  'No private route is set: our relayer sees your IP address when it relays this payment. It keeps no record that joins your IP address to the payment.';
// point 86: who sees the chain reads depends on the app's read route (apps/web lib/net/readRoute.ts), not on this one
export const ROUTE_NOTICE_OHTTP =
  'Private route on: our relayer does not see your IP address. The relay in between sees your IP address but not the payment.';

/**
 * Forensics pass 3 (2026-10-07): sealed requests reached the site in 3 size classes, so the relay could tell flow types
 * apart. Each inner Binary HTTP request is padded with zeros to one size per method before it is sealed; RFC 9292
 * padding after the message is ignored by the gateway's decoder.
 */
export const OHTTP_POST_PAD = SUBMISSION_BYTES + 1_024;
export const OHTTP_GET_PAD = 512;
export function padInner(inner: Uint8Array, method: 'GET' | 'POST'): Uint8Array {
  const size = method === 'POST' ? OHTTP_POST_PAD : OHTTP_GET_PAD;
  if (inner.length >= size) return inner;
  const out = new Uint8Array(size);
  out.set(inner);
  return out;
}

const ONION_V3 = /^[a-z2-7]{56}\.onion$/;

/** An endpoint of the relayer list: https anywhere, http only for a v3 .onion service or this machine. */
export function relayerEndpointOk(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.username || u.password || u.search || u.hash) return false;
  const host = u.hostname.toLowerCase();
  if (host.endsWith('.onion')) return ONION_V3.test(host) && (u.protocol === 'http:' || u.protocol === 'https:');
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1');
}

/** Comma-separated endpoint list; refuses the whole list on one bad entry. */
export function parseRelayerEndpoints(csv: string): string[] {
  const list = csv.split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
  for (const e of list) if (!relayerEndpointOk(e)) throw new Error(`relayer endpoint refused: ${e}`);
  return list;
}

export interface OhttpRoute {
  /** the third-party OHTTP relay resource URL (it forwards to our gateway) */
  relayUrl: string;
  /** our gateway's key config (bytes of one config, application/ohttp-keys entry) */
  keyConfig: Uint8Array;
  /** SHA-256 of keyConfig, pinned in the client build; a mismatch refuses the route */
  pin: string;
  /** authority of the inner request (our relayer's host) */
  authority: string;
}

export type RoutedRelayer = RelayerClient & { route: { oblivious: boolean; notice: string } };

/**
 * One request sealed to the gateway and posted to the relay, its inner request padded to the one size of its method
 * (padInner): a submission, a migration, a sweep and a short link's put leave as the same number of bytes.
 */
export async function sealedCall(r: OhttpRoute, cfg: KeyConfig, fetchFn: FetchLike, method: 'GET' | 'POST', body: Uint8Array, path: string, fixed?: FixedForTest): Promise<Uint8Array> {
  const inner = encodeRequest({ method, scheme: 'https', authority: r.authority, path, headers: method === 'POST' ? [['content-type', 'application/octet-stream']] : [], body });
  const { encRequest, openResponse } = await encapsulateRequest(cfg, padInner(inner, method), fixed);
  const res = await fetchFn(r.relayUrl, { method: 'POST', body: encRequest, headers: { 'content-type': MEDIA_REQ } });
  if (!res.ok) throw httpError('OHTTP relay', res.status);
  const out = decodeResponse(await openResponse(new Uint8Array(await res.arrayBuffer())));
  // w1fix: the worker's "not ready" (sealed at the size of an ack): nothing was kept, the wallet sends it again later
  if (out.status === NOT_READY_STATUS && isNotReadyBody(out.body)) throw catchingUpError('relayer over OHTTP');
  if (out.status !== 200) throw httpError('relayer over OHTTP', out.status);
  return out.body;
}

/** the route's pinned key config; a mismatch or a refused relay URL throws */
export function routeKeyConfig(r: OhttpRoute): KeyConfig {
  if (keyConfigPin(r.keyConfig) !== r.pin.toLowerCase()) throw new Error('OHTTP key config does not match the pinned key');
  if (!relayerEndpointOk(r.relayUrl)) throw new Error('OHTTP relay URL refused');
  return decodeKeyConfig(r.keyConfig);
}

/** The relayer over OHTTP: every request (the key read and each submission) is encapsulated. */
export function ohttpRelayer(r: OhttpRoute, fetchFn: FetchLike, fixed?: FixedForTest): RoutedRelayer {
  const cfg = routeKeyConfig(r);
  // speed2-2026-10-15 item 3: one read of the key however many ask at once (the page reads it at open, a payment may
  // ask meanwhile); a failed read is asked again by the next caller
  let submitter: Promise<Uint8Array> | null = null;
  const call = (method: 'GET' | 'POST', body: Uint8Array, path = RELAY_PATH) => sealedCall(r, cfg, fetchFn, method, body, path, fixed);
  return {
    route: { oblivious: true, notice: ROUTE_NOTICE_OHTTP },
    async submitter() {
      const p = submitter ??= call('GET', new Uint8Array(0));
      p.catch(() => { if (submitter === p) submitter = null; });
      const key = await p;
      if (key.length !== 32) throw new Error('relayer key: 32 bytes');
      return key;
    },
    async submit(body) {
      if (body.length !== SUBMISSION_BYTES) throw new Error('submission size');
      return call('POST', body);
    },
    async migrate(body) {
      return call('POST', body, MIGRATE_PATH);
    },
    async sweep(body) {
      return call('POST', body, SWEEP_PATH);
    },
  };
}

/** The route the wallet uses: OHTTP when configured, else plain with its notice (never silent). */
export function relayerRoute(o: { endpoints: string[]; ohttp?: OhttpRoute | null }, fetchFn: FetchLike): RoutedRelayer {
  if (o.ohttp) return ohttpRelayer(o.ohttp, fetchFn);
  const base = o.endpoints[0];
  if (!base || !relayerEndpointOk(base)) throw new Error('no usable relayer endpoint');
  return { ...httpRelayer(base, fetchFn), route: { oblivious: false, notice: ROUTE_NOTICE_PLAIN } };
}
