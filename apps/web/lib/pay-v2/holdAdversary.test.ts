/**
 * The adversarial check of the hold's screens (hold part 2): the principal rule of the project is that the receiver can
 * never link the sender, so the page must give the receiver nothing new. This runs the REAL hold of pool-core
 * (src/hold.ts: the secret draws, the count at the row) for 400 wallets with different secrets on ONE public pool,
 * and looks at what lib/pay-v2/hold.ts lets a screen show at every checkpoint row over a little more than eight days.
 *
 * What it shows:
 *  1. while held, every wallet's screen shows the same thing at the same row: the page is a function of public chain
 *     data, never of a draw;
 *  2. a wallet's whole transcript (what the page showed at every row) is fixed by ONE number, the row at which it
 *     stopped being held: wallets with different draws that end at the same row have the same transcript;
 *  3. what that one number tells whoever watched the screen: bounds on the two draws of a hold that is over, no more;
 *  4. the case the screen cannot hide: "40 of 40" while still held means the time is what is missing;
 *  5. the screenshot: the count at a known moment names the deposit to anyone who reads the chain. This is why the
 *     line says to keep it to oneself, and why it is in no URL, log, event or message;
 *  5b. D54 (founder 2026-11-19): by default the screen says "held" with NO count; the count shows only once the user
 *     unfolds the detail. A screenshot of the default state gives a chain reader nothing beyond "held": every deposit
 *     under the row stays a candidate.
 * No network, no clock: the inputs are fixed, so the test passes or fails the same way every run.
 */
import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { holdDetail, holdDraw, holdPool, holdStatus, othersAfter, type HoldInput, type OwnHoldDeposit } from '../../../../packages/pool-core/src/hold';
import { holdKey } from '../../../../packages/pool-core/src/keys';
import { DEFAULT_POOL_PARAMS, HOLD_COUNT_MAX, HOLD_SPREAD_SECONDS } from '../../../../packages/pool-core/src/constants';
import type { PoolDeposit } from '../../../../packages/pool-core/src/guard';
import { holdShown, holdWords, type HoldShown } from './hold';
import { holdEn } from '../../i18n/hold';

const p = DEFAULT_POOL_PARAMS;
const SOL = 1_000_000_000n;
const T0 = 1_800_000_000;
const HOUR = 3_600;
const AMOUNT = 300_000_000n;
const bytes = (tag: string, i: number) => sha256(new TextEncoder().encode(`${tag}:${i}`));

// the public pool: 10 older deposits, the user's at leaf 10, then 60 deposits of 60 other wallets, one an hour
const dep = (address: string, idx: number): PoolDeposit => ({ address, door: SOL, time: T0 + idx * HOUR, g: 0, idx });
const POOL: PoolDeposit[] = [...Array.from({ length: 10 }, (_, i) => dep(`old${i}`, i)), dep('me', 10), ...Array.from({ length: 60 }, (_, i) => dep(`o${i}`, 11 + i))];
const ME: OwnHoldDeposit = { x: bytes('x', 1), leaf: 'leaf-me', g: 0, idx: 10, time: T0 + 10 * HOUR };
// 100 checkpoint rows, two hours apart (a little over eight days): row r holds r deposits made after the user's (60 at most)
const ROWS = 100;
const STEP = 2 * HOUR;
const row = (r: number) => ({ tree: 0, count: 11 + r, unixTs: ME.time + r * STEP });
const WALLETS = 400;
const keyOf = (i: number) => holdKey(bytes('wallet-secret', i));
const input = (key: Uint8Array, r: number, over: Partial<HoldInput> = {}): HoldInput => ({ key, amount: AMOUNT, params: p, row: row(r), own: { deposits: [ME], pending: [], addresses: ['me'] }, pool: POOL, ...over });
const shownAt = (key: Uint8Array, r: number): HoldShown => holdShown(holdStatus(input(key, r)));

const transcripts = Array.from({ length: WALLETS }, (_, i) => Array.from({ length: ROWS }, (_, r) => shownAt(keyOf(i), r)));
const endRow = transcripts.map((t) => t.findIndex((s) => s.kind === 'none'));
const draws = Array.from({ length: WALLETS }, (_, i) => holdDraw(keyOf(i), ME.x));

describe('the hold\'s screen against an observer: 400 wallets with different secrets on one public pool', () => {
  it('the setting is not vacuous: the draws differ, the holds end at many different rows, all within the rows looked at', () => {
    expect(new Set(draws.map((d) => d.k)).size).toBe(HOLD_COUNT_MAX);
    expect(new Set(endRow).size).toBeGreaterThan(25);
    expect(endRow.filter((e) => e === -1).length).toBe(0);
    expect(Math.max(...draws.map((d) => d.waitSeconds))).toBeLessThan(HOLD_SPREAD_SECONDS);
  });

  it('1. while held, every wallet shows the same thing at the same row: the public count, a function of the chain alone', () => {
    for (let r = 0; r < ROWS; r++) {
      const held = transcripts.map((t) => t[r]).filter((s) => s.kind !== 'none');
      const distinct = new Set(held.map((s) => JSON.stringify(s)));
      if (held.length === 0) continue;
      expect([...distinct]).toEqual([JSON.stringify({ kind: 'held', n: Math.min(r, HOLD_COUNT_MAX), of: HOLD_COUNT_MAX })]);
    }
    // and at the first row nobody is through (the smallest count is 1): the line is the same for all 400
    expect(transcripts.every((t) => JSON.stringify(t[0]) === JSON.stringify({ kind: 'held', n: 0, of: HOLD_COUNT_MAX }))).toBe(true);
  });

  it('2. a whole transcript is fixed by the row at which the hold ended: it never comes back, and different draws that end together look the same', () => {
    const byEnd = new Map<number, number[]>();
    transcripts.forEach((t, i) => {
      const e = endRow[i];
      // held up to the end, nothing after it, for good
      expect(t.slice(0, e).every((s) => s.kind === 'held')).toBe(true);
      expect(t.slice(e).every((s) => s.kind === 'none')).toBe(true);
      byEnd.set(e, [...(byEnd.get(e) ?? []), i]);
    });
    let groupsWithDifferentDraws = 0;
    for (const [, group] of byEnd) {
      const first = JSON.stringify(transcripts[group[0]]);
      for (const i of group) expect(JSON.stringify(transcripts[i])).toBe(first);
      if (new Set(group.map((i) => `${draws[i].k}:${draws[i].waitSeconds}`)).size > 1) groupsWithDifferentDraws++;
    }
    expect(groupsWithDifferentDraws).toBeGreaterThan(20);
  });

  it('3. what the end of a hold tells whoever watched the screen: both draws are at or under that row, and one was above the row before', () => {
    for (let i = 0; i < WALLETS; i++) {
      const e = endRow[i];
      const d = draws[i];
      expect(d.k).toBeLessThanOrEqual(e);
      expect(d.waitSeconds).toBeLessThanOrEqual(e * STEP);
      if (e > 0) expect(d.k > e - 1 || d.waitSeconds > (e - 1) * STEP).toBe(true);
    }
    // nothing finer: among wallets ending at one row, the count drawn takes many values (the screen did not say which)
    const at = endRow.reduce<Map<number, Set<number>>>((m, e, i) => m.set(e, (m.get(e) ?? new Set()).add(draws[i].k)), new Map());
    expect(Math.max(...[...at.values()].map((s) => s.size))).toBeGreaterThan(8);
  });

  it('4. the case the screen cannot hide: at "40 of 40" and still held, the count is done, so the time is what is missing', () => {
    let seen = 0;
    for (let i = 0; i < WALLETS; i++)
      for (let r = HOLD_COUNT_MAX; r < ROWS; r++) {
        const s = transcripts[i][r];
        if (s.kind !== 'held') continue;
        expect(s.n).toBe(HOLD_COUNT_MAX);
        const det = holdDetail(input(keyOf(i), r)).deposits[0];
        expect(det.countDone).toBe(true);
        expect(det.timeDone).toBe(false);
        seen++;
      }
    // it happens (rows 40 to 83 are under 7 days after the deposit), so the report states it
    expect(seen).toBeGreaterThan(0);
  });

  it('5. the screenshot: under the most, the count at a known row names the deposit to a chain reader; at the most, or with no count, it does not', () => {
    // a reader with the chain alone (it does not know which wallets are the user's) counts, for every deposit, the other
    // wallets able to pay that came after it under the row: the deposit whose count is the one on the screenshot
    const reader = holdPool(POOL, [], [], p.depositFeeBps);
    const need = AMOUNT + p.F;
    const candidates = (n: number, r: number) => POOL.filter((d) => othersAfter(reader, { g: d.g, idx: d.idx! }, row(r), need) === n && d.idx! < row(r).count).map((d) => d.idx);
    // a wallet still held past 45 rows
    const late = endRow.findIndex((e) => e > 45);
    expect(late).toBeGreaterThanOrEqual(0);
    for (const r of [0, 1, 7, 23, 39]) {
      const s = shownAt(keyOf(late), r);
      expect(s).toEqual({ kind: 'held', n: r, of: HOLD_COUNT_MAX });
      expect(candidates(r, r)).toEqual([10]);
    }
    // past 40 others the screenshot says "40 of 40", and every deposit older than the 40th fits
    expect(shownAt(keyOf(late), 45)).toEqual({ kind: 'held', n: HOLD_COUNT_MAX, of: HOLD_COUNT_MAX });
    expect(candidates(HOLD_COUNT_MAX, 45).length).toBeGreaterThan(5);
    expect(candidates(HOLD_COUNT_MAX, 45)).toContain(10);
  });

  it('5b. D54, the default screen: every held wallet shows one and the same sentence with no figure at every row; a screenshot of it leaves the reader with every deposit under the row, where the unfolded count leaves one', () => {
    const t = (key: string) => key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], { hold: holdEn }) as string;
    const defaults = new Set<string>();
    let held = 0;
    for (let i = 0; i < WALLETS; i++)
      for (let r = 0; r < ROWS; r++) {
        const w = holdWords(t, transcripts[i][r], { payment: i % 2 === 0 });
        if (!w) continue;
        held++;
        defaults.add(w.line);
        // the count is a separate sentence, for the unfolded detail only, with its warning
        expect(w.folded).toBe(true);
        expect(w.count).toMatch(/\d+ of at most 40/);
        expect(w.countNote).toBe(holdEn.line.share);
      }
    expect(held).toBeGreaterThan(10_000);
    // one sentence for all 400 wallets at all rows, with no digit: the default screen is the same whatever the
    // count, the row, the draws and the amount
    expect([...defaults]).toEqual([holdEn.line.held]);
    expect(holdEn.line.held).not.toMatch(/\d|\{/);
    // the reader with a screenshot of the DEFAULT state taken at row r knows "a wallet was held at row r": any
    // deposit under the row whose hold may not be over fits. With the unfolded count it is one deposit (test 5).
    const reader = holdPool(POOL, [], [], p.depositFeeBps);
    const need = AMOUNT + p.F;
    for (const r of [1, 7, 23, 39]) {
      const under = POOL.filter((d) => d.idx! < row(r).count);
      // (every one of them could still be held at that row: none has 40 others after it yet, and 7 days have not passed for the newest)
      const stillPossible = under.filter((d) => othersAfter(reader, { g: d.g, idx: d.idx! }, row(r), need) < HOLD_COUNT_MAX || row(r).unixTs - d.time < HOLD_SPREAD_SECONDS);
      const withCount = under.filter((d) => othersAfter(reader, { g: d.g, idx: d.idx! }, row(r), need) === r);
      expect(withCount.map((d) => d.idx)).toEqual([10]);
      expect(stillPossible.length).toBe(under.length);
      expect(stillPossible.length).toBeGreaterThanOrEqual(11 + r);
    }
  });

  it('money added after the request, and a hold that ended: no count on the page, so nothing a screenshot could be counted back from', () => {
    for (let i = 0; i < 50; i++) {
      // the request was seen before the deposit: the deposit is never ready for it, whatever the row
      const seenAt = ME.time - 60;
      for (const r of [0, 12, 45, 99]) expect(holdShown(holdStatus(input(keyOf(i), r, { requestSeenAt: seenAt })))).toEqual({ kind: 'after-request' });
      expect(shownAt(keyOf(i), ROWS - 1)).toEqual({ kind: 'none' });
    }
  });

  it('a deposit sent and not on chain yet shows "0 of 40" for every wallet: the line does not say that the deposit has not landed', () => {
    const pending = (i: number) => holdShown(holdStatus({ ...input(keyOf(i), 0), own: { deposits: [], pending: [{ sentAt: row(0).unixTs - 30 }], addresses: ['me'] } }));
    for (let i = 0; i < 20; i++) expect(pending(i)).toEqual({ kind: 'held', n: 0, of: HOLD_COUNT_MAX });
  });
});
