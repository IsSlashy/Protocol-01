/**
 * The user's OWN withdrawal in the wallet (founder D49 of 2026-11-10, D50 of 2026-11-19). Since D50 it is under the
 * hold on money just added like any payment; its exit guard and the time limit of 8 to 12 minutes (point 84) decide
 * once the hold is over, or forced. This file is about that exit guard's count, which D50 keeps. What D49
 * changed: the number of other wallet groups it waits for since the user's last deposit was the FIXED threshold (19
 * others), which a reader of the chain counted back from the withdrawal's public bound to name the deposit wallet
 * (six of six in part 1's version of this file; its log against this code is kept, frontier run,
 * logs/run2/hold/b1/red/d49-old-test.log). It is now a secret draw, 1 to 40, from the wallet's hold key and the
 * deposit's X under its own tag (hold.ownExitDraw).
 *
 * This file, through the wallet with real proofs and the simulated pool of the e2e suite: the exit guard of each
 * wallet lets go at its own secret count, exactly (the withdrawal itself is forced through the hold with the user's
 * confirmation where the hold still holds it: the wallets here deposited minutes ago); the reader who counts back the former 19 names no deposit it could not name by chance;
 * nothing the wallet emits or shows tells the count.
 */
import { describe, expect, it } from 'vitest';
import { GUARD_THRESHOLD, HOLD_FORCE_ACK, OWN_EXIT_COUNT_MAX } from '../src/constants.js';
import { GuardHoldError } from '../src/wallet.js';
import { holdDraw, ownExitDraw } from '../src/hold.js';
import { holdKey, msFromWords } from '../src/keys.js';
import { fromHex } from '../src/felt.js';
import { decodeStatement } from '../src/vjs.js';
import { decodeSubmission } from '../src/relayer/submission.js';
import { crowd, fresh, world } from './world.js';
import { PublicKey } from '@solana/web3.js';

const SOL = 1_000_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;
const relays = (W: W, from: number) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));

/** close one epoch (a row that holds everything deposited so far), then sync with the clock past the maturity */
async function rowAndSync(W: W, A: M) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}

/**
 * The chain reader. Public inputs only: the withdrawal's bound (B_DEP, in its statement) and every deposit below it
 * with its wallet, in leaf order. It guesses the deposit that has exactly `others` distinct other wallets after it
 * below the bound: the rule that named every deposit when the wallet waited for a fixed number.
 */
function countBack(deposits: { address: string; idx: number }[], bDep: number, others: number): string | null {
  const below = deposits.filter((d) => d.idx < bDep).sort((a, b) => a.idx - b.idx);
  for (let i = below.length - 1; i >= 0; i--) {
    const after = new Set(below.slice(i + 1).map((d) => d.address));
    after.delete(below[i].address);
    if (after.size === others) return below[i].address;
    if (after.size > others) return null;
  }
  return null;
}

describe('the own withdrawal waits for a secret count: counting back the former threshold no longer names the deposit', () => {
  it('six wallets on the same kind of history: each leaves exactly at its own draw, not at 19 others; the reader who counts back 19 names only a wallet whose draw happens to be 19', async () => {
    expect(GUARD_THRESHOLD).toBe(20);
    const FORMER = GUARD_THRESHOLD - 1;
    const releasedAt: number[] = [];
    const draws: number[] = [];
    let named = 0;
    let remade = 0;
    for (let trial = 0; trial < 6; trial++) {
      const W = world();
      const A = W.mk();
      const reader = W.mk();
      const { words } = await A.wal.create();
      await reader.wal.create();
      // an older crowd of varying size, then the user's deposit
      crowd(W.sim, 22 + 3 * trial);
      const dep = fresh();
      await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
      await rowAndSync(W, A);
      const x = fromHex(A.wal.vault().all().find((v) => v.type === 'deposit')!.data.x);
      const key = holdKey(msFromWords(words));
      // Part 5 (the review's section 7): the forced branch below must not depend on a draw. A balance whose hold could
      // end by itself during this test (its secret time under two days: the test moves the chain's clock by hours) is
      // made again; with the others, the hold's time alone then keeps it held at every row
      if (holdDraw(key, x).waitSeconds <= 2 * 86_400 && remade++ < 200) { trial--; continue; }
      const k = ownExitDraw(key, x);
      draws.push(k);
      const own = fresh().toBase58();
      A.wal.connect(own);
      const plan = () => A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 300_000_000n });
      // the others enter one at a time, one row each: the exit guard holds on the timing check alone until the k-th.
      // D50: the hold on money just added holds the withdrawal as well (a deposit of minutes ago), with no wait given
      let n = 0;
      for (; n < OWN_EXIT_COUNT_MAX + 1; n++) {
        const g = plan().guard;
        expect(g.hold).toBeDefined();
        const heldByHold = g.hold!.state === 'held';
        if (heldByHold) {
          expect(g.verdict).toBe('hold');
          expect(g.waitSeconds).toBeNull();
        }
        const timing = g.reasons.find((r) => r.code === 'timing')!;
        if (!timing.blocking) break;
        expect(g.verdict).toBe('hold');
        expect(g.reasons.filter((r) => r.blocking && r.code !== 'fresh-money').map((r) => r.code)).toEqual(['timing']);
        if (heldByHold) expect(g.exitHeld).toBe(true);
        // the plan says the public count, and no time it could only know from the draw
        expect(timing.crowd).toBe(n + 1);
        crowd(W.sim, 1);
        await rowAndSync(W, A);
      }
      releasedAt.push(n);
      expect(n).toBe(k);
      // the withdrawal itself, at that row. Still under the hold: refused at once, then forced with the confirmation
      // of the held plan; the exit guard already lets go (its count is there), so it leaves at once, not at the limit
      const before = W.requests.length;
      const shown = plan();
      const stillHeld = shown.guard.hold?.state === 'held';
      expect(stillHeld).toBe(true);
      {
        expect(shown.guard.exitHeld).toBeUndefined();
        await expect(A.wal.withdraw({ address: own, amountLamports: 300_000_000n, confirmExactExit: true, pollMs: 20 })).rejects.toBeInstanceOf(GuardHoldError);
        expect(relays(W, before)).toHaveLength(0);
      }
      const r = await A.wal.withdraw({ address: own, amountLamports: 300_000_000n, confirmExactExit: true, pollMs: 20, waitLandingMs: 30_000, ...(stillHeld ? { forceHeld: { ack: HOLD_FORCE_ACK, planId: shown.id, reason: 'the user confirmed the dialog' } } : {}) });
      expect(r.slot).toBeGreaterThan(0n);
      expect(A.events.some((e) => e.kind === 'guardDecision' && e.payment === 'exit' && e.verdict === 'send' && e.reasons.some((y) => y.code === 'timing' && y.blocking))).toBe(false);
      // nothing emitted holds the draw: no event field equals it by name, and the decisions carry the public
      // threshold and the public counts only
      for (const e of A.events) {
        if (e.kind !== 'guardDecision' && e.kind !== 'guardHold') continue;
        expect(e.threshold).toBe(GUARD_THRESHOLD);
        expect(JSON.stringify(e)).not.toMatch(/ownExit|exitCount|draw/i);
      }
      // the reader: the statement's public bound and the public deposits; it counts back the former 19
      const st = decodeStatement(decodeSubmission(relays(W, before)[0].body!).statement);
      await reader.wal.sync();
      const deposits = reader.wal.replica.events.flatMap((e) => (e.kind === 'deposit' ? [{ address: new PublicKey(e.meta.feePayer).toBase58(), idx: e.log.idx }] : []));
      const guess = countBack(deposits, Number(st.bDep), FORMER);
      if (guess === dep.toBase58()) named++;
      // (and counting back the wallet's own secret count does name it: the reader's rule is sound, it lacks the count)
      expect(countBack(deposits, Number(st.bDep), k)).toBe(dep.toBase58());
      // the count is its own draw, not the hold's count of the same deposit read again (they agree 1 time in 40)
      if (k !== holdDraw(key, x).k) expect(n).not.toBe(holdDraw(key, x).k);
    }
    console.log(`[own exit] six wallets: draws ${draws.join(', ')}; released at ${releasedAt.join(', ')} others; counting back 19 named ${named} of 6`);
    expect(releasedAt).toEqual(draws);
    expect(named).toBe(draws.filter((k) => k === FORMER).length);
    // six draws in 1..40: not all at one count (the fixed threshold released every wallet at 19)
    expect(new Set(releasedAt).size).toBeGreaterThan(1);
    expect(named).toBeLessThan(6);
  }, 1_800_000);
});
