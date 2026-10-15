/**
 * crank-2026-10-15 (lever 10 of the speed study): the worker's crank (createCrank) aims its rows at the mirror grid, on
 * the real program. The test ticks it every 17 slots (4 s at devnet's 238 ms) and its in-tick wait moves the clock one slot
 * per poll. A row the rule before wrote early in a window (at last + E) pushed the next one into the next window; aimed,
 * one row holds every deposit of its window, the program accepts every row (never before last + E), a row that landed
 * late is followed by aimed rows again, and a restarted crank reads everything it needs from the chain.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { createCrank, type CrankGrid } from '../../src/server/crank.js';
import { treesOf, vpCheckpoint } from '../../src/chain/admin.js';
import { pdas } from '../../src/chain/ix.js';
import { readU64le } from '../../src/felt.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { E, ERA, SLOT0, startWorld, type World } from './world.js';
import { fund } from './wallets.js';

let W: World;
beforeAll(async () => { W = await startWorld(); }, 300_000);
afterAll(async () => { await W?.close(); });

const grid: CrankGrid = { firstSlot: BigInt(SLOT0), slots: BigInt(E), aimSlots: 60n, lateSlots: 20n, snapSlots: 375n };
const phase = (slot: number) => (slot - SLOT0) % E;
const windowOf = (slot: number) => Math.floor((slot - SLOT0) / E);

async function rows(): Promise<{ number: number; count: number; slot: number }[]> {
  const cfg = (await W.bridge.get(pdas.config(ERA)))!.data;
  const k = (await W.bridge.get(new PublicKey(cfg.slice(792, 824))))!.data;
  const n = Number(readU64le(cfg, 688)); const cap = Number(readU64le(k, 16));
  const out = [];
  for (let i = Math.max(1, n - cap + 1); i <= n; i++) {
    const o = 32 + 64 * ((i - 1) % cap);
    out.push({ number: Number(readU64le(k, o + 24)), count: new DataView(k.buffer, k.byteOffset).getUint32(o + 4, true), slot: Number(readU64le(k, o + 8)) });
  }
  return out;
}
const leaves = async () => {
  const cfg = (await W.bridge.get(pdas.config(ERA)))!.data;
  return Number(readU64le((await W.bridge.get(pdas.tree(ERA, treesOf(cfg).current)))!.data, 64));
};
const deposit = async () => W.depositAs(await fund(W, 1_000_000_000), 500_000_000n, randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b)));

describe('the grid-aligned crank on the real program (litesvm)', () => {
  it('one row holds every deposit of its window at the aim slot, the program accepts every row, a late row is followed by aimed rows, a restart changes nothing', async () => {
    const log: string[] = [];
    const key = Keypair.generate();
    await W.bridge.call('airdrop', { to: key.publicKey.toBase58(), lamports: 10_000_000_000 });
    const atSlot = new Map<number, () => Promise<unknown>>();
    const make = () => createCrank({
      conn: W.conn, crank: key, era: ERA, send: (ixs, signers) => W.sendWire(ixs, signers), keepAliveSlots: 1_050n, grid, pollMs: 0,
      sleep: async () => { await W.warp(1); await atSlot.get(W.slot)?.(); }, log: (l) => log.push(l),
    });
    let crank = make();
    const runUntil = async (slot: number) => {
      while (W.slot < slot) {
        await crank.tick();
        const next = W.slot + 17;
        while (W.slot < next) { await W.warp(1); await atSlot.get(W.slot)?.(); }
      }
    };
    // the world wrote its first row at slot 10,750 (phase 0 of window 1); idle, the keep-alive comes at last + 1,200
    expect((await rows()).at(-1)!.slot).toBe(SLOT0 + E);
    await runUntil(12_700);
    const ka = (await rows()).at(-1)!;
    expect(ka.slot).toBeGreaterThanOrEqual(11_950);
    expect(ka.slot).toBeLessThan(11_950 + 17);

    // two deposits in window 3 ([12,250, 13,000)), one before the next row is allowed, one after, and a third that
    // lands during the crank's wait for the aim (12,940): the rule before wrote at once and put the second deposit in
    // window 4; aimed, one row of window 3 holds all three
    const base = await leaves();
    atSlot.set(12_750, deposit);
    atSlot.set(12_800, deposit);
    atSlot.set(12_935, deposit);
    await runUntil(13_100);
    const w3 = (await rows()).filter((r) => windowOf(r.slot) === 3);
    console.log(`[grid crank] rows ${JSON.stringify((await rows()).slice(-4))}; leaves ${base} -> ${await leaves()}`);
    expect(w3.length).toBe(1);
    expect(w3[0].count).toBe(base + 3);
    expect(phase(w3[0].slot)).toBeGreaterThanOrEqual(690);
    expect(phase(w3[0].slot)).toBeLessThanOrEqual(730);

    // a row someone else wrote late (phase 740 of window 4): the program takes it; the crank, restarted, is never
    // refused and is back on an aim slot within two rows
    await runUntil(13_723);
    await W.warp(13_740 - W.slot);
    const cfg = (await W.bridge.get(pdas.config(ERA)))!.data;
    await W.must(vpCheckpoint(W.operator.publicKey, ERA, new PublicKey(cfg.slice(792, 824)), treesOf(cfg).current, new PublicKey(cfg.slice(760, 792))), 'late vp_checkpoint');
    expect(phase((await rows()).at(-1)!.slot)).toBe(740);
    crank = make();
    atSlot.set(13_800, deposit);
    await runUntil(16_600);
    const after = (await rows()).filter((r) => r.slot > 13_740);
    console.log(`[grid crank] after the late row: ${JSON.stringify(after.map((r) => ({ slot: r.slot, window: windowOf(r.slot), phase: phase(r.slot) })))}`);
    expect(after.length).toBeGreaterThanOrEqual(2);
    expect(after.slice(1, 3).some((r) => phase(r.slot) >= 690 && phase(r.slot) <= 730)).toBe(true);
    const all = await rows();
    for (let i = 1; i < all.length; i++) expect(all[i].slot - all[i - 1].slot).toBeGreaterThanOrEqual(E);
    expect(log.filter((l) => l.includes('refused'))).toEqual([]);
  }, 900_000);
});
