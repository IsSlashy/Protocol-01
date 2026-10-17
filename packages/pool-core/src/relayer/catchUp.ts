/**
 * w1fix-2026-10-17 (finding W1, xlock lane): a worker on a fresh volume acknowledged every submission and ran none of
 * them until its replica had pulled every window since the pool's first epoch (6,283 on devnet that day), with no log
 * line and a job status of "unknown" all along. Here the replica follows the mirror out of any request: a pass at start,
 * then one every `everyMs`. A pass logs where it stands, builds the windows ahead of the replica `concurrency` at a time
 * (the mirror shares a window being built, so the in-order pull takes each one as it is done) and the replica pulls
 * them. `ready()` is false while the replica is more than `lagWindows` behind the last completed epoch, or before the
 * first read of it: the relayer then answers "not ready" instead of an ack (relayer/index.ts RelayerConfig.ready).
 */
import type { Mirror } from '../mirror/index';
import type { MirrorClient } from '../sync';

export interface CatchUpConfig {
  /** windows built at once ahead of the replica (default 6, as the seeding script of the xlock run) */
  concurrency?: number;
  /** the replica counts as caught up this many windows behind the last completed epoch (default 2: a few seconds) */
  lagWindows?: number;
  /** one progress line every this many windows pulled (default 100) */
  progressEvery?: number;
  /** the next pass, this long after one ends (default 30,000 ms) */
  everyMs?: number;
}

export interface CatchUp {
  /** the replica is at most lagWindows behind the last completed epoch read */
  ready(): boolean;
  /** one pass now (a pass running is shared); rejects when a window cannot be pulled */
  pass(): Promise<void>;
  /** a pass now, then one every everyMs after each ends */
  start(): void;
  stop(): void;
  state(): { next: bigint; last: bigint | null; ready: boolean };
}

export function createCatchUp(
  replica: { readonly nextEpoch: bigint; pull(m: MirrorClient): Promise<unknown> },
  mirror: Mirror,
  o: CatchUpConfig & { log?: (line: string) => void; now?: () => number } = {},
): CatchUp {
  const now = o.now ?? (() => Date.now());
  const log = o.log ?? (() => {});
  const lag = BigInt(Math.max(0, o.lagWindows ?? 2));
  const every = Math.max(1, o.progressEvery ?? 100);
  const lanes = Math.max(1, o.concurrency ?? 6);
  const everyMs = o.everyMs ?? 30_000;
  let last: bigint | null = null;
  const ready = () => last !== null && last + 1n - replica.nextEpoch <= lag;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  async function once(): Promise<void> {
    last = await mirror.lastCompletedEpoch();
    const from = replica.nextEpoch;
    const behind = last + 1n - from;
    // a replica within the lag is pulled quietly (the steady state of a worker whose volume holds its windows)
    const loud = behind > lag;
    const t0 = now();
    if (loud) log(`catch-up: the replica is at window ${from}, ${behind} to pull (last completed epoch ${last}); payments are answered "catching up" until it is done`);
    // the windows ahead of the replica, `lanes` at a time, oldest first; a lane whose build fails goes on to the next
    // window (the in-order pull builds that one again itself, and stops the pass if it fails there too)
    let cursor = from;
    const top = last;
    let halted = false;
    const lane = async () => {
      while (!halted && !stopped && cursor <= top) {
        const e = cursor;
        cursor = e + 1n;
        await mirror.window(e).catch(() => {});
      }
    };
    const ahead = loud ? Promise.all(Array.from({ length: lanes }, lane)) : Promise.resolve([]);
    let pulled = 0;
    const client: MirrorClient = {
      lastCompletedEpoch: async () => (last = await mirror.lastCompletedEpoch()),
      window: async (e) => {
        const w = await mirror.window(e);
        pulled++;
        if (loud && pulled % every === 0) {
          // the epochs completed since the pass began count too: ready() never compares with a last epoch long gone
          last = await mirror.lastCompletedEpoch().catch(() => last!);
          log(`catch-up: ${pulled} windows pulled, ${last - e} left (window ${e} of ${last}), ${Math.round((now() - t0) / 1_000)} s`);
        }
        return w;
      },
    };
    try {
      await replica.pull(client);
    } finally {
      halted = true;
      await ahead;
    }
    if (loud) log(`catch-up: done, ${pulled} windows in ${Math.round((now() - t0) / 1_000)} s; payments are taken again`);
  }

  function pass(): Promise<void> {
    if (running) return running;
    const p = once().catch((e) => {
      log(`catch-up: stopped at window ${replica.nextEpoch}${last !== null ? ` of ${last}` : ''}: ${String((e as Error).message).slice(0, 160)}; again in ${Math.round(everyMs / 1_000)} s`);
      throw e;
    }).finally(() => { if (running === p) running = null; });
    running = p;
    return p;
  }

  function loop(): void {
    if (stopped) return;
    void pass().catch(() => {}).finally(() => {
      if (stopped) return;
      timer = setTimeout(loop, everyMs);
      (timer as { unref?: () => void }).unref?.();
    });
  }

  return {
    ready,
    pass,
    start: () => { stopped = false; loop(); },
    stop: () => { stopped = true; if (timer) clearTimeout(timer); timer = null; },
    state: () => ({ next: replica.nextEpoch, last, ready: ready() }),
  };
}
