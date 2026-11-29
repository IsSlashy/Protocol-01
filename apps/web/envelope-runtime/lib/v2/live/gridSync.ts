/**
 * speed2-2026-10-15 item 1 (founder pick): the wallet asks the mirror for a new window when the mirror's grid says one
 * is due, not only on the page's 20 s tick. The mirror completes one window per epoch, on a fixed grid of slots; the
 * page saw a median 13.3 s between a window's availability and its GET, the phase of the tick (speedstudy 2026-10-15
 * M-B). Wallet only: no rule, no new request (the probe is the sync's own `?last=1`, the same for every wallet, cached
 * a few seconds at the edge), and the timing follows the public grid, the same for every wallet.
 *
 * How: every `?last` answer is noted (the sync's own and the probes'). When the epoch moves by one between two answers
 * less than GRID_MAX_BRACKET_MS apart, the next move is due one epoch later (E slots at the slot time the synced
 * checkpoints show); the page then asks `?last` every GRID_PROBE_MS from GRID_EARLY_MS before it until it moves (then
 * it syncs), or until GRID_LATE_MS past it (then the tick alone goes on, as before). Nothing else changes: the tick
 * stays, and a probe that fails is only skipped.
 */
import type { MirrorClient } from "@protocol-01/pool-core/envelope";

export const GRID_PROBE_MS = 2_000;
/** the probing starts this long before the predicted move (the move's own spread: the edge cache, slot times) */
export const GRID_EARLY_MS = 3_000;
/** and stops this long after it */
export const GRID_LATE_MS = 30_000;
/** a move seen less precisely than this (the first answers of a page, a tab asleep) schedules nothing */
export const GRID_MAX_BRACKET_MS = 25_000;

export interface GridSync {
  /** a `?last=1` answer the page got */
  saw(epoch: bigint): void;
  stop(): void;
}

export function gridSync(o: {
  /** the mirror's last completed epoch (`?last=1`) */
  probe: () => Promise<bigint>;
  /** one epoch in ms at the chain's slot time, null while it is not known */
  periodMs: () => number | null;
  /** the page's sync (it joins one that runs) */
  sync: () => void;
  now?: () => number;
}): GridSync {
  const now = o.now ?? Date.now;
  let last: bigint | null = null;
  // when an answer last said `last` (the move came after it)
  let lastAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let until = 0;
  let stopped = false;

  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  /** the move to `last` came between lo and hi: probe around the next one */
  function plan(lo: number, hi: number) {
    clear();
    const period = o.periodMs();
    if (stopped || !period || hi - lo > GRID_MAX_BRACKET_MS) return;
    until = hi + period + GRID_LATE_MS;
    timer = setTimeout(probe, Math.max(0, lo + period - GRID_EARLY_MS - now()));
  }
  async function probe() {
    timer = null;
    if (stopped) return;
    const before = last;
    const e = await o.probe().catch(() => null);
    if (stopped) return;
    if (e !== null) saw(e);
    if (e !== null && before !== null && e > before) return o.sync();
    if (timer === null && now() < until) timer = setTimeout(probe, GRID_PROBE_MS);
  }
  function saw(e: bigint) {
    const t = now();
    if (last === null) {
      last = e;
      lastAt = t;
      return;
    }
    // an older answer (another edge's cache) says nothing
    if (e < last) return;
    if (e === last) {
      lastAt = t;
      return;
    }
    const lo = lastAt;
    const one = e === last + 1n;
    last = e;
    lastAt = t;
    if (one) plan(lo, t);
    else clear();
  }
  return {
    saw,
    stop() {
      stopped = true;
      clear();
    },
  };
}

/**
 * The mirror the core reads, its `?last` answers told to `saw` (the windows pass as they are). verify7-2026-10-17: the
 * private balance turns the ranges off through this mirror after a refused window or a failed check against the chain
 * (easy.ts openPrivateBalance), so `dropRanges` reaches the mirror under it; without it a bad range was read again.
 */
export function watchLast(m: MirrorClient, saw: (epoch: bigint) => void): MirrorClient {
  return {
    async lastCompletedEpoch() {
      const e = await m.lastCompletedEpoch();
      saw(e);
      return e;
    },
    window: (e) => m.window(e),
    dropRanges: () => m.dropRanges?.(),
  };
}
