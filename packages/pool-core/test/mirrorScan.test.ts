/**
 * WP10c (live finding 2026-10-06): a fresh worker's mirror served old windows slowly (6 to 26 s each on devnet),
 * because every epoch re-paged getSignaturesForAddress from the newest signature down to its own start. The scan is
 * now shared: one backward pass serves every older epoch, and a newer epoch reads only the signatures since.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { encodeWindow } from '../src/mirror/index.js';
import { memoryRecordStore, rpcEpochSource, type MirrorRpc } from '../src/mirror/rpcSource.js';

describe('the mirror signature scan', () => {
  it('bounds reads across concurrent windows and emits the exact serial bytes despite out-of-order replies', async () => {
    const rows = Array.from({ length: 24 }, (_, slot) => ({ slot, signature: String(slot), err: null })).reverse();
    async function run(readConcurrency: number) {
      let current = 0, peak = 0;
      const calls: string[] = [], finished: number[] = [];
      async function timed<T>(call: string, ms: number, value: T) {
        current++;
        peak = Math.max(peak, current);
        calls.push(call);
        try {
          await new Promise<void>(resolve => setTimeout(resolve, ms));
          return value;
        } finally { current--; }
      }
      const rpc: MirrorRpc = {
        finalizedSlot: () => timed('slot', 1, 30),
        signatures: (_program, opts) => timed('page', 1, opts.before ? [] : rows),
        transaction: async sig => {
          const slot = Number(sig);
          const signer = new PublicKey(new Uint8Array(32).fill(slot + 1)).toBase58();
          const f = Buffer.concat([Buffer.from('P1V2DEP'), Buffer.from([slot])]).toString('base64');
          const tx = await timed('tx:' + sig, slot % 4 === 0 ? 8 : 1, { slot, err: null, blockTime: 100 + slot,
            logMessages: ['Program data: ' + f], accountKeys: [signer], preBalances: [0], postBalances: [0],
            deposit: { pool: signer, signer, field: f } });
          finished.push(slot);
          return slot === 10 ? null : tx;
        },
        firstFunder: (signer, slot) => timed('funder:' + slot, 2, signer),
      };
      const src = rpcEpochSource(rpc, { firstSlot: 0, epochSlots: 8, records: memoryRecordStore(), readConcurrency });
      const epochs = [0n, 1n, 2n];
      const windows = await Promise.all(epochs.map(async e => encodeWindow(e, await src.events(e))));
      return { windows, peak, calls: calls.sort(), finished };
    }
    const serial = await run(1);
    const parallel = await run(4);
    expect(parallel.peak).toBe(4);
    expect(serial.peak).toBe(1);
    expect(parallel.calls).toEqual(serial.calls);
    expect(parallel.finished.indexOf(1)).toBeLessThan(parallel.finished.indexOf(0));
    expect(parallel.windows.every((w, i) => Buffer.from(w).equals(serial.windows[i]))).toBe(true);
  });

  it('rejects the complete window on a transaction read error and can rebuild after the error', async () => {
    let fail = true;
    const rpc: MirrorRpc = {
      finalizedSlot: async () => 8,
      signatures: async (_program, opts) => opts.before ? [] : [3, 2, 1].map(slot => ({ slot, signature: String(slot), err: null })),
      transaction: async sig => { if (sig === '2' && fail) throw new Error('RPC unavailable'); return null; },
    };
    const src = rpcEpochSource(rpc, { firstSlot: 0, epochSlots: 4, records: memoryRecordStore() });
    await expect(src.events(0n)).rejects.toThrow('RPC unavailable');
    fail = false;
    await expect(src.events(0n)).resolves.toEqual([]);
  });
  it('serves epochs in order with about one pass over the history, and still sees a later signature', async () => {
    // 60 epochs of 750 slots, 40 signatures per epoch, pages of 10
    const sigs: { signature: string; slot: number; err: unknown }[] = [];
    for (let e = 0; e < 60; e++) for (let k = 0; k < 40; k++) sigs.push({ signature: `e${e}k${k}`, slot: 1_000 + e * 750 + k * 10, err: null });
    let fin = 1_000 + 60 * 750 + 5;
    let pages = 0;
    const rpc: MirrorRpc = {
      finalizedSlot: async () => fin,
      signatures: async (_p, o) => {
        pages++;
        const all = sigs.filter((s) => s.slot <= fin).sort((a, b) => b.slot - a.slot);
        const start = o.before ? all.findIndex((s) => s.signature === o.before) + 1 : 0;
        return all.slice(start, start + o.limit > 10 ? start + 10 : start + o.limit);
      },
      transaction: async () => null,
    };
    const seen: string[][] = [];
    const src = rpcEpochSource({ ...rpc, transaction: async (s) => { seen.at(-1)!.push(s); return null; } }, { epochSlots: 750, firstSlot: 1_000, records: memoryRecordStore() });
    for (let e = 0n; e < 59n; e++) { seen.push([]); await src.events(e); }
    // each epoch asked for exactly its own 40 transactions, in landing order
    expect(seen.every((s, e) => s.length === 40 && s[0] === `e${e}k0` && s[39] === `e${e}k39`)).toBe(true);
    // about one pass: 2,400 signatures in pages of 10 = 240 pages, plus one short top read per epoch
    expect(pages).toBeLessThan(240 + 2 * 59 + 10);
    // a signature landing later in a newer epoch is still found
    sigs.push({ signature: 'late', slot: 1_000 + 60 * 750 + 100, err: null });
    fin = 1_000 + 61 * 750 + 5;
    seen.push([]); await src.events(60n);
    expect(seen.at(-1)).toEqual(['late']);
  });

  it('fifty wallets asking the same old windows at once: each epoch still lists each transaction once (live W9 overflow)', async () => {
    const sigs: { signature: string; slot: number; err: unknown }[] = [];
    for (let e = 0; e < 5; e++) for (let k = 0; k < 30; k++) sigs.push({ signature: `e${e}k${k}`, slot: 1_000 + e * 750 + k * 10, err: null });
    const rpc: MirrorRpc = {
      finalizedSlot: async () => 1_000 + 5 * 750 + 5,
      signatures: async (_p, o) => {
        await new Promise((r) => setTimeout(r, 5));
        const all = [...sigs].sort((a, b) => b.slot - a.slot);
        const start = o.before ? all.findIndex((s) => s.signature === o.before) + 1 : 0;
        return all.slice(start, start + 7);
      },
      transaction: async () => null,
    };
    const dep = Buffer.from(new Uint8Array([...new TextEncoder().encode('P1V2DEP'), 1])).toString('base64');
    const payer = '11111111111111111111111111111112';
    const src = rpcEpochSource({ ...rpc, transaction: async (s) => ({ slot: 1, blockTime: 0, err: null, logMessages: [`Program data: ${dep}`], accountKeys: [payer], preBalances: [0], postBalances: [0] }) }, { epochSlots: 750, firstSlot: 1_000, records: memoryRecordStore() });
    const res = await Promise.all(Array.from({ length: 50 }, (_, i) => src.events(BigInt(i % 3))));
    // each epoch holds 30 transactions: a meta and one pool event each, never a duplicate
    for (const r of res) expect(r.length).toBe(60);
    // a window is built once per epoch however many ask at once
    const { createMirror } = await import('../src/mirror/index.js');
    let built = 0;
    const m = createMirror({ lastCompletedEpoch: async () => 4n, events: async () => { built++; await new Promise((r) => setTimeout(r, 20)); return []; } });
    await Promise.all(Array.from({ length: 50 }, () => m.window(1n)));
    expect(built).toBe(1);
  });
});

