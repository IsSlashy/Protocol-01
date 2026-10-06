/**
 * WP10c live finding (2026-10-06, epoch 617 on devnet): a busy epoch (77 deposits with their metas) did not fit the
 * one fixed 262,144-byte window; the mirror refused it and every wallet's sync stopped. A deposit burst of a few
 * cents of fees could have stopped every payment. A window is now as many fixed-size pages as its epoch needs, the
 * same for every wallet; one page stays exactly the old window.
 */
import { describe, expect, it } from 'vitest';
import { decodeWindow, encodeWindow, WINDOW_BYTES } from '../src/mirror/index.js';

describe('mirror windows of several pages', () => {
  it('300 events of 2,700 bytes: several fixed-size pages, decoded back in order; a small epoch is one page as before', () => {
    const evs = Array.from({ length: 300 }, (_, i) => new Uint8Array(2_700).fill(i & 255));
    const w = encodeWindow(7n, evs);
    expect(w.length % WINDOW_BYTES).toBe(0);
    expect(w.length / WINDOW_BYTES).toBeGreaterThan(1);
    const d = decodeWindow(w);
    expect(d.epoch).toBe(7n);
    expect(d.events.length).toBe(300);
    for (let i = 0; i < 300; i++) expect(d.events[i][0]).toBe(i & 255);
    const one = encodeWindow(8n, evs.slice(0, 3));
    expect(one.length).toBe(WINDOW_BYTES);
    expect(decodeWindow(one).events.length).toBe(3);
  });
  it('pages of two epochs, or a truncated page, are refused', () => {
    const a = encodeWindow(1n, Array.from({ length: 200 }, () => new Uint8Array(2_700)));
    const b = encodeWindow(2n, [new Uint8Array(10)]);
    const mixed = new Uint8Array(WINDOW_BYTES * 2);
    mixed.set(a.subarray(0, WINDOW_BYTES), 0); mixed.set(b, WINDOW_BYTES);
    expect(() => decodeWindow(mixed)).toThrow();
    expect(() => decodeWindow(a.subarray(0, WINDOW_BYTES + 5))).toThrow(/window size/);
  });
});

describe('the short meta of a transaction without records', () => {
  it('a deposit meta is 95 bytes and decodes with zero records; a VJS meta keeps its records', async () => {
    const { decodeTxMeta, encodeTxMeta, TXS_BYTES, TXM_BYTES } = await import('../src/sync.js');
    const { RECORD_BYTES } = await import('../src/constants.js');
    const base = { slot: 5n, unixTs: 9, feePayer: new Uint8Array(32).fill(1), recipient: new Uint8Array(32), vOut: 0n };
    const dep = encodeTxMeta({ ...base, records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)] });
    expect(dep.length).toBe(TXS_BYTES);
    const d = decodeTxMeta(dep)!;
    expect(d.slot).toBe(5n); expect(d.feePayer[0]).toBe(1); expect(d.records[0].length).toBe(RECORD_BYTES); expect(d.records[1].every((x) => x === 0)).toBe(true);
    const rec = new Uint8Array(RECORD_BYTES).fill(7);
    const vjs = encodeTxMeta({ ...base, records: [rec, new Uint8Array(RECORD_BYTES)] });
    expect(vjs.length).toBe(TXM_BYTES);
    expect(decodeTxMeta(vjs)!.records[0][0]).toBe(7);
  });
});

describe('the worker keeps the windows it built (a restart does not rebuild them from the chain)', () => {
  it('a second mirror on the same store serves a completed window without asking the chain again', async () => {
    const { createMirror } = await import('../src/mirror/index.js');
    const { MemoryStore } = await import('../src/vault.js');
    const store = new MemoryStore();
    let built = 0;
    const src = { lastCompletedEpoch: async () => 9n, events: async () => { built++; return [new Uint8Array([1, 2, 3])]; } };
    const a = createMirror(src, store);
    const w1 = await a.window(4n);
    const b = createMirror(src, store);
    const w2 = await b.window(4n);
    expect(built).toBe(1);
    expect(Buffer.from(w2).equals(Buffer.from(w1))).toBe(true);
  });
});
