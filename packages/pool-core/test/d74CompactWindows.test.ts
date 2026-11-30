/**
 * D74 (founder 2026-11-30, "Purger puis corriger"): the worker keeps its mirror windows compact on its volume
 * (`cwin:<e>`, compactWindow) instead of padded to 262,144 B a page (`win:<e>`), which filled the 5 GB volume of the
 * v2 worker on 2026-11-11. A volume written before holds padded windows: they are read as before and moved to the
 * compact form when read. These tests run the mirror and the catch-up on such mixed volumes, on the worker's FileStore
 * too, and pin what a stored window must be to be used (whole, of its epoch) and to count at a restart.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compactWindow, COMPACT_WINDOW_KEY, createMirror, encodeWindow, expandWindow, isCompactWindowOf, PADDED_WINDOW_KEY,
  WINDOW_BYTES, type EpochSource, type WindowStore,
} from '../src/mirror/index.js';
import { FileStore } from '../src/server/fileStore.js';
import { createCatchUp, heldWindows, type CatchUp } from '../src/relayer/catchUp.js';
import { PoolReplica, type MirrorClient } from '../src/sync.js';
import { concat } from '../src/felt.js';
import { h } from './fixture.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const fileStore = () => { const d = mkdtempSync(join(tmpdir(), 'd74-')); dirs.push(d); return { fs: new FileStore(d), dir: d }; };
const dec = (f: string) => Buffer.from(f, 'hex').toString('utf8');
const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);

/** events per epoch: none for most, a few small ones for some, two of 150,000 B (two pages) for epoch 7 */
const eventsOf = (e: bigint): Uint8Array[] =>
  e === 7n ? [bytes(150_000, 7), bytes(150_000, 8)] : e % 5n === 0n ? [bytes(40, Number(e % 251n)), bytes(3, 1)] : [];

function source(n: { last: bigint }, events: (e: bigint) => Uint8Array[] = () => []) {
  const built: bigint[] = [];
  const src: EpochSource = {
    lastCompletedEpoch: async () => n.last,
    async events(e) { built.push(e); await new Promise((r) => setTimeout(r, 0)); return events(e); },
  };
  return { src, built };
}
const memory = () => {
  const m = new Map<string, Uint8Array>();
  return {
    m,
    get: async (k: string) => m.get(k), put: async (k: string, v: Uint8Array) => { m.set(k, v); },
    delete: async (k: string) => { m.delete(k); }, keys: async () => [...m.keys()], size: async (k: string) => m.get(k)?.length,
  };
};
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
function watched(at: bigint[], cu: () => CatchUp) {
  const real = new PoolReplica(h);
  const seen: [bigint, boolean][] = [];
  return {
    real, seen,
    get nextEpoch() { return real.nextEpoch; },
    pull: (m: MirrorClient) => real.pull({ lastCompletedEpoch: () => m.lastCompletedEpoch(), window: async (e) => { if (at.includes(e)) seen.push([e, cu().ready()]); return m.window(e); } }),
  };
}

describe('D74: windows are kept compact', () => {
  it('a window built is stored compact under cwin:<e>, never padded, and reads back as the same bytes', async () => {
    const vol = memory();
    const s = source({ last: 20n }, eventsOf);
    const m = createMirror(s.src, vol);
    for (const e of [1n, 5n, 7n, 20n]) expect(same(await m.window(e), encodeWindow(e, eventsOf(e)))).toBe(true);
    expect([...vol.m.keys()].sort()).toEqual(['cwin:1', 'cwin:20', 'cwin:5', 'cwin:7']);
    expect(vol.m.get('cwin:1')!.length).toBeLessThan(16);
    expect(vol.m.get('cwin:5')!.length).toBeLessThan(80);
    expect(vol.m.get('cwin:7')!.length).toBeLessThan(2 * WINDOW_BYTES);
    expect(expandWindow(vol.m.get('cwin:7')!).length).toBe(2 * WINDOW_BYTES);
    // another worker on the same volume reads them without the source
    const t = source({ last: 20n }, eventsOf);
    const again = createMirror(t.src, vol);
    for (const e of [1n, 5n, 7n, 20n]) expect(same(await again.window(e), encodeWindow(e, eventsOf(e)))).toBe(true);
    expect(t.built).toEqual([]);
  });

  it('isCompactWindowOf: the compact window of its epoch only, whole', () => {
    const c = compactWindow(encodeWindow(9n, eventsOf(10n)));
    expect(isCompactWindowOf(c, 9n)).toBe(true);
    expect(isCompactWindowOf(c, 10n)).toBe(false);
    expect(isCompactWindowOf(c.subarray(0, c.length - 1), 9n)).toBe(false);
    expect(isCompactWindowOf(concat(c, new Uint8Array([0])), 9n)).toBe(false);
    expect(isCompactWindowOf(new Uint8Array(0), 9n)).toBe(false);
    expect(isCompactWindowOf(compactWindow(encodeWindow(7n, eventsOf(7n))), 7n)).toBe(true);
  });
});

describe('D74: a mixed volume (padded windows from before, compact ones after)', () => {
  it('on the worker FileStore: a restart counts both, is ready during the replay, builds only the new epoch, and leaves every window compact', async () => {
    const { fs, dir } = fileStore();
    for (let e = 0n; e < 150n; e++) await fs.put(PADDED_WINDOW_KEY(e), encodeWindow(e, []));
    for (let e = 150n; e < 300n; e++) await fs.put(COMPACT_WINDOW_KEY(e), compactWindow(encodeWindow(e, [])));
    const held = await heldWindows(fs);
    expect(held.length).toBe(300);
    expect([...held].sort((a, b) => (a < b ? -1 : 1))).toEqual(Array.from({ length: 300 }, (_x, i) => BigInt(i)));
    const n = { last: 300n };
    const s = source(n);
    const lines: string[] = [];
    let cu!: CatchUp;
    const rep = watched([0n, 149n, 150n, 299n], () => cu);
    cu = createCatchUp(rep, createMirror(s.src, fs), { log: (l) => lines.push(l), held: () => heldWindows(fs) });
    await cu.pass();
    expect(rep.seen).toEqual([[0n, true], [149n, true], [150n, true], [299n, true]]);
    expect(lines).toEqual([]);
    expect(s.built).toEqual([300n]);
    expect(cu.state()).toEqual({ next: 301n, last: 300n, ready: true });
    // every window is now compact, the padded copies are gone, and the folder is a few kB instead of 75 MB
    const names = readdirSync(dir).map(dec);
    expect(names.filter((k) => k.startsWith('win:'))).toEqual([]);
    expect(names.filter((k) => k.startsWith('cwin:')).length).toBe(301);
    const total = readdirSync(dir).reduce((t, f) => t + statSync(join(dir, f)).size, 0);
    expect(total).toBeLessThan(301 * 32);
    // and the next restart on it reads every window from the disk again, quietly
    const s2 = source(n);
    const again = createCatchUp(new PoolReplica(h), createMirror(s2.src, fs), { log: (l) => lines.push(l), held: () => heldWindows(fs) });
    await again.pass();
    expect(s2.built).toEqual([]);
    expect(again.state()).toEqual({ next: 301n, last: 300n, ready: true });
    expect(lines).toEqual([]);
  });

  it('the replica built from a mixed volume equals the replica built from the source', async () => {
    const { fs } = fileStore();
    const n = { last: 40n };
    const fresh = new PoolReplica(h);
    await fresh.pull(createMirror(source(n).src));
    for (let e = 0n; e <= 40n; e++) {
      const w = encodeWindow(e, []);
      await fs.put(e % 2n ? PADDED_WINDOW_KEY(e) : COMPACT_WINDOW_KEY(e), e % 2n ? w : compactWindow(w));
    }
    const s = source(n);
    const replica = new PoolReplica(h);
    await replica.pull(createMirror(s.src, fs));
    expect(s.built).toEqual([]);
    expect(replica.nextEpoch).toBe(fresh.nextEpoch);
    expect(Buffer.from(replica.acc).equals(Buffer.from(fresh.acc))).toBe(true);
    expect(replica.events.length).toBe(fresh.events.length);
    expect(replica.windowSlots).toEqual(fresh.windowSlots);
  });

  it('a range from a mixed volume is the same bytes as a range built from the source', async () => {
    const vol = memory();
    const n = { last: 40n };
    for (let e = 0n; e < 16n; e++) {
      const w = encodeWindow(e, eventsOf(e));
      if (e % 3n === 0n) await vol.put(PADDED_WINDOW_KEY(e), w);
      else if (e % 3n === 1n) await vol.put(COMPACT_WINDOW_KEY(e), compactWindow(w));
    }
    const s = source(n, eventsOf);
    const r = await createMirror(s.src, vol).range!(0n, 16n);
    const want = await createMirror(source(n, eventsOf).src).range!(0n, 16n);
    expect(same(r, want)).toBe(true);
    expect(s.built.sort((a, b) => (a < b ? -1 : 1))).toEqual([2n, 5n, 8n, 11n, 14n]);
  });
});

describe('D74: a stored window is used only when whole and of its epoch', () => {
  it('a padded window truncated or of another epoch is built again, stored compact, and the padded copy removed', async () => {
    const { fs, dir } = fileStore();
    await fs.put(PADDED_WINDOW_KEY(5n), encodeWindow(5n, []).subarray(0, 1_000));
    await fs.put(PADDED_WINDOW_KEY(6n), encodeWindow(7n, []));
    await fs.put(PADDED_WINDOW_KEY(8n), encodeWindow(8n, []));
    const s = source({ last: 10n });
    const m = createMirror(s.src, fs);
    for (const e of [5n, 6n, 8n]) expect(same(await m.window(e), encodeWindow(e, []))).toBe(true);
    expect(s.built).toEqual([5n, 6n]);
    expect(readdirSync(dir).map(dec).sort()).toEqual(['cwin:5', 'cwin:6', 'cwin:8']);
  });

  it('a compact window truncated, of another epoch or unreadable is not counted and is built again; a whole padded copy beside a broken compact one is used', async () => {
    const vol = memory();
    const good = (e: bigint) => compactWindow(encodeWindow(e, []));
    await vol.put('cwin:3', good(3n).subarray(0, 5));
    await vol.put('cwin:4', good(9n));
    await vol.put('cwin:10', good(10n).subarray(0, 6));
    await vol.put('win:10', encodeWindow(10n, []));
    await vol.put('cwin:11', good(11n));
    await vol.put('win:11', encodeWindow(11n, []));
    await vol.put('cwin:12', good(12n));
    // a forged total of 4,096 pages (1 GiB padded): refused by its check, never expanded
    const forged = good(13n).slice();
    new DataView(forged.buffer).setUint32(0, WINDOW_BYTES * 4096, true);
    await vol.put('cwin:13', forged);
    expect(await heldWindows(vol)).toEqual([10n, 11n, 12n]);
    const s = source({ last: 20n });
    const broken = { ...vol, get: async (k: string) => { if (k === 'cwin:12') throw new Error('EIO'); return vol.get(k); } };
    // a compact window that cannot be read does not count at a restart, and the read error does not stop the count
    expect(await heldWindows(broken)).toEqual([10n, 11n]);
    const m = createMirror(s.src, broken);
    for (const e of [3n, 4n, 10n, 11n, 12n, 13n]) expect(same(await m.window(e), encodeWindow(e, []))).toBe(true);
    expect(s.built).toEqual([3n, 4n, 12n, 13n]);
    for (const e of [3n, 4n, 10n, 12n, 13n]) expect(same(vol.m.get(`cwin:${e}`)!, good(e))).toBe(true);
    expect(vol.m.has('win:10')).toBe(false);
    // the compact copy was whole, so the padded one beside it was never read nor touched
    expect(vol.m.has('win:11')).toBe(true);
  });

  it('heldWindows on the worker FileStore: a compact window is read and checked, an epoch held both ways counts once', async () => {
    const { fs, dir } = fileStore();
    await fs.put('win:0', new Uint8Array(WINDOW_BYTES));
    await fs.put('cwin:0', compactWindow(encodeWindow(0n, [])));
    await fs.put('cwin:20', compactWindow(encodeWindow(20n, eventsOf(20n))));
    await fs.put('cwin:21', compactWindow(encodeWindow(22n, [])));
    await fs.put('cwin:23', new Uint8Array(0));
    await fs.put('cwin:', compactWindow(encodeWindow(0n, [])));
    await fs.put('cwinx:24', compactWindow(encodeWindow(24n, [])));
    await fs.put('xcwin:26', compactWindow(encodeWindow(26n, [])));
    await fs.put('owin:27', new Uint8Array(WINDOW_BYTES));
    // a compact key whose bytes are padded-sized but not a compact window: the size rule of a padded one must not count it
    await fs.put('cwin:28', new Uint8Array(WINDOW_BYTES));
    writeFileSync(join(dir, Buffer.from('cwin:25').toString('hex')), compactWindow(encodeWindow(25n, [])).subarray(0, 7));
    expect((await heldWindows(fs)).sort((a, b) => (a < b ? -1 : 1))).toEqual([0n, 20n]);
  });
});

describe('D74: a store that cannot move a padded window keeps it', () => {
  it('without delete: the padded window is served and left as it is, nothing is added', async () => {
    const m = new Map<string, Uint8Array>([['win:2', encodeWindow(2n, [])]]);
    const store: WindowStore = { get: async (k) => m.get(k), put: async (k, v) => { m.set(k, v); } };
    const s = source({ last: 5n });
    expect(same(await createMirror(s.src, store).window(2n), encodeWindow(2n, []))).toBe(true);
    expect(s.built).toEqual([]);
    expect([...m.keys()]).toEqual(['win:2']);
  });

  it('a compact write that fails (a full disk) keeps the padded copy; a window built then is served and nothing removed', async () => {
    const vol = memory();
    await vol.put('win:2', encodeWindow(2n, []));
    await vol.put('win:3', encodeWindow(3n, []).subarray(0, 100));
    const full = { ...vol, put: async (k: string, v: Uint8Array) => { if (k.startsWith('cwin:')) throw new Error('ENOSPC'); return vol.put(k, v); } };
    const s = source({ last: 5n });
    const m = createMirror(s.src, full);
    expect(same(await m.window(2n), encodeWindow(2n, []))).toBe(true);
    expect(same(await m.window(3n), encodeWindow(3n, []))).toBe(true);
    expect(s.built).toEqual([3n]);
    expect([...vol.m.keys()].sort()).toEqual(['win:2', 'win:3']);
  });
});
