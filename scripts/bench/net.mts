/**
 * Rate-limit (HTTP 429 / JSON-RPC -32429) stall of the live flows, from the
 * records written by flows/net-observer.mjs. Pure except readNetEvents.
 *
 * A port of tmp/bench-live/analyze429.mjs, the script that produced the stall
 * figures published on 2026-09-23 (rpc-429-stall.json of the stark-pipeline,
 * withdrawal and deposit runs). The definition is kept verbatim, so a new run
 * compares with those figures; net.test.mts replays a published sample.
 *
 * Definition, per process: each rate-limited answer opens a stall interval from
 * the moment that request was SENT (t0) to the moment the next request that was
 * neither rate limited nor a fetch error was sent at or after the limited one
 * returned (its t1); with no such request the interval closes at its own t1. It
 * is the request's own round trip plus the client's back-off. Intervals are
 * merged inside the process, so a parallel wave counts once.
 *
 * Per sample window: the SUM over processes of the merged intervals clipped to
 * the window (the analyzer's sum, not a cross-process union). The stall is
 * recorded next to the product time, never subtracted from it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { median, p90 } from './stats.mts';

export type NetEvent = { id: number; t0: number; t1: number; s?: number; rl?: 0 | 1; err?: 1 };

export interface WindowRateLimit {
  /** Requests whose t0 is in [start, stop). */
  requests: number;
  /** Of those, the rate-limited answers. */
  limited: number;
  /** Of those, the fetches that threw (no HTTP answer). */
  fetch_errors: number;
  /** Stall inside the window, ms (unrounded). */
  stall_ms: number;
}

export interface FlowStallStats {
  counted_samples: number;
  samples_with_stall: number;
  stall_ms_median: number | null;
  stall_ms_p90: number | null;
  stall_ms_max: number | null;
  stall_share_of_product_time: number | null;
}

/**
 * One entry per `<pid>.jsonl` file in `dir` (key = the file name without
 * `.jsonl`), events sorted by t0. Files with no event are left out, as the
 * analyzer did. A missing directory gives an empty map.
 */
export function readNetEvents(dir: string): Map<string, NetEvent[]> {
  const out = new Map<string, NetEvent[]>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const f of names.filter((x) => x.endsWith('.jsonl')).sort()) {
    const ev = readFileSync(path.join(dir, f), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as NetEvent)
      .sort((a, b) => a.t0 - b.t0);
    if (!ev.length) continue;
    out.set(f.slice(0, -'.jsonl'.length), ev);
  }
  return out;
}

/** analyze429.mjs, verbatim: the merged stall intervals of one process. */
export function stallIntervalsForProcess(events: NetEvent[]): Array<[number, number]> {
  const ev = [...events].sort((a, b) => a.t0 - b.t0);
  const rl = ev.filter((e) => e.rl);
  const ok = ev.filter((e) => !e.rl && !e.err);
  const iv = rl
    .map((e): [number, number] => {
      const next = ok.find((o) => o.t0 >= e.t1);
      return [e.t0, next ? next.t0 : e.t1];
    })
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [a, b] of iv) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  return merged;
}

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);

/** Counts and stall of one sample window over every observed process. */
export function rateLimitForWindow(
  byProcess: Map<string, NetEvent[]>,
  w: { start: number; stop: number },
): WindowRateLimit {
  let requests = 0;
  let limited = 0;
  let fetchErrors = 0;
  const all: Array<[number, number]> = [];
  for (const events of byProcess.values()) {
    for (const e of events) {
      if (e.t0 < w.start || e.t0 >= w.stop) continue;
      requests++;
      if (e.rl) limited++;
      if (e.err) fetchErrors++;
    }
    all.push(...stallIntervalsForProcess(events));
  }
  const stall = sum(all.map(([a, b]) => Math.max(0, Math.min(b, w.stop) - Math.max(a, w.start))));
  return { requests, limited, fetch_errors: fetchErrors, stall_ms: stall };
}

/**
 * The flow-level stall figures, over COUNTED samples only, as analyze429.mjs
 * reported them: median (stats.mts: the mean of the two middle values for an
 * even n) and nearest-rank p90 and max, each rounded to the ms; the share is
 * total stall / total product time over counted samples, to 4 decimals.
 */
export function flowStallStats(
  perSample: Array<{ counted: boolean; product_ms: number; stall_ms: number }>,
): FlowStallStats {
  const c = perSample.filter((r) => r.counted);
  if (!c.length) {
    return {
      counted_samples: 0,
      samples_with_stall: 0,
      stall_ms_median: null,
      stall_ms_p90: null,
      stall_ms_max: null,
      stall_share_of_product_time: null,
    };
  }
  const stalls = c.map((r) => r.stall_ms);
  const productTotal = Math.round(sum(c.map((r) => r.product_ms)));
  const stallTotal = Math.round(sum(stalls));
  return {
    counted_samples: c.length,
    samples_with_stall: c.filter((r) => r.stall_ms > 0).length,
    stall_ms_median: Math.round(median(stalls)),
    stall_ms_p90: Math.round(p90(stalls)),
    stall_ms_max: Math.round(Math.max(...stalls)),
    stall_share_of_product_time: productTotal ? +(stallTotal / productTotal).toFixed(4) : null,
  };
}

/** The node option that preloads the observer into a flow's process. */
export function observerImportOption(repoRoot: string): string {
  return '--import=' + pathToFileURL(path.join(repoRoot, 'scripts', 'bench', 'flows', 'net-observer.mjs')).href;
}
