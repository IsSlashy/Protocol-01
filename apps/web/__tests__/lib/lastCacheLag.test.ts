/**
 * privacy-2026-11 fix 9 (speed lever 4): the edge keeps `?last=1` 3 s, not 10 s.
 *
 * The page probes `?last` every GRID_PROBE_MS around the predicted move of the mirror's grid (gridSync). The edge
 * answers a probe from its copy while the copy is younger than s-maxage, so with 10 s a lone wallet read its own
 * earlier probe's answer up to 10 s after the window completed. Modelled here: one wallet, an edge cache with the
 * route's s-maxage in front of a mirror whose epoch moves once per period; the lag from the move to the page's sync,
 * over the phases of the move against the probes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LAST_CACHE, mirrorQuery } from '@/lib/v2/mirrorCache';
import { GRID_EARLY_MS, GRID_PROBE_MS, gridSync } from '@/lib/v2/live/gridSync';

const PERIOD = 300_000;
const sMaxAge = (cc: string) => Number(/s-maxage=(\d+)/.exec(cc)?.[1] ?? NaN) * 1_000;

/** the lag (ms) from the mirror's move to the page's sync, the move `phase` ms after the first probe's time */
async function lagOnce(ttl: number, phase: number): Promise<number> {
  vi.useFakeTimers();
  const t0 = Date.now();
  // the mirror: epoch 11 from t0 + 1 s, 12 from the next move
  const move = t0 + 1_000 + PERIOD - GRID_EARLY_MS - 1_000 + phase;
  const origin = (t: number) => (t >= move ? 12n : 11n);
  // the edge: one copy, kept `ttl` ms from the request that missed
  let copy: { v: bigint; at: number } | null = null;
  const edge = async () => {
    const t = Date.now();
    if (!copy || t >= copy.at + ttl) copy = { v: origin(t), at: t };
    return copy.v;
  };
  let syncedAt = -1;
  const g = gridSync({ probe: edge, periodMs: () => PERIOD, sync: () => { if (syncedAt < 0) syncedAt = Date.now(); } });
  g.saw(10n);
  await vi.advanceTimersByTimeAsync(2_000);
  g.saw(11n); // the move to 11 seen between t0 and t0 + 2 s: the next one is due at t0 + PERIOD
  await vi.advanceTimersByTimeAsync(PERIOD - GRID_EARLY_MS - 2_000 - 1_000);
  for (let i = 0; i < 200 && syncedAt < 0; i++) await vi.advanceTimersByTimeAsync(250);
  g.stop();
  vi.useRealTimers();
  return syncedAt - move;
}

async function lags(ttl: number): Promise<{ max: number; mean: number }> {
  const out: number[] = [];
  for (let phase = 0; phase < 8_000; phase += 250) out.push(await lagOnce(ttl, phase));
  expect(out.every((l) => l >= 0)).toBe(true);
  return { max: Math.max(...out), mean: out.reduce((a, b) => a + b, 0) / out.length };
}

describe('privacy-2026-11 fix 9: ?last kept 3 s at the edge', () => {
  afterEach(() => vi.useRealTimers());

  it('the route asks the edge and the browser to keep ?last=1 3 s, and a window still for a year', () => {
    expect(LAST_CACHE).toBe('public, max-age=3, s-maxage=3');
    expect(mirrorQuery(new URLSearchParams('last=1'))?.cache).toBe('public, max-age=3, s-maxage=3');
    expect(mirrorQuery(new URLSearchParams('epoch=5'))?.cache).toContain('s-maxage=31536000');
  });

  it('a lone wallet syncs within s-maxage + one probe of the move; with 10 s it waited longer (positive control)', async () => {
    const now = await lags(sMaxAge(LAST_CACHE));
    const before = await lags(10_000);
    console.log(`FIX9-LAG ttl ${sMaxAge(LAST_CACHE)} ms: max ${now.max} ms, mean ${Math.round(now.mean)} ms; ttl 10000 ms: max ${before.max} ms, mean ${Math.round(before.mean)} ms`);
    expect(now.max).toBeLessThanOrEqual(sMaxAge(LAST_CACHE) + GRID_PROBE_MS);
    expect(before.max).toBeGreaterThan(now.max + 4_000);
    expect(before.mean).toBeGreaterThan(now.mean + 2_000);
  });
});
