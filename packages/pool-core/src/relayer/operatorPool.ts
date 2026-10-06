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
}

export function createOperatorPool(buffers: readonly PublicKey[]): OperatorPool {
  if (buffers.length === 0) throw new Error('at least one operator buffer');
  const free = [...buffers];
  const holders = new Set<string>();
  const queue: { id: string; take: (b: PublicKey) => void }[] = [];
  function give(b: PublicKey): void {
    const next = queue.shift();
    if (next) next.take(b);
    else free.push(b);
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
  };
}
