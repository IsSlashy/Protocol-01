import { sha256 } from "@noble/hashes/sha2.js";
import type { StyxWalletView } from "./core";

/**
 * When this device first saw a payment request, for the screens that show one before a balance is open (repair of
 * 2026-11-19, security review M1 of the hold lane; founder D45 and D47).
 *
 * The rule: money added after a request was seen is never ready for that request. Pool-core keeps the first sight
 * (sealed, in the wallet's own storage), but only an open balance can be told. A new user who opens a pay link on
 * /pay, or types a request on /app before creating or unlocking a balance, adds money and comes back later was told
 * "first seen" only then, and the deposit looked older than the request.
 *
 * So the page keeps the first sight itself until a balance takes it over:
 *  - what is kept: a hash of the request under a random salt of this device, and the unix second of the first sight.
 *    Never the request's text, never an amount, never an address. In localStorage (one small entry), so it survives
 *    the reload and the days between seeing a request and paying it; in memory only where storage is refused.
 *  - at most SIGHTS_MAX sights, none older than SIGHTS_KEEP_SECONDS; the oldest go first.
 *  - once a balance accepted the sight (wallet.requestSeen), the page forgets it: the wallet's sealed row is then the
 *    one record.
 *  - nothing here is sent anywhere, logged or put in a URL.
 *
 * Limits, stated: the time is the device's clock (the wallet corrects its own sights against the chain, it cannot
 * correct one taken before it was open); a request the receiver issues again with another text is another request
 * for every party but the receiver; a private window or cleared storage forgets the sight.
 */
const STORE_KEY = "p01-v2-request-sights";
const SIGHTS_MAX = 32;
const SIGHTS_KEEP_SECONDS = 60 * 86_400;

interface Sights {
  salt: string;
  seen: Record<string, number>;
}

let memory: Sights | null = null;

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function read(): Sights {
  if (memory) return memory;
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(STORE_KEY);
    const p = raw ? (JSON.parse(raw) as Partial<Sights>) : null;
    if (p && typeof p.salt === "string" && /^[0-9a-f]{32}$/.test(p.salt) && p.seen && typeof p.seen === "object") {
      const seen: Record<string, number> = {};
      for (const [k, t] of Object.entries(p.seen)) if (/^[0-9a-f]{24}$/.test(k) && typeof t === "number" && Number.isFinite(t)) seen[k] = t;
      memory = { salt: p.salt, seen };
      return memory;
    }
  } catch {
    // unreadable or refused storage: a new record, in memory
  }
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  memory = { salt: hex(salt), seen: {} };
  return memory;
}

function write(s: Sights) {
  memory = s;
  try {
    if (typeof localStorage === "undefined") return;
    if (Object.keys(s.seen).length === 0) localStorage.removeItem(STORE_KEY);
    else localStorage.setItem(STORE_KEY, JSON.stringify(s));
  } catch {
    // storage refused (a private window): the sight lives as long as the page
  }
}

const keyOf = (s: Sights, text: string) => hex(sha256(new TextEncoder().encode(`${s.salt}\0${text.trim()}`)).subarray(0, 12));

/** The page saw request `text` now: the first sight this device kept for it (unix seconds), recorded if it is new. */
export function requestSighted(text: string, nowSeconds: number = Math.floor(Date.now() / 1000)): number {
  const s = read();
  const key = keyOf(s, text);
  const had = s.seen[key];
  if (had !== undefined && had <= nowSeconds) return had;
  const seen = { ...s.seen, [key]: nowSeconds };
  const kept = Object.entries(seen)
    .filter(([k, t]) => k === key || t >= nowSeconds - SIGHTS_KEEP_SECONDS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, SIGHTS_MAX);
  write({ salt: s.salt, seen: Object.fromEntries(kept) });
  return nowSeconds;
}

/**
 * A partner's funding tab shows requests the partner's frame hands over, and the frame can hand over another one at
 * any time. Within one page, every request of one partner counts as seen when the first of them was (in memory only:
 * a reload starts again, and so does another partner).
 */
const groupFirst = new Map<string, number>();

/**
 * Tell `wallet` (when a balance is open) that the page saw request `text`, with the first sight the page kept, and
 * return the moment that now counts: the wallet's own first sight when it took it, else the page's. `group`: the
 * partner whose tab shows it (see groupFirst). Never throws.
 */
export function seeRequest(wallet: StyxWalletView | null | undefined, text: string, o: { group?: string; nowSeconds?: number } = {}): number {
  const now = o.nowSeconds ?? Math.floor(Date.now() / 1000);
  const s = read();
  const local: number | undefined = s.seen[keyOf(s, text)];
  // what the page knows of an earlier sight: its own record, and the partner's first request in this page
  let hint = local;
  if (o.group) {
    hint = Math.min(groupFirst.get(o.group) ?? Number.POSITIVE_INFINITY, local ?? now);
    groupFirst.set(o.group, hint);
  }
  if (wallet?.requestSeen) {
    try {
      const kept = hint === undefined ? wallet.requestSeen(text) : wallet.requestSeen(text, hint);
      if (local !== undefined) forget(text);
      return kept;
    } catch {
      // no balance open yet: the page keeps the sight below
    }
  }
  const at = requestSighted(text, now);
  return hint === undefined ? at : Math.min(hint, at);
}

function forget(text: string) {
  const s = read();
  const key = keyOf(s, text);
  if (!(key in s.seen)) return;
  const seen = { ...s.seen };
  delete seen[key];
  write({ salt: s.salt, seen });
}

/** tests only: start from nothing */
export function resetRequestSights() {
  memory = null;
  groupFirst.clear();
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(STORE_KEY);
  } catch {
    // nothing to clear
  }
}
