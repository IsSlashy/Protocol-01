/**
 * WP10c (founder point 45): the fixed set of operator buffers our relayer reuses flow after flow (1 on the mainnet
 * launch budget, 2 on devnet). A flow takes a free buffer or waits its turn in one FIFO queue: waiting is accepted,
 * failing for lack of float is not. The queue position of a job is readable (the client's status). Nothing here
 * touches the chain; the runner leases, releases and recovers the buffer it is handed.
 */
import type { PublicKey } from '@solana/web3.js';

export interface OperatorLoan { buffer: PublicKey; release(): void }

export interface OperatorPool {
  readonly buffers: readonly PublicKey[];
  /** a free buffer for job `id`, in arrival order; rejects when `signal` aborts first */
  acquire(id: string, signal?: AbortSignal): Promise<OperatorLoan>;
  /** 0 while job `id` holds a buffer, n >= 1 while n - 1 jobs wait before it, null when unknown */
  position(id: string): number | null;
  /** jobs waiting for a buffer now */
  waiting(): number;
  /** buffers in use now */
  busy(): number;
  /**
   * run2 relayer (D25): a restarted worker found job `id`'s flow in the live lease of `buffer`: the buffer leaves the
   * free list for that job, and acquire(id) takes it whatever the queue (`onTaken` runs then). The hold lasts as long
   * as the job may still come: it ends when the job takes the buffer, when the relayer says the job ended without it
   * (drop), or after `ms`, the backstop (the lease's own longest life, after which there is nothing to resume). On the
   * last two `onExpire` runs (it releases the lease), then the buffer is free again. A buffer in use is not held.
   * Review 2026-11-09: the hold was a 60 s clock, shorter than the wait for a killed run's pool transaction.
   */
  hold(buffer: PublicKey, id: string, ms: number, onExpire: () => Promise<void>, onTaken?: () => void): boolean;
  /** the job `id` ended without taking its held buffer: the hold ends now (its onExpire runs); false when none */
  drop(id: string): Promise<boolean>;
  /** buffers held for a job now (D25) */
  held(): number;
  /**
   * run2 relayer review (2026-11-09): a killed worker may have transactions in flight on `buffer` (a chunk write names
   * no lease nonce, so a late one would land in the next lease and overwrite another job's chunk). Until `ready`
   * resolves (a blockhash life has passed on the chain) the buffer goes to no job but the one it is held for.
   */
  cool(buffer: PublicKey, ready: Promise<void>): void;
  /** buffers cooling now */
  cooling(): number;
}

export function createOperatorPool(buffers: readonly PublicKey[]): OperatorPool {
  if (buffers.length === 0) throw new Error('at least one operator buffer');
  const free = [...buffers];
  const holders = new Set<string>();
  const queue: { id: string; take: (b: PublicKey) => void }[] = [];
  const holds = new Map<string, { b: PublicKey; timer: ReturnType<typeof setTimeout>; onExpire: () => Promise<void>; onTaken?: () => void }>();
  // buffers cooling (review 2026-11-09), and those of them given back meanwhile, parked until their cooling ends
  const cold = new Set<string>();
  const parked: PublicKey[] = [];
  function give(b: PublicKey): void {
    if (cold.has(b.toBase58())) { parked.push(b); return; }
    const next = queue.shift();
    if (next) next.take(b);
    else free.push(b);
  }
  async function endHold(id: string): Promise<boolean> {
    const h = holds.get(id);
    if (!h) return false;
    holds.delete(id);
    clearTimeout(h.timer);
    try { await h.onExpire(); } catch { /* the next lease of this buffer, or the worker's next start, releases it */ }
    give(h.b);
    return true;
  }
  return {
    buffers,
    acquire(id, signal) {
      return new Promise<OperatorLoan>((ok, fail) => {
        const loan = (b: PublicKey): OperatorLoan => {
          holders.add(id);
          let done = false;
          return { buffer: b, release: () => { if (done) return; done = true; holders.delete(id); give(b); } };
        };
        if (signal?.aborted) { fail(new Error('aborted before a buffer was free')); return; }
        const h = holds.get(id);
        if (h) { holds.delete(id); clearTimeout(h.timer); h.onTaken?.(); ok(loan(h.b)); return; }
        const b = free.shift();
        if (b) { ok(loan(b)); return; }
        const entry = { id, take: (x: PublicKey) => { signal?.removeEventListener('abort', onAbort); ok(loan(x)); } };
        const onAbort = () => {
          const i = queue.indexOf(entry);
          if (i >= 0) queue.splice(i, 1);
          fail(new Error('aborted while waiting for an operator buffer'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        queue.push(entry);
      });
    },
    position(id) {
      if (holders.has(id)) return 0;
      const i = queue.findIndex((q) => q.id === id);
      return i >= 0 ? i + 1 : null;
    },
    waiting: () => queue.length,
    busy: () => holders.size,
    hold(b, id, ms, onExpire, onTaken) {
      // a free buffer, or one parked while it cools (the job it is held for may take it: its late writes are its own)
      const from = [free, parked].find((l) => l.some((x) => x.equals(b)));
      if (!from || holds.has(id)) return false;
      from.splice(from.findIndex((x) => x.equals(b)), 1);
      const timer = setTimeout(() => { if (holds.get(id)?.b === b) void endHold(id); }, ms);
      (timer as { unref?: () => void }).unref?.();
      holds.set(id, { b, timer, onExpire, onTaken });
      return true;
    },
    drop: (id) => endHold(id),
    held: () => holds.size,
    cool(b, ready) {
      const k = b.toBase58();
      if (cold.has(k)) return;
      cold.add(k);
      const i = free.findIndex((x) => x.equals(b));
      if (i >= 0) { free.splice(i, 1); parked.push(b); }
      const done = () => {
        cold.delete(k);
        const j = parked.findIndex((x) => x.equals(b));
        if (j >= 0) { parked.splice(j, 1); give(b); }
      };
      // a wait that fails must not lend the buffer early: the caller's promise only resolves (service.ts pastHeight)
      void ready.then(done, () => {});
    },
    cooling: () => cold.size,
  };
}
