/** Mirror: epoch windows from pool transactions (fixed size, same for every wallet), the record store, the HTTP surface, the relayer's chain view parsers. */
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { createMirror, decodeWindow, WINDOW_BYTES } from '../src/mirror/index.js';
import { memoryRecordStore, rpcEpochSource, type MirrorRpc, type RawTx } from '../src/mirror/rpcSource.js';
import { handleMirror } from '../src/server/handlers.js';
import { decodeTxMeta, PoolReplica } from '../src/sync.js';
import { parseConfig, queueFree, treeRoom, TREE_CAPACITY } from '../src/relayer/chainView.js';
import { u64le } from '../src/felt.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { RECORD_BYTES } from '../src/constants.js';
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
      const isMeta = evs[i].length > 7 && String.fromCharCode(...evs[i].subarray(0, 7)) === 'P1V2TXM';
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
