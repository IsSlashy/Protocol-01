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
import { isNotReadyBody, NOT_READY_STATUS, SUBMISSION_BYTES } from '../relayer/submission';
import { compactWindow, decodeRange, expandWindow, RANGE_SIZES, rangeQuery } from '../../../src/mirror/index';

export type FetchLike = (url: string, init?: { method?: string; body?: Uint8Array; headers?: Record<string, string> }) => Promise<{
  ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer>; json(): Promise<unknown>;
}>;

export const MIRROR_PATH = '/api/v2/mirror';
export const RELAY_PATH = '/api/v2/relay';
export const MIGRATE_PATH = '/api/v2/migrate';
export const SWEEP_PATH = '/api/v2/sweep';

/** fix-2026-10-11 D1: a failed answer carries its HTTP status (wallet/core.ts refusalStatus: a refusal or not) */
export const httpError = (what: string, status: number): Error => Object.assign(new Error(`${what}: HTTP ${status}`), { status });

/**
 * w1fix-2026-10-17: the worker's "not ready" answer (relayer/submission.ts NOT_READY_BODY): its replica is catching up
 * and it kept nothing of the request, so the wallet sends the same bytes again later (wallet/core.ts handOver). Any
 * other 503 (the site's forward that gave up, say) still says nothing of whether the request was taken.
 */
export const catchingUpError = (what: string): Error =>
  Object.assign(new Error(`${what}: the relayer is catching up with the pool, retry later`), { status: NOT_READY_STATUS, catchingUp: true });
export const isCatchingUp = (e: unknown): boolean => (e as { catchingUp?: unknown } | null)?.catchingUp === true;

async function bytes(r: Awaited<ReturnType<FetchLike>>, what: string): Promise<Uint8Array> {
  if (!r.ok) {
    if (r.status === NOT_READY_STATUS && isNotReadyBody(new Uint8Array(await r.arrayBuffer().catch(() => new ArrayBuffer(0))))) throw catchingUpError(what);
    throw httpError(what, r.status);
  }
  return new Uint8Array(await r.arrayBuffer());
}

/**
 * rangeblocks-2026-10-17: the ranges asked ahead of the one being read (the core applies in order, so one slow answer
 * over Tor holds the rest: 4 ahead took 14.2 s against 17.1 s for 2, mean of 3 simulated Tor cold syncs), and the
 * ranges kept (857 kB the largest today)
 */
const RANGES_AHEAD = 4;
const RANGES_KEPT = 8;

/**
 * privacy-2026-11 fix 7 (plan review P5, report I3): a device that came back asked first the range or the window that
 * holds the first window it lacked, so the site's records dated its last session to within 256 or 16 windows, or to
 * the window. With `tail`, the first sync of a page asks the same things whatever the device holds: the tail (the
 * newest TAIL_RANGES complete ranges of 16, then every completed window after them, all at once), and, only when the
 * device lacks a window older than the tail, every complete range of 256 from epoch 0, in order, as a new device does
 * (the ones it holds are read and dropped). The site learns whether the device lacked anything older than the tail
 * (256 to 271 windows, about 21 to 23 hours at 300 s a window), and nothing more: that answer is the same for a new
 * device. The cost: every open reads the tail, and a device away longer reads the whole history again (edge-cached).
 */
export const TAIL_RANGES = 16;

export interface CatchUpPlan {
  /** the tail's ranges of 16, oldest first */
  tail: { from: bigint; count: bigint }[];
  /** the completed windows after the tail's ranges */
  singles: bigint[];
  /** the first epoch the tail holds */
  tailStart: bigint;
  /** every complete range of 256, oldest first: read by a device that lacks a window before tailStart */
  cold: { from: bigint; count: bigint }[];
}

/** What the first sync of a page asks when `last` is the mirror's last completed epoch (the same for every device). */
export function catchUpPlan(last: bigint): CatchUpPlan {
  const [big, small] = RANGE_SIZES;
  const next = last + 1n;
  const b16 = next - (next % small);
  const tail: CatchUpPlan['tail'] = [];
  for (let k = BigInt(TAIL_RANGES); k >= 1n; k--) if (b16 - small * k >= 0n) tail.push({ from: b16 - small * k, count: small });
  const singles: bigint[] = [];
  for (let e = b16; e <= last; e++) singles.push(e);
  const cold: CatchUpPlan['cold'] = [];
  for (let from = 0n; from + big <= next; from += big) cold.push({ from, count: big });
  return { tail, singles, tailStart: tail[0]?.from ?? b16, cold };
}

/**
 * `ranges` (default on, rangeblocks-2026-10-17): a missing window comes in the aligned range of 256 epochs that holds
 * it, else of 16, once that range is completed, else alone. The choice depends on the epoch and the mirror's last
 * completed epoch only, so every wallet asks the same ranges for the same history. Each window of a range is checked
 * (mirror/index.ts decodeRange) and rebuilt exactly; the core applies it as it applies a single window. A range the
 * mirror does not know (400: an older worker or site) turns ranges off; a range that fails is asked one size smaller,
 * and a range whose bytes are refused is read as single windows.
 */
export function httpMirror(base: string, fetchFn: FetchLike, o: { retryMs?: number; ranges?: boolean; tail?: boolean } = {}): MirrorClient {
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
  const single = async (e: bigint) => bytes(await retry(`${base}${MIRROR_PATH}?epoch=${e.toString()}`), 'mirror window');
  let rangesOn = o.ranges ?? true;
  let last: bigint | null = null;
  const key = (from: bigint, count: bigint) => `${count}:${from}`;
  // ranges that failed (asked one size smaller until the next sync) and ranges refused for their bytes (never again)
  let failed = new Set<string>();
  const refused = new Set<string>();
  // the ranges asked, with their end: past the cap, the one that ends first goes (the reads move forward)
  const got = new Map<string, { p: Promise<Uint8Array[] | null>; end: bigint }>();
  const pick = (e: bigint): { from: bigint; count: bigint } | null => {
    if (!rangesOn || last === null) return null;
    for (const count of RANGE_SIZES) {
      const from = e - (e % count);
      const k = key(from, count);
      if (from + count - 1n > last || failed.has(k)) continue;
      if (refused.has(k)) return null;
      return { from, count };
    }
    return null;
  };
  /** one range's windows (compact), or null: a range unknown here turns ranges off, bytes refused are never asked again */
  const rangeBytes = async (r: { from: bigint; count: bigint }): Promise<Uint8Array[] | null> => {
    const k = key(r.from, r.count);
    try {
      const res = await retry(`${base}${MIRROR_PATH}?range=${rangeQuery(r.from, r.count)}`);
      if (res.status === 400) {
        rangesOn = false;
        return null;
      }
      if (!res.ok) throw httpError('mirror range', res.status);
      const b = new Uint8Array(await res.arrayBuffer());
      try {
        return decodeRange(b, r.from, r.count);
      } catch {
        // its bytes are wrong: these epochs come as single windows (pick stops at a refused range, so the smaller
        // ranges inside it are not asked either)
        refused.add(k);
        return null;
      }
    } catch {
      failed.add(k);
      return null;
    }
  };
  const fetchRange = (r: { from: bigint; count: bigint }): Promise<Uint8Array[] | null> => {
    const k = key(r.from, r.count);
    const had = got.get(k);
    if (had) return had.p;
    const p = rangeBytes(r);
    got.set(k, { p, end: r.from + r.count });
    if (got.size > RANGES_KEPT) got.delete([...got].reduce((a, b) => (b[1].end < a[1].end ? b : a))[0]);
    p.then((ws) => { if (!ws && got.get(k)?.p === p) got.delete(k); });
    return p;
  };
  // fix 7: the first sync's plan, what it asked, and the walk through the ranges of 256 (oldest first, RANGES_AHEAD
  // ahead of the one read, each one below the one wanted read before the next is asked: a new device's order and pace)
  const tailOn = o.tail ?? false;
  let plan: (CatchUpPlan & { last: bigint }) | null = null;
  const tailRanges = new Map<string, Promise<Uint8Array[] | null>>();
  const tailSingles = new Map<bigint, Promise<Uint8Array | null>>();
  const cold = new Map<number, Promise<Uint8Array[] | null>>();
  let coldAsked = 0;
  let coldRead = 0;
  const sendTail = (p: CatchUpPlan) => {
    for (const r of p.tail) {
      const x = rangeBytes(r);
      x.catch(() => {});
      tailRanges.set(key(r.from, r.count), x);
    }
    for (const e of p.singles) tailSingles.set(e, single(e).then(compactWindow, () => null));
  };
  const coldRange = async (i: number): Promise<Uint8Array[] | null> => {
    const p = plan!;
    if (i < coldRead || i >= p.cold.length) return null;
    for (;;) {
      for (const top = Math.min(coldRead + RANGES_AHEAD, p.cold.length - 1); coldAsked <= top; coldAsked++) {
        const x = rangeBytes(p.cold[coldAsked]);
        x.catch(() => {});
        cold.set(coldAsked, x);
      }
      if (coldRead >= i) return (await cold.get(i)) ?? null;
      await cold.get(coldRead);
      cold.delete(coldRead);
      coldRead++;
    }
  };
  /** the window from what the first sync asked, or null (not in it, or its read failed: the usual reads then) */
  const fromPlan = async (e: bigint): Promise<Uint8Array | null> => {
    const p = plan;
    if (!p) return null;
    const s = tailSingles.get(e);
    if (s) {
      const c = await s;
      tailSingles.delete(e);
      return c ? expandWindow(c) : null;
    }
    const t = p.tail.find((r) => e >= r.from && e < r.from + r.count);
    if (t) {
      const ws = await tailRanges.get(key(t.from, t.count));
      return ws ? expandWindow(ws[Number(e - t.from)]) : null;
    }
    if (e < p.tailStart) {
      const [big] = RANGE_SIZES;
      const ws = await coldRange(Number(e / big));
      return ws ? expandWindow(ws[Number(e % big)]) : null;
    }
    return null;
  };
  return {
    async lastCompletedEpoch() {
      const r = await retry(`${base}${MIRROR_PATH}?last=1`);
      if (!r.ok) throw new Error(`mirror: HTTP ${r.status}`);
      const j = (await r.json()) as { epoch: string };
      last = BigInt(j.epoch);
      // a range that failed on a busy mirror or a dropped connection is asked again by the next pull
      failed = new Set();
      if (tailOn && !plan && rangesOn) {
        plan = { ...catchUpPlan(last), last };
        sendTail(plan);
      } else if (plan && last > plan.last && tailRanges.size) {
        // a later window completed: the first sync is over, what it asked and nobody read goes
        tailRanges.clear();
        tailSingles.clear();
      }
      return last;
    },
    async window(e) {
      if (tailOn) {
        const w = await fromPlan(e);
        if (w) return w;
      }
      // each size at most once per read: the next one down, then the window alone
      for (const tried = new Set<string>(); ;) {
        const r = pick(e);
        if (!r || tried.has(key(r.from, r.count))) return single(e);
        tried.add(key(r.from, r.count));
        for (let ahead = 0, at = r.from + r.count; ahead < RANGES_AHEAD; ahead++) {
          const n = pick(at);
          if (!n) break;
          void fetchRange(n);
          at = n.from + n.count;
        }
        const ws = await fetchRange(r);
        if (ws) return expandWindow(ws[Number(e - r.from)]);
      }
    },
    dropRanges() {
      rangesOn = false;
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
