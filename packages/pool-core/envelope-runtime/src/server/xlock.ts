/**
 * The X lock on the worker (xlock.ts, founder 2026-10-17). Per lock, one record on the Railway volume: its expiry, the
 * tag of the sender's owner token, K2, the integrator, and HMAC(salt, X user id) of the receiver. No handle, no user id,
 * no salt, no sender: the salt is only in the link, so the record names nobody. Each integrator brings its own X app
 * (founder pick): its client id, client secret and app bearer token are worker secrets per integrator id
 * (xAppsFromEnv), never in the site bundle.
 *
 * - put (sender, before it pays): the worker resolves @handle to the X user id with the integrator's app (X sees the
 *   worker, never the sender's IP: the put is a sealed POST), keeps the salted hash, forgets the handle and the id.
 * - claim (the popup at styx.cash, after X's redirect): the worker trades the code (PKCE verifier, the app's secret, the
 *   one redirect URI), reads /2/users/me's id, revokes the token, checks the hash, and on a match deletes the record and
 *   releases K2 ONCE, sealed to the claiming page's session key: in the answer and, for the page itself, in a short-lived
 *   pickup slot in memory (a sealed read, XLOCK_PICKUP_METHOD).
 * - cancel (sender's owner token): the record is deleted; the link can no longer be claimed, the payer takes the
 *   payment back after its expiry.
 * Records go at claim, at cancel and at expiry (hourly sweep, lazy drop, drop at load). Bounds: a global count of live
 * locks, a global count of lock operations per hour, and per integrator a count of X calls per day (each costs the
 * integrator's X credits); the proof of work of the sealed POST route sits in front (server/node.ts). Nothing here logs
 * an id, a handle, a code or a token.
 */
import { eqBytes, readU64le, toHex, u64le, concat } from '../../../src/felt';
import { platformCsprng, randomBytes, type Csprng } from '../../../src/rng';
import type { KeyValueStore } from '../vault';
import { ACK_BYTES, ACK_DELAY_MS } from '../relayer/submission';
import {
  decodeLockBody, encodeClaimAnswer, integratorBytes, integratorOf, pickupIdOf, sealK2, xIdTag, xLockOutcomeCode, xLockOwnerTag,
  xUserIdOk, XLOCK_BOX_BYTES, XLOCK_TTL_SECONDS, INTEGRATOR_BYTES, type XAppInfo, type XLockOutcome,
} from '../xlock';
import type { HttpReply } from './handlers';

const RECORD_VERSION = 1;
/** version | expiry u64le (unix seconds) | owner tag | K2 | id tag | integrator */
export const LOCK_RECORD_BYTES = 1 + 8 + 32 + 32 + 32 + INTEGRATOR_BYTES;
const ID_HEX = /^[0-9a-f]{32}$/;
/** a claim body's first byte (xlock.ts encodeLockClaim): its answer has the claim's size even when refused */
const OP_CLAIM_BYTE = 3;
/** a released box waits this long for its page (the popup's answer carries it too) */
export const PICKUP_TTL_MS = 10 * 60_000;
const PICKUP_MAX = 2_000;

/** one integrator's X app: OAuth 2.0 client id and secret (the login) and the app-only bearer token (the lookup) */
export interface XApp { clientId: string; clientSecret: string; bearer: string }

/** What the worker asks X, through one integrator's app. 'error': X did not answer as expected (the caller says busy). */
export interface XClient {
  /** /2/users/by/username/:handle with the app's bearer token */
  userIdOf(app: XApp, handle: string): Promise<{ id: string } | 'unknown' | 'error'>;
  /** the code traded at /2/oauth2/token, /2/users/me read, the token revoked; the token never leaves this call */
  loginUserId(app: XApp, o: { code: string; verifier: string; redirectUri: string }): Promise<{ id: string } | 'refused' | 'error'>;
}

/**
 * The X apps from the environment: P01_V2_X_APPS (comma-separated integrator ids), and per id (upper case, "-" as "_")
 * P01_V2_X_<ID>_CLIENT_ID, _CLIENT_SECRET and _BEARER. An id with a missing value is left out (named in `bad`).
 */
export function xAppsFromEnv(env: Record<string, string | undefined>): { apps: Map<string, XApp>; bad: string[] } {
  const apps = new Map<string, XApp>();
  const bad: string[] = [];
  for (const id of (env.P01_V2_X_APPS ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const k = `P01_V2_X_${id.toUpperCase().replace(/-/g, '_')}`;
    const clientId = env[`${k}_CLIENT_ID`]?.trim();
    const clientSecret = env[`${k}_CLIENT_SECRET`]?.trim();
    const bearer = env[`${k}_BEARER`]?.trim();
    try { integratorBytes(id); } catch { bad.push(id); continue; }
    if (!clientId || !clientSecret || !bearer) { bad.push(id); continue; }
    apps.set(id, { clientId, clientSecret, bearer });
  }
  return { apps, bad };
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;

/** X's API (https://api.x.com by default; a test or a local run points it at a mock) */
export function createXClient(o: { apiBase?: string; fetchFn?: Fetch; timeoutMs?: number } = {}): XClient {
  const base = (o.apiBase ?? 'https://api.x.com').replace(/\/$/, '');
  const f: Fetch = o.fetchFn ?? ((url, init) => fetch(url, init));
  const t = o.timeoutMs ?? 5_000;
  const basic = (a: XApp) => `Basic ${Buffer.from(`${encodeURIComponent(a.clientId)}:${encodeURIComponent(a.clientSecret)}`).toString('base64')}`;
  const form = (p: Record<string, string>) => new URLSearchParams(p).toString();
  const idOf = (j: unknown): string | null => {
    const id = (j as { data?: { id?: unknown } } | null)?.data?.id;
    return xUserIdOk(id) ? id : null;
  };
  return {
    async userIdOf(app, handle) {
      try {
        const r = await f(`${base}/2/users/by/username/${encodeURIComponent(handle)}`, { method: 'GET', headers: { authorization: `Bearer ${app.bearer}` }, signal: AbortSignal.timeout(t) });
        if (r.status === 404) return 'unknown';
        if (r.status !== 200) return 'error';
        const j = await r.json();
        const id = idOf(j);
        if (id) return { id };
        // X answers 200 with an errors array for a username it does not know
        return Array.isArray((j as { errors?: unknown })?.errors) ? 'unknown' : 'error';
      } catch {
        return 'error';
      }
    },
    async loginUserId(app, x) {
      let token: string | null = null;
      try {
        const r = await f(`${base}/2/oauth2/token`, {
          method: 'POST', headers: { authorization: basic(app), 'content-type': 'application/x-www-form-urlencoded' },
          body: form({ grant_type: 'authorization_code', code: x.code, redirect_uri: x.redirectUri, code_verifier: x.verifier, client_id: app.clientId }),
          signal: AbortSignal.timeout(t),
        });
        if (r.status === 400 || r.status === 401) return 'refused';
        if (r.status !== 200) return 'error';
        const tok = (await r.json() as { access_token?: unknown })?.access_token;
        if (typeof tok !== 'string' || tok.length === 0 || tok.length > 4_096) return 'error';
        token = tok;
        const me = await f(`${base}/2/users/me`, { method: 'GET', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(t) });
        if (me.status === 401 || me.status === 403) return 'refused';
        if (me.status !== 200) return 'error';
        const id = idOf(await me.json());
        return id ? { id } : 'error';
      } catch {
        return 'error';
      } finally {
        // the token is dropped: revoked at X at once (a failure here only leaves X's 2-hour expiry), never kept
        if (token) {
          await f(`${base}/2/oauth2/revoke`, {
            method: 'POST', headers: { authorization: basic(app), 'content-type': 'application/x-www-form-urlencoded' },
            body: form({ token, token_type_hint: 'access_token', client_id: app.clientId }), signal: AbortSignal.timeout(t),
          }).catch(() => undefined);
          token = null;
        }
      }
    },
  };
}

export interface XLockStoreConfig {
  store: KeyValueStore;
  x: XClient;
  apps: Map<string, XApp>;
  /** the one callback URL every integrator adds to its X app (https://styx.cash/x/callback) */
  redirectUri: string;
  /** X's authorize page (https://x.com/i/oauth2/authorize; a local run's mock) */
  authorizeUrl?: string;
  /** live locks at most (default 20,000) */
  maxLocks?: number;
  /** puts, cancels and claims per hour, all callers together (default 600) */
  opsPerHour?: number;
  /** X calls per integrator per UTC day (default 1,000: a lookup per put, a login per claim) */
  xCallsPerDay?: number;
  ttlSeconds?: number;
  now?: () => number;
  rng?: Csprng;
  /** a test seam: how the dummy's wait is spent (setTimeout by default) */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * xlock2-2026-10-18: a dummy lock POST (a free link payment's, xlock.ts OP_DUMMY) waits as long as one of the recent X
 * lookups took, drawn at random among the last LOOKUP_RING of them, so its answer leaves the worker as late as a put's
 * would; before any lookup, a time drawn between DUMMY_FIRST_MS bounds (a lookup's usual order, not measured at X).
 */
export const LOOKUP_RING = 32;
export const DUMMY_FIRST_MS: readonly [number, number] = [150, 450];

interface LockRecord { expiry: number; ownerTag: Uint8Array; k2: Uint8Array; idTag: Uint8Array; integrator: string }

export interface XLockStore {
  load(): Promise<number>;
  /** one sealed lock body: the answer's bytes (64 for a put or a cancel, XLOCK_CLAIM_ANSWER_BYTES for a claim) */
  apply(body: Uint8Array): Promise<{ outcome: XLockOutcome; answer: Uint8Array }>;
  /** the public data of an integrator's X app, or null */
  app(integrator: string): XAppInfo | null;
  /** a released box (XLOCK_BOX_BYTES) or same-size random filler: one size whatever the outcome */
  pickup(idHex: string): Uint8Array;
  sweep(): Promise<number>;
  size(): number;
}

export function createXLockStore(c: XLockStoreConfig): XLockStore {
  const now = c.now ?? Date.now;
  const rng = c.rng ?? platformCsprng;
  const maxLocks = c.maxLocks ?? 20_000;
  const opsPerHour = c.opsPerHour ?? 600;
  const xCallsPerDay = c.xCallsPerDay ?? 1_000;
  const ttl = c.ttlSeconds ?? XLOCK_TTL_SECONDS;
  const authorizeUrl = c.authorizeUrl ?? 'https://x.com/i/oauth2/authorize';
  const index = new Map<string, number>();
  const pickups = new Map<string, { box: Uint8Array; until: number }>();
  /** a lock id whose put or claim is talking to X: a second one waits its turn (busy), so K2 goes out once */
  const inFlight = new Set<string>();
  let hour = -1;
  let ops = 0;
  let day = -1;
  const xCalls = new Map<string, number>();
  const secs = () => Math.floor(now() / 1000);
  const sleep = c.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const lookups: number[] = [];
  /** a draw in [0, 1) from the CSPRNG */
  const draw = () => new DataView(randomBytes(rng, 4).buffer).getUint32(0) / 2 ** 32;
  function lookupLike(): number {
    if (lookups.length === 0) return Math.round(DUMMY_FIRST_MS[0] + draw() * (DUMMY_FIRST_MS[1] - DUMMY_FIRST_MS[0]));
    return lookups[Math.floor(draw() * lookups.length)];
  }

  async function record(idHex: string): Promise<LockRecord | null> {
    const r = await c.store.get(idHex);
    if (!r || r.length !== LOCK_RECORD_BYTES || r[0] !== RECORD_VERSION) return null;
    const integrator = integratorOf(r.subarray(105));
    if (!integrator) return null;
    return { expiry: Number(readU64le(r, 1)), ownerTag: r.slice(9, 41), k2: r.slice(41, 73), idTag: r.slice(73, 105), integrator };
  }
  async function live(idHex: string): Promise<LockRecord | null> {
    const e = index.get(idHex);
    if (e === undefined) return null;
    if (e <= secs()) { await drop(idHex); return null; }
    return record(idHex);
  }
  async function drop(idHex: string) {
    index.delete(idHex);
    await c.store.delete(idHex);
  }
  async function sweep() {
    let n = 0;
    for (const [k, e] of [...index]) if (e <= secs()) { await drop(k); n += 1; }
    const t = now();
    for (const [k, p] of [...pickups]) if (p.until <= t) pickups.delete(k);
    return n;
  }
  /** one more X call for this integrator today, or false over its cap */
  function xCall(integrator: string): boolean {
    const d = Math.floor(now() / 86_400_000);
    if (d !== day) { day = d; xCalls.clear(); }
    const n = xCalls.get(integrator) ?? 0;
    if (n >= xCallsPerDay) return false;
    xCalls.set(integrator, n + 1);
    return true;
  }
  const ack = (o: XLockOutcome) => { const a = new Uint8Array(ACK_BYTES); a[0] = xLockOutcomeCode(o); return { outcome: o, answer: a }; };

  return {
    async load() {
      for (const k of await c.store.keys()) {
        if (!ID_HEX.test(k)) continue;
        const r = await record(k);
        if (!r || r.expiry <= secs()) await drop(k);
        else index.set(k, r.expiry);
      }
      return index.size;
    },
    async apply(raw) {
      const b = decodeLockBody(raw);
      const isClaim = raw.length > 0 && raw[0] === OP_CLAIM_BYTE;
      const answer = (o: XLockOutcome, box?: Uint8Array) => (isClaim ? { outcome: o, answer: encodeClaimAnswer(o, box) } : ack(o));
      if (!b) return answer('refused');
      // a free send's dummy: nothing stored, no cap spent, no X call; it answers after a lookup's time (lookupLike)
      if (b.op === 'dummy') {
        await sleep(lookupLike());
        return answer('refused');
      }
      const h = Math.floor(now() / 3_600_000);
      if (h !== hour) { hour = h; ops = 0; }
      if (ops >= opsPerHour) return answer('busy');
      ops += 1;
      const idHex = toHex(b.lockId);
      if (b.op === 'cancel') {
        const held = await live(idHex);
        if (!held) return answer('missing');
        if (!eqBytes(held.ownerTag, xLockOwnerTag(b.owner))) return answer('taken');
        await drop(idHex);
        return answer('deleted');
      }
      const app = c.apps.get(b.integrator);
      if (!app) return answer('no-app');
      if (inFlight.has(idHex)) return answer('busy');
      if (b.op === 'put') {
        if (index.has(idHex) && (await live(idHex))) return answer('taken');
        if (index.size >= maxLocks) {
          await sweep();
          if (index.size >= maxLocks) return answer('full');
        }
        if (inFlight.has(idHex)) return answer('busy');
        if (!xCall(b.integrator)) return answer('busy');
        inFlight.add(idHex);
        try {
          const t0 = Date.now();
          const who = await c.x.userIdOf(app, b.handle);
          // the time X took, kept for the dummies (no handle, no id, no outcome: a duration only)
          lookups.push(Date.now() - t0);
          if (lookups.length > LOOKUP_RING) lookups.shift();
          if (who === 'unknown') return answer('unknown-account');
          if (who === 'error') return answer('busy');
          const expiry = secs() + ttl;
          await c.store.put(idHex, concat(Uint8Array.of(RECORD_VERSION), u64le(BigInt(expiry)), xLockOwnerTag(b.owner), b.k2, xIdTag(b.salt, who.id), integratorBytes(b.integrator)));
          index.set(idHex, expiry);
          return answer('stored');
        } finally {
          inFlight.delete(idHex);
        }
      }
      // claim
      const held = await live(idHex);
      // another integrator's lock answers as a missing one: a lock is claimed through the X app it was made with
      if (!held || held.integrator !== b.integrator) return answer('missing');
      if (inFlight.has(idHex)) return answer('busy');
      if (!xCall(b.integrator)) return answer('busy');
      inFlight.add(idHex);
      try {
        const who = await c.x.loginUserId(app, { code: b.code, verifier: b.verifier, redirectUri: c.redirectUri });
        if (who === 'refused') return answer('x-refused');
        if (who === 'error') return answer('busy');
        // cancelled or expired while X answered
        const still = await live(idHex);
        if (!still) return answer('missing');
        if (!eqBytes(still.idTag, xIdTag(b.salt, who.id))) return answer('wrong-account');
        // the record goes BEFORE K2 leaves: a failed delete releases nothing
        await drop(idHex);
        const box = sealK2(still.k2, b.session, rng);
        if (pickups.size >= PICKUP_MAX) {
          const t = now();
          for (const [k, p] of [...pickups]) if (p.until <= t) pickups.delete(k);
          if (pickups.size >= PICKUP_MAX) pickups.delete(pickups.keys().next().value as string);
        }
        pickups.set(pickupIdOf(b.session), { box, until: now() + PICKUP_TTL_MS });
        return answer('released', box);
      } finally {
        inFlight.delete(idHex);
      }
    },
    app(integrator) {
      const a = c.apps.get(integrator);
      return a ? { clientId: a.clientId, redirectUri: c.redirectUri, authorizeUrl } : null;
    },
    pickup(idHex) {
      const p = ID_HEX.test(idHex) ? pickups.get(idHex) : undefined;
      if (p && p.until > now()) return p.box;
      if (p) pickups.delete(idHex);
      return randomBytes(rng, XLOCK_BOX_BYTES);
    },
    sweep,
    size: () => index.size,
  };
}

/**
 * A lock put, cancel or claim through the sealed POST route. A put and a cancel answer 64 bytes, as a short link's put
 * and a payment submission do, after at least the same delay (a put also waits for X's lookup); a claim answers
 * XLOCK_CLAIM_ANSWER_BYTES (its popup page was served by the site, which knows a claim is under way anyway).
 */
export async function handleXLockPost(locks: XLockStore, req: { method: string; body?: Uint8Array }, delayMs = ACK_DELAY_MS): Promise<HttpReply> {
  if (req.method !== 'POST') return { status: 405, body: JSON.stringify({ error: 'method' }), contentType: 'application/json' };
  const t0 = Date.now();
  const raw = req.body ?? new Uint8Array(0);
  let answer: Uint8Array;
  try {
    answer = (await locks.apply(raw)).answer;
  } catch {
    // a failed write on the volume: nothing released, the caller may try again
    answer = raw[0] === OP_CLAIM_BYTE ? encodeClaimAnswer('busy') : (() => { const a = new Uint8Array(ACK_BYTES); a[0] = xLockOutcomeCode('busy'); return a; })();
  }
  const wait = delayMs - (Date.now() - t0);
  if (wait > 0) await new Promise<void>((r) => setTimeout(r, wait));
  return { status: 200, body: answer, contentType: 'application/octet-stream' };
}
