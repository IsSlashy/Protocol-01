/**
 * A proof for the founder, not a rule: the user's OWN withdrawal is not under the hold on money just added (D39 is
 * about payments; the lane was told not to change the own withdrawal silently). It keeps today's guard: it waits until
 * 19 other wallet groups have entered since the user's last deposit (the FIXED threshold, guard.ts) or until its time
 * limit of 8 to 12 minutes (point 84).
 *
 * This file shows the count-back the F12 study suspected (f12-study.md 2.3, side observation): when the fixed
 * threshold is what releases the withdrawal, a reader of the chain names the deposit it came from by counting back 19
 * wallet groups from the withdrawal's public bound. The pair linked is the deposit wallet and the withdrawal wallet,
 * both on chain. It needs traffic at which 19 groups enter and mature inside the time limit (about 5,500 eligible
 * deposits a day or more, arithmetic in reports/run2-hold.md); below that the time limit releases the withdrawal and
 * the newest deposit before it is the guess, as today.
 *
 * Real constants, real proofs, the simulated pool of the e2e suite. Question Q3 of reports/run2-hold.md.
 */
import { describe, expect, it } from 'vitest';
import { GUARD_THRESHOLD } from '../src/constants.js';
import { decodeStatement } from '../src/vjs.js';
import { decodeSubmission } from '../src/relayer/submission.js';
import { crowd, fresh, world } from './world.js';
import { PublicKey } from '@solana/web3.js';

const SOL = 1_000_000_000n;
type W = ReturnType<typeof world>;
const relays = (W: W, from: number) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));
const tick = (ms = 200) => new Promise((r) => setTimeout(r, ms));

/**
 * The chain reader. Public inputs only: the withdrawal's bound (B_DEP, in its statement) and every deposit below it
 * with its wallet, in leaf order. It knows the wallet's rule (19 other groups since the last own deposit) and guesses
 * the deposit that has exactly 19 distinct other wallets after it below the bound.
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

describe('the own withdrawal and its fixed threshold: counting back names the deposit', () => {
  it('six withdrawals released by the 19th other group: the chain reader names the deposit wallet in six of six', async () => {
    expect(GUARD_THRESHOLD).toBe(20);
    let named = 0;
    for (let trial = 0; trial < 6; trial++) {
      const W = world();
      const A = W.mk();
      const reader = W.mk();
      await A.wal.create();
      await reader.wal.create();
      // an older crowd of varying size, then the user's deposit, then 18 other wallets: one short of the threshold
      crowd(W.sim, 22 + 3 * trial);
      const dep = fresh();
      await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
      crowd(W.sim, GUARD_THRESHOLD - 2);
      W.sim.endEpoch(); W.sim.endEpoch();
      W.setClock(W.sim.unixTs + 400);
      await A.wal.sync();
      const own = fresh().toBase58();
      A.wal.connect(own);
      const before = W.requests.length;
      let held = 0;
      const run = A.wal.withdraw({ address: own, amountLamports: 300_000_000n, confirmExactExit: true, pollMs: 20, waitLandingMs: 30_000, onHold: () => { held++; } });
      let done = false;
      void run.then(() => { done = true; }, () => { done = true; });
      await tick();
      // held by the timing check alone, well inside its time limit (the clock has not moved): nothing handed over
      expect(held).toBeGreaterThan(0);
      expect(done).toBe(false);
      expect(relays(W, before)).toHaveLength(0);
      const hold = A.events.filter((e) => e.kind === 'guardDecision' && e.payment === 'exit').at(-1)!;
      expect(hold.kind === 'guardDecision' && hold.reasons.filter((r) => r.blocking).map((r) => r.code)).toEqual(['timing']);
      // the 19th other wallet enters; the next row holds it; the clock moves by nothing (still inside the limit)
      crowd(W.sim, 1);
      W.sim.endEpoch();
      const r = await run;
      expect(r.slot).toBeGreaterThan(0n);
      const last = A.events.filter((e) => e.kind === 'guardDecision' && e.payment === 'exit').at(-1)!;
      expect(last.kind === 'guardDecision' && last.verdict).toBe('send');
      // (released by the count, not by the time limit)
      expect(A.events.some((e) => e.kind === 'guardDecision' && e.verdict === 'send' && e.reasons.some((x) => x.code === 'timing' && x.blocking))).toBe(false);
      // the reader: the statement's public bound and the public deposits
      const st = decodeStatement(decodeSubmission(relays(W, before)[0].body!).statement);
      await reader.wal.sync();
      const deposits = reader.wal.replica.events.flatMap((e) => (e.kind === 'deposit' ? [{ address: new PublicKey(e.meta.feePayer).toBase58(), idx: e.log.idx }] : []));
      const guess = countBack(deposits, Number(st.bDep), GUARD_THRESHOLD - 1);
      if (guess === dep.toBase58()) named++;
    }
    expect(named).toBe(6);
  }, 900_000);
});
