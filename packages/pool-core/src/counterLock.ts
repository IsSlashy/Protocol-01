/**
 * A wallet counter moved under a lock (audit 2026-12-04, W-8 and the counter part of W-14). Browser-safe.
 *
 * The deposit index and the one-time deposit key index are each a number in the wallet's store. Handing one out is a
 * read, then a write of the number plus one. Two tabs of one browser share the store, so two tabs that read before
 * either writes hand out the same index: two public deposits then carry the same derived secrets, and anyone reading
 * the chain ties the two paying wallets to one user.
 *
 * Here the read and the write run under one exclusive lock named after the store key. In a browser the lock is the Web
 * Locks API (`navigator.locks`), which every tab and worker of the origin shares. Where that API is missing (Node, an
 * insecure context, an old browser) the lock is a queue inside this JavaScript context only: two callers of one tab
 * still never share an index, two tabs are not covered there.
 *
 * What this does NOT cover: two devices on the same words. They share no store and no lock, so each can hand out the
 * same index before it has seen the other's deposit on chain.
 */
import type { KeyValueStore } from './vault';

interface WebLocks { request<T>(name: string, cb: () => Promise<T>): Promise<T> }

/** the lock every tab of the origin takes for one store key */
export const counterLockName = (key: string): string => `styx-counter:${key}`;

const queues = new Map<string, Promise<unknown>>();

function webLocks(): WebLocks | null {
  const l = (globalThis as { navigator?: { locks?: Partial<WebLocks> } }).navigator?.locks;
  return l && typeof l.request === 'function' ? (l as WebLocks) : null;
}

/** `fn` alone under the lock of `name`; the lock is released when `fn` settles, whether it resolves or throws */
export async function withCounterLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = webLocks();
  if (locks) return locks.request(name, fn);
  const before = queues.get(name) ?? Promise.resolve();
  const run = before.then(fn);
  const tail = run.then(() => undefined, () => undefined);
  queues.set(name, tail);
  void tail.then(() => { if (queues.get(name) === tail) queues.delete(name); });
  return run;
}

function parse(key: string, raw: Uint8Array | undefined): bigint {
  if (raw === undefined) return 0n;
  const t = new TextDecoder().decode(raw);
  if (!/^(0|[1-9][0-9]*)$/.test(t)) throw new Error(`counter ${key}: not a number`);
  return BigInt(t);
}
const bytes = (n: bigint) => new TextEncoder().encode(n.toString());

/** the counter as the store has it now (0 when never written) */
export async function readCounter(storage: KeyValueStore, key: string): Promise<bigint> {
  return parse(key, await storage.get(key));
}

/**
 * The next unused value of the counter. The store holds the value plus one before this returns, so a crash after the
 * return never hands the same value out again, and no other caller under the lock reads the value in between.
 */
export function drawCounter(storage: KeyValueStore, key: string): Promise<bigint> {
  return withCounterLock(counterLockName(key), async () => {
    const i = parse(key, await storage.get(key));
    await storage.put(key, bytes(i + 1n));
    return i;
  });
}

/** Move the counter up to `floor` when it is below it; a counter already at or past `floor` is left as it is. */
export function raiseCounter(storage: KeyValueStore, key: string, floor: bigint): Promise<void> {
  if (floor < 0n) throw new Error(`counter ${key}: floor`);
  return withCounterLock(counterLockName(key), async () => {
    if (parse(key, await storage.get(key)) < floor) await storage.put(key, bytes(floor));
  });
}
