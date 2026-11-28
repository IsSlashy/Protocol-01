/**
 * D63 (founder 2026-11-28): the arrival estimate of a queued payment (hold.ts holdEstimate, wallet.holdEstimate).
 * What it may read: the constants, the amount and the fee, the synced pool's deposits below the newest row. What it
 * must not read: the user's deposits as the user's, their times, the count since them, what this balance sent before,
 * and the two secret draws. Pinned here: the rule on a synthetic pool (pure), the same figure for two users with other
 * keys, other draws and other deposit times on one pool (real wallets, real constants), and the separation from the
 * hold (no code of the hold reads the estimate's window). No assertion depends on a draw.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HOLD_COUNT_MAX, HOLD_ESTIMATE_MIN_ABLE, HOLD_ESTIMATE_WINDOW_SECONDS, HOLD_SPREAD_SECONDS, mintedValue } from '../src/constants.js';
import { holdDraw, holdEstimate } from '../src/hold.js';
import { holdKey, msFromWords } from '../src/keys.js';
import { fromHex } from '../src/felt.js';
import type { PoolDeposit } from '../src/guard.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
const DAY = 86_400;
const ROW_TS = 10_000_000;
const row = (count: number) => ({ tree: 0, count, unixTs: ROW_TS });

/** `n` wallets, one 1 SOL deposit each, at `time`, from leaf index `from` */
const wallets = (n: number, time: number, from = 0, door = SOL): PoolDeposit[] =>
  Array.from({ length: n }, (_, i) => ({ address: `w${from + i}`, door, time, g: 0, idx: from + i }));

describe('holdEstimate, the rule (pure)', () => {
  it('no row, or fewer able groups in the window than the minimum: no estimate; the able count is still said', () => {
    expect(holdEstimate(wallets(10, ROW_TS - DAY), undefined, SOL / 2n, 0n)).toEqual({ days: null, able: 0 });
    const few = wallets(HOLD_ESTIMATE_MIN_ABLE - 1, ROW_TS - DAY);
    expect(holdEstimate(few, row(few.length), SOL / 2n, 0n)).toEqual({ days: null, able: HOLD_ESTIMATE_MIN_ABLE - 1 });
  });

  it('days = the larger of the time cap and HOLD_COUNT_MAX x window / able, rounded up to whole days', () => {
    const cap = HOLD_SPREAD_SECONDS / DAY;
    const windowDays = HOLD_ESTIMATE_WINDOW_SECONDS / DAY;
    const ten = wallets(10, ROW_TS - DAY);
    expect(holdEstimate(ten, row(10), SOL / 2n, 0n)).toEqual({ days: Math.ceil((HOLD_COUNT_MAX * windowDays) / 10), able: 10 });
    expect(holdEstimate(ten, row(10), SOL / 2n, 0n).days).toBe(28);
    // 3 a day for a week (21): 40 x 7 / 21 = 13.3, up to 14
    const week = wallets(21, ROW_TS - DAY);
    expect(holdEstimate(week, row(21), SOL / 2n, 0n).days).toBe(14);
    // high traffic: the count part is quick, the time cap is what is left
    const many = wallets(400, ROW_TS - DAY);
    expect(holdEstimate(many, row(400), SOL / 2n, 0n)).toEqual({ days: cap, able: 400 });
  });

  it('counts only what a reader of the chain counts: deposits below the row, in the window, of wallets able to pay, one per public funder group', () => {
    const inWin = wallets(5, ROW_TS - DAY);
    // above the row's bound: not counted
    const above = wallets(3, ROW_TS - DAY, 100);
    // older than the window: not counted as traffic
    const old = wallets(4, ROW_TS - HOLD_ESTIMATE_WINDOW_SECONDS - 10, 5);
    // too small to pay 0.5 SOL: not counted
    const small = wallets(4, ROW_TS - DAY, 9, 100_000_000n);
    const all = [...inWin, ...above.map((d) => ({ ...d, idx: 200 + d.idx! })), ...old, ...small];
    expect(holdEstimate(all, row(50), SOL / 2n, 0n).able).toBe(5);
    // two of the five share a public first funder: one group
    const merged = all.map((d) => (d.address === 'w1' ? { ...d, funder: 'w0' } : d));
    expect(holdEstimate(merged, row(50), SOL / 2n, 0n)).toEqual({ days: null, able: 4 });
    // an old deposit adds to what a recent wallet can pay: a wallet with 0.1 SOL now and 1 SOL a month ago is able
    const topped = [...wallets(5, ROW_TS - DAY, 0, 100_000_000n), ...wallets(5, ROW_TS - 30 * DAY, 0).map((d, i) => ({ ...d, idx: 10 + i }))];
    expect(holdEstimate(topped, row(20), SOL / 2n, 0n).able).toBe(5);
  });

  it('a larger amount: fewer able wallets, a longer estimate, or none', () => {
    const pool = [...wallets(20, ROW_TS - DAY), ...wallets(6, ROW_TS - DAY, 20, 5n * SOL)];
    expect(holdEstimate(pool, row(26), SOL / 2n, 0n)).toEqual({ days: Math.ceil((HOLD_COUNT_MAX * 7) / 26), able: 26 });
    expect(holdEstimate(pool, row(26), 2n * SOL, 0n)).toEqual({ days: Math.ceil((HOLD_COUNT_MAX * 7) / 6), able: 6 });
    expect(holdEstimate(pool, row(26), 6n * SOL, 0n)).toEqual({ days: null, able: 0 });
  });
});

describe('holdEstimate in the wallet: the same for every user on one pool, whatever the keys, the draws and the deposit times', () => {
  it('two users with other words (so other draws), deposits days apart, one of them paid before: the same estimate for an amount; it moves only with public traffic', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    const wa = (await A.wal.create()).words;
    const wb = (await B.wal.create()).words;
    const dep = () => { const d = fresh(); return { address: d.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => W.sim.deposit(d.toBytes(), door, x) }; };
    await A.wal.deposit(SOL, dep());
    W.sim.endEpoch();
    crowd(W.sim, 12);
    W.sim.unixTs += 3 * DAY;
    await B.wal.deposit(SOL, dep());
    W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    await B.wal.sync();
    // other keys, other draws: the hold of each is its own
    const xa = fromHex(A.wal.vault().all().find((v) => v.type === 'deposit')!.data.x);
    const xb = fromHex(B.wal.vault().all().find((v) => v.type === 'deposit')!.data.x);
    expect(holdDraw(holdKey(msFromWords(wa)), xa)).not.toEqual(holdDraw(holdKey(msFromWords(wb)), xb));
    for (const amount of [100_000_000n, 300_000_000n, 800_000_000n]) {
      const ea = A.wal.holdEstimate({ amountLamports: amount });
      expect(ea).toEqual(B.wal.holdEstimate({ amountLamports: amount }));
    }
    // 12 others of 0.5 SOL and the two users of 1 SOL in the window, all able to pay 0.3 SOL
    expect(A.wal.holdEstimate({ amountLamports: 300_000_000n })).toEqual({ days: Math.ceil((HOLD_COUNT_MAX * 7) / 14), able: 14 });
    // only the two users could pay 0.8 SOL: no estimate
    expect(A.wal.holdEstimate({ amountLamports: 800_000_000n })).toEqual({ days: null, able: 2 });
    // to the lamport: a wallet is counted when it could pay the amount AND the fee (the 12 others hold 0.5 SOL less
    // the deposit fee each)
    const pp = A.wal.poolParams();
    const most = mintedValue(500_000_000n, pp.depositFeeBps) - pp.F;
    expect(A.wal.holdEstimate({ amountLamports: most })).toEqual({ days: Math.ceil((HOLD_COUNT_MAX * 7) / 14), able: 14 });
    expect(A.wal.holdEstimate({ amountLamports: most + 1n })).toEqual({ days: null, able: 2 });
    // public traffic moves it: 26 more others, and it shortens for both alike
    crowd(W.sim, 26);
    W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    await B.wal.sync();
    const after = A.wal.holdEstimate({ amountLamports: 300_000_000n });
    expect(after).toEqual({ days: HOLD_SPREAD_SECONDS / DAY, able: 40 });
    expect(B.wal.holdEstimate({ amountLamports: 300_000_000n })).toEqual(after);
  }, 600_000);
});

describe('the estimate is display only: the hold never reads it (D63: no code reads traffic to change the hold)', () => {
  it('the window and the minimum are used by holdEstimate alone, and holdEstimate is called by the wallet\'s holdEstimate alone', () => {
    const src = join(__dirname, '..', 'src');
    const files: string[] = [];
    const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p); } };
    walk(src);
    const uses = (re: RegExp) => files.filter((f) => re.test(readFileSync(f, 'utf8'))).map((f) => f.slice(src.length + 1).replaceAll('\\', '/')).sort();
    expect(uses(/HOLD_ESTIMATE_(WINDOW_SECONDS|MIN_ABLE)/)).toEqual(['constants.ts', 'hold.ts']);
    expect(uses(/holdEstimate\(/)).toEqual(['hold.ts', 'wallet/core.ts']);
    const hold = readFileSync(join(src, 'hold.ts'), 'utf8');
    const detail = hold.slice(hold.indexOf('export function holdDetail'), hold.indexOf('export function ownNotTiedTo'));
    expect(detail).not.toMatch(/Estimate|ESTIMATE/);
    const core = readFileSync(join(src, 'wallet', 'core.ts'), 'utf8');
    expect(core.match(/holdEstimate\(/g)).toHaveLength(2);
  });
});
