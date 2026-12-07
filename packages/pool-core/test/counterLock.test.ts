/**
 * W-8 (audit 2026-12-04): a wallet counter is handed out under a lock, so two callers never get the same index.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { counterLockName, drawCounter, raiseCounter, readCounter, withCounterLock } from '../src/counterLock';
import type { KeyValueStore } from '../src/vault';

/** a store whose every call yields first, like IndexedDB: a read and the write after it are never one step */
function slowStore(): KeyValueStore & { m: Map<string, Uint8Array> } {
  const m = new Map<string, Uint8Array>();
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  return {
    m,
    async get(k) { await tick(); return m.get(k); },
    async put(k, v) { await tick(); m.set(k, v); },
    async delete(k) { await tick(); m.delete(k); },
    async keys() { await tick(); return [...m.keys()]; },
  };
}
const text = (s: KeyValueStore & { m: Map<string, Uint8Array> }, k: string) => new TextDecoder().decode(s.m.get(k)!);
const KEY = 'wallet:depctr';

const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
afterEach(() => {
  if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete (globalThis as { navigator?: unknown }).navigator;
});
function setLocks(locks: unknown) {
  Object.defineProperty(globalThis, 'navigator', { value: { locks }, configurable: true, writable: true });
}

describe('a wallet counter under its lock', () => {
  it('the unlocked read-then-write this replaces does hand one index out twice (the race is real on this store)', async () => {
    const s = slowStore();
    const old = async () => {
      const i = await readCounter(s, KEY);
      await s.put(KEY, new TextEncoder().encode((i + 1n).toString()));
      return i;
    };
    expect(await Promise.all([old(), old()])).toEqual([0n, 0n]);
  });

  it('twenty draws at once give twenty different indices and leave the counter at twenty', async () => {
    setLocks(undefined);
    const s = slowStore();
    const got = await Promise.all(Array.from({ length: 20 }, () => drawCounter(s, KEY)));
    expect(got).toEqual(Array.from({ length: 20 }, (_, i) => BigInt(i)));
    expect(text(s, KEY)).toBe('20');
  });

  it('a draw starts at the stored value and the store holds the value plus one before it returns', async () => {
    const s = slowStore();
    s.m.set(KEY, new TextEncoder().encode('41'));
    expect(await drawCounter(s, KEY)).toBe(41n);
    expect(text(s, KEY)).toBe('42');
    expect(await readCounter(s, KEY)).toBe(42n);
  });

  it('two keys do not wait for each other and keep their own numbers', async () => {
    const s = slowStore();
    const [a, b, c] = await Promise.all([drawCounter(s, 'a'), drawCounter(s, 'b'), drawCounter(s, 'a')]);
    expect([a, b, c]).toEqual([0n, 0n, 1n]);
    expect(counterLockName('a')).not.toBe(counterLockName('b'));
  });

  it('raise moves a low counter up, never moves one down, and never undoes a draw made at the same time', async () => {
    const s = slowStore();
    await raiseCounter(s, KEY, 40n);
    expect(text(s, KEY)).toBe('40');
    await raiseCounter(s, KEY, 7n);
    expect(text(s, KEY)).toBe('40');
    await raiseCounter(s, KEY, 40n);
    expect(text(s, KEY)).toBe('40');
    const [i] = await Promise.all([drawCounter(s, KEY), raiseCounter(s, KEY, 41n), drawCounter(s, KEY)]);
    expect(i).toBe(40n);
    expect(text(s, KEY)).toBe('42');
    await expect(async () => raiseCounter(s, KEY, -1n)).rejects.toThrow('floor');
  });

  it('a stored value that is not a plain number is refused and left untouched', async () => {
    const s = slowStore();
    for (const bad of ['', ' 3', '0x10', '-1', '03', '1e3', 'abc']) {
      s.m.set(KEY, new TextEncoder().encode(bad));
      await expect(drawCounter(s, KEY)).rejects.toThrow('not a number');
      await expect(raiseCounter(s, KEY, 5n)).rejects.toThrow('not a number');
      expect(text(s, KEY)).toBe(bad);
    }
  });

  it('a failed step releases the lock: the next draw runs and the failed one moved nothing', async () => {
    setLocks(undefined);
    const s = slowStore();
    const put = s.put.bind(s);
    let fail = true;
    s.put = async (k, v) => { if (fail) { fail = false; throw new Error('disk'); } return put(k, v); };
    const first = drawCounter(s, KEY);
    const second = drawCounter(s, KEY);
    await expect(first).rejects.toThrow('disk');
    expect(await second).toBe(0n);
    expect(text(s, KEY)).toBe('1');
  });

  it('without the Web Locks API the steps of one name run one after the other, in the order asked', async () => {
    setLocks(undefined);
    const order: string[] = [];
    const step = (n: string, ms: number) => withCounterLock('x', async () => {
      order.push(`in ${n}`);
      await new Promise((r) => setTimeout(r, ms));
      order.push(`out ${n}`);
      return n;
    });
    expect(await Promise.all([step('a', 15), step('b', 1), step('c', 5)])).toEqual(['a', 'b', 'c']);
    expect(order).toEqual(['in a', 'out a', 'in b', 'out b', 'in c', 'out c']);
  });

  it('a step asked after the first one ended, while the second still runs, waits for the second', async () => {
    setLocks(undefined);
    const order: string[] = [];
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const step = (n: string, ms: number) => withCounterLock('y', async () => { order.push(`in ${n}`); await wait(ms); order.push(`out ${n}`); });
    const a = step('a', 5);
    const b = step('b', 40);
    await a;
    await wait(10);
    const c = step('c', 1);
    await Promise.all([b, c]);
    expect(order).toEqual(['in a', 'out a', 'in b', 'out b', 'in c', 'out c']);
  });

  it('with the Web Locks API every draw asks the lock named after the store key, and runs inside it', async () => {
    const asked: string[] = [];
    let inside = 0;
    let chain: Promise<unknown> = Promise.resolve();
    setLocks({
      request<T>(name: string, cb: () => Promise<T>): Promise<T> {
        asked.push(name);
        const run = chain.then(async () => { inside++; try { return await cb(); } finally { inside--; } });
        chain = run.catch(() => undefined);
        return run;
      },
    });
    const s = slowStore();
    const get = s.get.bind(s);
    const seen: number[] = [];
    s.get = async (k) => { seen.push(inside); return get(k); };
    const got = await Promise.all([drawCounter(s, KEY), drawCounter(s, KEY), raiseCounter(s, KEY, 1n)]);
    expect(got.slice(0, 2)).toEqual([0n, 1n]);
    expect(asked).toEqual(['styx-counter:wallet:depctr', 'styx-counter:wallet:depctr', 'styx-counter:wallet:depctr']);
    expect(seen).toEqual([1, 1, 1]);
  });

  it('a locks object without a request function is not used', async () => {
    setLocks({});
    const s = slowStore();
    expect(await Promise.all([drawCounter(s, KEY), drawCounter(s, KEY)])).toEqual([0n, 1n]);
  });
});
