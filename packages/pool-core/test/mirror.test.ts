/** Mirror: epoch windows from pool transactions (fixed size, same for every wallet), the record store, the HTTP surface, the relayer's chain view parsers. */
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { createMirror, decodeWindow, WINDOW_BYTES } from '../src/mirror/index.js';
import { memoryRecordStore, rpcEpochSource, type MirrorRpc, type RawTx } from '../src/mirror/rpcSource.js';
import { handleMirror } from '../src/server/handlers.js';
import { decodeTxMeta, encodeTxMeta, PoolReplica } from '../src/sync.js';
import { encodeWindow } from '../src/mirror/index.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concat, u32le } from '../src/felt.js';
import { parseConfig, queueFree, treeRoom, TREE_CAPACITY } from '../src/relayer/chainView.js';
import { u64le } from '../src/felt.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { CHUNKS, LAST_CHUNK_BYTES, RECORD_BYTES } from '../src/constants.js';
import { h, w } from './fixture.js';
import { SimPool } from './simpool.js';

const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

describe('mirror from RPC', () => {
  it('builds each completed epoch window in landing order; a wallet replays it and matches the accumulator', async () => {
    const sim = new SimPool(w, h);
    const recipient = Keypair.generate().publicKey;
    // three deposits in epoch 0, then a checkpoint
    for (let i = 0; i < 3; i++) sim.deposit(randomBytes(platformCsprng, 32), 500_000_000n, new Uint8Array(32).fill(i + 1));
    sim.endEpoch();
    const txs: { sig: string; slot: number; tx: RawTx }[] = [];
    const evs = sim.epochs.get(0n)!;
    let k = 0;
    for (let i = 0; i < evs.length; i++) {
      const isMeta = evs[i].length > 7 && ['P1V2TXM', 'P1V2TXS'].includes(String.fromCharCode(...evs[i].subarray(0, 7)));
      const meta = isMeta ? decodeTxMeta(evs[i])! : null;
      const pool = isMeta ? evs[i + 1] : evs[i];
      if (isMeta) i++;
      const payer = meta ? Keypair.generate().publicKey.toBase58() : Keypair.generate().publicKey.toBase58();
      txs.push({ sig: `s${k}`, slot: 10_000 + k, tx: { slot: 10_000 + k, blockTime: 1_800_000_000 + k, err: null, logMessages: ['Program log: x', `Program data: ${b64(pool)}`], accountKeys: [payer, recipient.toBase58()], preBalances: [0, 0], postBalances: [0, 0] } });
      k++;
    }
    // a failed tx and a tx of the next epoch are left out
    txs.push({ sig: 'bad', slot: 10_001, tx: { ...txs[0].tx, err: { x: 1 } } });
    txs.push({ sig: 'late', slot: 10_800, tx: { ...txs[0].tx, slot: 10_800 } });
    const rpc: MirrorRpc = {
      finalizedSlot: async () => 10_000 + 750 + 10,
      signatures: async (_p, o) => {
        const all = [...txs].sort((a, b) => b.slot - a.slot).map((t) => ({ signature: t.sig, slot: t.slot, err: t.sig === 'bad' ? { x: 1 } : null }));
        const start = o.before ? all.findIndex((s) => s.signature === o.before) + 1 : 0;
        return all.slice(start, start + 2);
      },
      transaction: async (s) => txs.find((t) => t.sig === s)?.tx ?? null,
    };
    const src = rpcEpochSource(rpc, { epochSlots: 750, firstSlot: 10_000, records: memoryRecordStore() });
    expect(await src.lastCompletedEpoch()).toBe(0n);
    const mirror = createMirror(src);
    const win = await mirror.window(0n);
    expect(win.length).toBe(WINDOW_BYTES);
    await expect(mirror.window(1n)).rejects.toThrow(/not completed/);
    const rep = new PoolReplica(h);
    const out = rep.apply(win);
    expect(out.filter((e) => e.kind === 'deposit').length).toBe(3);
    expect(out.filter((e) => e.kind === 'checkpoint').length).toBe(1);
    expect(rep.tree(0).root()).toEqual(sim.tree.root());
    expect(decodeWindow(win).epoch).toBe(0n);
    // a mirror that drops or alters an event cannot pass the accumulator check
    expect(() => rep.verify({ acc: sim.acc, index: sim.accIndex })).not.toThrow();
    expect(() => rep.verify({ acc: new Uint8Array(32).fill(1), index: sim.accIndex })).toThrow(/accumulator/);
    expect(() => rep.verify({ acc: sim.acc, index: sim.accIndex + 1n })).toThrow(/accumulator/);
    expect(rep.depositCount).toBe(3);
    rep.reset();
    expect(rep.depositCount).toBe(0);
    rep.apply(win);
    expect(rep.depositCount).toBe(3);
  });

  it('the record store returns records by their hash only', () => {
    const s = memoryRecordStore();
    const r: [Uint8Array, Uint8Array] = [randomBytes(platformCsprng, RECORD_BYTES), randomBytes(platformCsprng, RECORD_BYTES)];
    s.put(r);
    const hh = require('node:crypto').createHash('sha256').update(r[0]).update(r[1]).digest('hex');
    expect(s.get(hh)).toBe(r);
    expect(s.get('00'.repeat(32))).toBeUndefined();
  });

  it('HTTP: only last=1 and epoch=<n> are answered; anything else is refused', async () => {
    const m = createMirror({ lastCompletedEpoch: async () => 2n, events: async () => [] });
    expect((await handleMirror(m, new URLSearchParams('last=1'))).status).toBe(200);
    expect((await handleMirror(m, new URLSearchParams('epoch=1'))).status).toBe(200);
    for (const q of ['address=7gWp', 'nf=00', 'epoch=1x', 'epoch=-1', '']) expect((await handleMirror(m, new URLSearchParams(q))).status).toBe(400);
    expect((await handleMirror(m, new URLSearchParams('epoch=9'))).status).toBe(404);
  });
});

describe('relayer chain view parsers (wp8-interface v2 offsets)', () => {
  it('config, queue and tree state', () => {
    const cfg = new Uint8Array(888);
    cfg.set(new TextEncoder().encode('P1V2CFG\0'));
    cfg.set(u64le(0n), 8);
    cfg.set(u64le(750n), 48 + 8 * 11); cfg.set(u64le(100_000_000_000n), 48 + 8 * 13); cfg.set(u64le(13_000_000_000n), 48 + 8 * 14);
    cfg.set(u64le(7n), 640); cfg.set(u64le(5n), 648); cfg.set(u64le(6n), 656); cfg.set(u64le(2n), 664);
    const c = parseConfig(cfg);
    expect([c.epochSlots, c.L_out, c.L_fee, c.limEpoch, c.limPayouts, c.limFees, c.currentTree]).toEqual([750n, 100_000_000_000n, 13_000_000_000n, 7n, 5n, 6n, 2]);
    const q = new Uint8Array(41_024); q.set(u64le(10n), 16); q.set(u64le(30n), 24); q.set(u64le(1_024n), 48);
    expect(queueFree(q)).toBe(1_004);
    const t = new Uint8Array(1_168); t.set(u64le(100n), 56);
    expect(treeRoom(t)).toBe(TREE_CAPACITY - 100);
    expect(() => parseConfig(new Uint8Array(888))).toThrow();
  });
});

describe('wallet replica against a tampered or reordered mirror (X30, X31)', () => {
  const rb = (n: number) => randomBytes(platformCsprng, n);
  const ascii = (t: string) => new TextEncoder().encode(t);
  function vjsWindow(epoch: bigint, records: [Uint8Array, Uint8Array], landedHashOf: [Uint8Array, Uint8Array]) {
    const meta = encodeTxMeta({ slot: 10_000n, unixTs: 1_800_000_000, feePayer: rb(32), recipient: new Uint8Array(32), vOut: 0n, records });
    const log = concat(ascii('P1V2VJS'), u32le(0), rb(32), rb(32), rb(32), rb(32), u32le(0), u32le(0), u32le(1), u64le(0n), u64le(1n), sha256(concat(landedHashOf[0], landedHashOf[1])), u64le(0n));
    return encodeWindow(epoch, [meta, log]);
  }
  it('records that do not match the landed hash are refused', () => {
    const r: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
    expect(() => new PoolReplica(h).apply(vjsWindow(0n, r, r))).not.toThrow();
    const swapped: [Uint8Array, Uint8Array] = [r[1], r[0]];
    expect(() => new PoolReplica(h).apply(vjsWindow(0n, swapped, r))).toThrow(/records do not match/);
  });
  it('windows apply in epoch order only: a skipped or repeated window is refused', () => {
    const rep = new PoolReplica(h);
    expect(() => rep.apply(encodeWindow(1n, []))).toThrow(/out of order/);
    rep.apply(encodeWindow(0n, []));
    expect(() => rep.apply(encodeWindow(0n, []))).toThrow(/out of order/);
    rep.apply(encodeWindow(1n, []));
    expect(rep.nextEpoch).toBe(2n);
  });
});

describe('mirror: records of a VJS landed by another submitter (chunk reader)', () => {
  const rb = (n: number) => randomBytes(platformCsprng, n);
  const ascii = (t: string) => new TextEncoder().encode(t);
  it('a VJS whose records are not in our store gets them from the last write_chunk on its buffer, checked against the landed hash', async () => {
    const recs: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
    const log = concat(ascii('P1V2VJS'), u32le(0), rb(32), rb(32), rb(32), rb(32), u32le(0), u32le(0), u32le(1), u64le(0n), u64le(1n), sha256(concat(recs[0], recs[1])), u64le(0n));
    const keys = Array.from({ length: 20 }, () => Keypair.generate().publicKey.toBase58());
    const buffer = keys[15];
    // the records close the payload; at V61 the last chunk (2,432 bytes) is shorter than them (2,688), so they start in
    // the chunk before it
    const both = concat(recs[0], recs[1]);
    const inPrev = Math.max(0, both.length - LAST_CHUNK_BYTES);
    expect(inPrev).toBe(256);
    const last = concat(rb(LAST_CHUNK_BYTES - (both.length - inPrev)), both.subarray(inPrev));
    const prev = concat(rb(3_840 - inPrev), both.subarray(0, inPrev));
    const wc = (c: number, data: Uint8Array) => concat(Uint8Array.of(c), u32le(data.length), data);
    // a last chunk whose records do not hash to the landed value is skipped, and so is a chunk before it that does not
    // carry their start
    const onBuffer = [wc(CHUNKS - 2, rb(3_840)), wc(CHUNKS - 2, prev), wc(CHUNKS - 1, rb(LAST_CHUNK_BYTES)), wc(CHUNKS - 1, last)];
    const asked: string[] = [];
    const tx: RawTx = { slot: 10_005, blockTime: 1_800_000_005, err: null, logMessages: [`Program data: ${b64(log)}`], accountKeys: keys, vjsAccounts: keys.map((_, i) => i), preBalances: keys.map(() => 0), postBalances: keys.map(() => 0) };
    const rpc: MirrorRpc = {
      finalizedSlot: async () => 10_000 + 750 + 10,
      signatures: async (_p, o) => (o.before ? [] : [{ signature: 'pool', slot: 10_005, err: null }]),
      transaction: async (s) => (s === 'pool' ? tx : null),
      chunkData: async (b, before) => { asked.push(`${b}<${before}`); return b === buffer && before === 'pool' ? onBuffer : []; },
    };
    const store = memoryRecordStore();
    const out = await rpcEpochSource(rpc, { epochSlots: 750, firstSlot: 10_000, records: store }).events(0n);
    const meta = decodeTxMeta(out[0])!;
    expect(asked).toEqual([`${buffer}<pool`]);
    expect(meta.records[0]).toEqual(recs[0]);
    expect(meta.records[1]).toEqual(recs[1]);
    // the replica accepts the window (records match the landed hash)
    expect(() => new PoolReplica(h).apply(encodeWindow(0n, out))).not.toThrow();
  });
});

describe('replica pull (WP10 devnet finding, run-live-3c)', () => {
  it('a pull that takes long keeps going until it reaches the epoch completed when it ends, not when it started', async () => {
    let last = 3n;
    const client = {
      lastCompletedEpoch: async () => last,
      // each window takes "a while": the chain completes one more epoch per fetched window until epoch 9
      window: async (e: bigint) => { if (last < 9n) last += 1n; return encodeWindow(e, []); },
    };
    const rep = new PoolReplica(h);
    await rep.pull(client);
    expect(rep.nextEpoch).toBe(10n);
  });
});

describe('replica pull, concurrent (WP10 devnet finding, run-live-4m: "window 323 out of order")', () => {
  it('two pulls at once on one replica (the relayer view and its nullifier model) both succeed, each window applied once', async () => {
    const client = {
      lastCompletedEpoch: async () => 5n,
      window: async (e: bigint) => { await new Promise((r) => setTimeout(r, 5)); return encodeWindow(e, []); },
    };
    const rep = new PoolReplica(h);
    await Promise.all([rep.pull(client), rep.pull(client), rep.pull(client)]);
    expect(rep.nextEpoch).toBe(6n);
  });
});
