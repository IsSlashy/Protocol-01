/**
 * privacy-2026-11 fix 4 (plan review W5): the private balances made the earlier way on 2026-10-07 (10:11 to 15:27 UTC,
 * the web app's store "styx-v2-wallet") keep the master secret in clear in IndexedDB; any wallet on the device opens
 * them. At open they are sealed under the opening wallet's local key like a plug-and-play balance, the master secret
 * first and crash-safe: its clear row is replaced only after a sealed copy was written and read back.
 */
import { describe, expect, it } from 'vitest';
import { sealClearBalance, sealedRecords, sealedStorage, WrongLocalKeyError } from '../src/easy';
import { MemoryStore, type KeyValueStore } from '../src/vault';
import { wordsOf } from '../src/keys';
import { fresh, world } from './world.js';

const KEY_A = new Uint8Array(32).fill(0xa1);
const KEY_B = new Uint8Array(32).fill(0xb2);
const hex = (b: Uint8Array | undefined) => (b ? Buffer.from(b).toString('hex') : 'none');
const snapshot = async (s: MemoryStore) => new Map([...s.m].map(([k, v]) => [k, hex(v)]));

/** a store in the shape of 2026-10-07: the core made it over the raw store (setup dialog), then one deposit */
async function earlierStore() {
  const raw = new MemoryStore();
  const W = world();
  const A = W.mk({ storage: raw });
  const made = await A.wal.create();
  const dep = fresh();
  await A.wal.deposit(5_000_000n, { address: dep.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep.toBytes(), d, x) });
  A.wal.lock();
  // the screens' records of that version, in clear beside it
  raw.m.set('v2:static-address', new TextEncoder().encode('"styx1..."'));
  return { raw, W, words: made.words, ms: raw.m.get('wallet:ms')!.slice() };
}

describe('privacy-2026-11 fix 4: a balance of 2026-10-07 is sealed at open', () => {
  it('the shape of 2026-10-07: the master secret and the counters in clear (positive control of the migration)', async () => {
    const { raw, words, ms } = await earlierStore();
    expect(ms).toHaveLength(32);
    expect(wordsOf(ms)).toEqual(words);
    expect(new TextDecoder().decode(raw.m.get('wallet:mode'))).toMatch(/everlasting|recoverable/);
  }, 120_000);

  it('sealed under the opening wallet: no clear secret left, the same balance opens through the seal, another key does not', async () => {
    const { raw, W, words, ms } = await earlierStore();
    const vaultRows = [...raw.m].filter(([k]) => k.startsWith('v2h:') || k.startsWith('v2e:')).map(([k, v]) => [k, hex(v)]);
    expect(vaultRows.length).toBeGreaterThan(0);
    expect(await sealClearBalance(raw, KEY_A)).toBe('sealed');
    // no row holds the master secret in clear, nor any 32-byte window of it
    const msHex = hex(ms);
    for (const [k, v] of raw.m) expect(hex(v).includes(msHex), k).toBe(false);
    expect(raw.m.get('wallet:ms')).toHaveLength(24 + 32 + 16);
    for (const k of [...raw.m.keys()].filter((x) => x.startsWith('wallet:'))) {
      await expect(sealedStorage(raw, KEY_A).get(k)).resolves.toBeDefined();
    }
    expect(raw.m.has('easy:seal-stage')).toBe(false);
    // the vault rows are sealed under the vault key already: unchanged
    for (const [k, v] of vaultRows) expect(hex(raw.m.get(k as string))).toBe(v);
    // the same balance opens through the seal (its words, its deposit)
    const A = W.mk({ storage: sealedStorage(raw, KEY_A) });
    await A.wal.unlock();
    expect(A.wal.vault().all().some((e) => e.type === 'deposit')).toBe(true);
    expect(wordsOf((await sealedStorage(raw, KEY_A).get('wallet:ms'))!)).toEqual(words);
    // another wallet's key opens nothing and changes nothing
    await expect(sealedStorage(raw, KEY_B).get('wallet:ms')).rejects.toBeInstanceOf(WrongLocalKeyError);
    const before = await snapshot(raw);
    expect(await sealClearBalance(raw, KEY_B)).toBe('other');
    expect(await snapshot(raw)).toEqual(before);
    // run again under the same key: nothing to do
    expect(await sealClearBalance(raw, KEY_A)).toBe('already');
    expect(await snapshot(raw)).toEqual(before);
  }, 120_000);

  it('an empty store: nothing', async () => {
    const raw = new MemoryStore();
    expect(await sealClearBalance(raw, KEY_A)).toBe('none');
    expect(raw.m.size).toBe(0);
  });

  it('the screens\' records move into the sealed records of the same key', async () => {
    const raw = new MemoryStore();
    const rec = sealedRecords(raw, KEY_A);
    await rec.put('static-address', new TextEncoder().encode('"x"'));
    expect(await rec.keys()).toEqual(['static-address']);
    expect([...raw.m.keys()]).toEqual(['easy:app:static-address']);
    await expect(sealedRecords(raw, KEY_B).get('static-address')).rejects.toBeInstanceOf(WrongLocalKeyError);
  });
});

/** the raw store with a crash (a throw) at the nth put, and reads that can be falsified */
function crashing(inner: MemoryStore, o: { crashAtPut?: number; falsify?: (k: string) => boolean }): KeyValueStore & { puts: number } {
  const s = {
    puts: 0,
    async get(k: string) {
      const v = await inner.get(k);
      if (v && o.falsify?.(k)) {
        const x = v.slice();
        x[x.length - 1] ^= 1;
        return x;
      }
      return v;
    },
    async put(k: string, v: Uint8Array) {
      s.puts++;
      if (s.puts === o.crashAtPut) throw new Error('crash');
      await inner.put(k, v);
    },
    delete: (k: string) => inner.delete(k),
    keys: () => inner.keys(),
  };
  return s;
}

describe('privacy-2026-11 fix 4: crash-safe', () => {
  it('a crash at every write: the master secret is always there, clear or sealed, and a run after it finishes', async () => {
    const { raw, ms } = await earlierStore();
    const base = await snapshot(raw);
    const total = await (async () => {
      const copy = new MemoryStore();
      for (const [k, v] of raw.m) copy.m.set(k, v.slice());
      const c = crashing(copy, {});
      await sealClearBalance(c, KEY_A);
      return c.puts;
    })();
    expect(total).toBeGreaterThanOrEqual(3);
    for (let n = 1; n <= total; n++) {
      const copy = new MemoryStore();
      for (const [k, v] of raw.m) copy.m.set(k, v.slice());
      await expect(sealClearBalance(crashing(copy, { crashAtPut: n }), KEY_A)).rejects.toThrow('crash');
      // the secret is readable: in clear, or sealed under A
      const left = copy.m.get('wallet:ms')!;
      const readable = left.length === 32 ? left : await sealedStorage(copy, KEY_A).get('wallet:ms');
      expect(hex(readable), `crash at put ${n}`).toBe(hex(ms));
      // another wallet opening it meanwhile changes nothing (the staged copy or the secret is A's)
      if (n > 1) {
        const before = await snapshot(copy);
        expect(await sealClearBalance(copy, KEY_B), `crash at put ${n}`).toBe('other');
        expect(await snapshot(copy)).toEqual(before);
      }
      // A's next open finishes it
      expect(await sealClearBalance(copy, KEY_A)).toBe('sealed');
      expect(hex(await sealedStorage(copy, KEY_A).get('wallet:ms'))).toBe(hex(ms));
      expect(copy.m.has('easy:seal-stage')).toBe(false);
      for (const k of [...copy.m.keys()].filter((x) => x.startsWith('wallet:'))) await expect(sealedStorage(copy, KEY_A).get(k)).resolves.toBeDefined();
    }
    expect(await snapshot(raw)).toEqual(base);
  }, 120_000);

  it('a sealed copy that does not read back: the clear row is never touched', async () => {
    const { raw, ms } = await earlierStore();
    const c = crashing(raw, { falsify: (k) => k === 'easy:seal-stage' });
    await expect(sealClearBalance(c, KEY_A)).rejects.toThrow('did not read back');
    expect(hex(raw.m.get('wallet:ms'))).toBe(hex(ms));
    const c2 = crashing(raw, { falsify: (k) => k === 'wallet:ms' && raw.m.get(k)!.length !== 32 });
    await expect(sealClearBalance(c2, KEY_A)).rejects.toThrow('did not read back');
    // the staged copy stays (sealed, under A) until a run reads its own write back
    expect(hex(await sealedStorage(raw, KEY_A).get('easy:seal-stage'))).toBe(hex(ms));
    expect(await sealClearBalance(raw, KEY_A)).toBe('sealed');
    expect(hex(await sealedStorage(raw, KEY_A).get('wallet:ms'))).toBe(hex(ms));
  }, 120_000);

  it('another row that does not read back: refused, and the next run finishes it', async () => {
    const { raw, ms } = await earlierStore();
    const mode = raw.m.get('wallet:mode')!.slice();
    const c = crashing(raw, { falsify: (k) => k === 'wallet:mode' && raw.m.get(k)!.length !== mode.length });
    await expect(sealClearBalance(c, KEY_A)).rejects.toThrow('wallet:mode did not read back');
    expect(raw.m.has('easy:seal-stage')).toBe(true);
    expect(await sealClearBalance(raw, KEY_A)).toBe('sealed');
    expect(hex(await sealedStorage(raw, KEY_A).get('wallet:mode'))).toBe(hex(mode));
    expect(hex(await sealedStorage(raw, KEY_A).get('wallet:ms'))).toBe(hex(ms));
    expect(raw.m.has('easy:seal-stage')).toBe(false);
  }, 120_000);
});
