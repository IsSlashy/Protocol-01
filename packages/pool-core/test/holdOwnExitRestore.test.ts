/**
 * The user's OWN withdrawal on a device restored from the words (founder D49 of 2026-11-10; frontier run, part 1b,
 * mutant B15 of 2026-11-15). A restored device has no deposit entry in its vault: it knows the user's deposit from the
 * note it found again on chain (wallet/scan.ts, recoverable mode), and that note carries the deposit's X. The secret
 * count of the own withdrawal is drawn from that X, so the restored device waits for the same count as the device
 * that made the deposit. Without the X it would wait for the largest count, 40: a fixed public number, which a reader
 * of the chain counts back, the fault D49 removes.
 *
 * D50 (2026-11-19): both devices also hold the withdrawal under the hold on money just added (the same deposit, the
 * same draws from the same words); this file follows the exit guard's own count, which decides once the hold is over.
 *
 * Real constants, real proofs, the simulated pool of the e2e suite.
 */
import { describe, expect, it } from 'vitest';
import { OWN_EXIT_COUNT_MAX } from '../src/constants.js';
import { ownExitDraw } from '../src/hold.js';
import { holdKey, msFromWords } from '../src/keys.js';
import { fromHex } from '../src/felt.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

/** close one epoch (a row that holds everything deposited so far), then sync `ws` with the clock past the maturity */
async function rowAndSync(W: W, ...ws: M[]) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  for (const w of ws) await w.wal.sync();
}

describe('the own withdrawal on a device restored from the words waits for the deposit\'s own secret count', () => {
  it('three wallets, each on the device that deposited and on a restored one: both hold and leave at the same rows, at the draw of the deposit, not at the largest count', async () => {
    const draws: number[] = [];
    const releasedAt: number[] = [];
    for (let trial = 0; trial < 3; trial++) {
      const W = world();
      const A = W.mk();
      const A2 = W.mk();
      const { words } = await A.wal.create({ mode: 'recoverable' });
      // an older crowd, then the user's deposit
      crowd(W.sim, 22 + 3 * trial);
      const dep = fresh();
      await A.wal.deposit(SOL, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
      await rowAndSync(W, A);
      await A2.wal.restore({ words, mode: 'recoverable' });
      await A2.wal.sync();
      // the restored device knows the deposit from its note alone: no deposit entry, and the note holds the X
      expect(A2.wal.vault().all().some((v) => v.type === 'deposit')).toBe(false);
      const xHex = A.wal.vault().all().find((v) => v.type === 'deposit')!.data.x;
      expect(A2.wal.vault().all().filter((v) => v.type === 'note' && v.data.kind === '1').map((v) => v.data.x)).toEqual([xHex]);
      const k = ownExitDraw(holdKey(msFromWords(words)), fromHex(xHex));
      draws.push(k);
      const own = fresh().toBase58();
      A.wal.connect(own);
      A2.wal.connect(own);
      const guard = (m: M) => m.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 300_000_000n }).guard;
      // the others enter one at a time, one row each: the two devices say the same thing at every row
      let n = 0;
      for (; n < OWN_EXIT_COUNT_MAX + 1; n++) {
        const g = guard(A);
        const g2 = guard(A2);
        expect(g2.verdict).toBe(g.verdict);
        expect(g2.reasons.filter((r) => r.blocking).map((r) => r.code)).toEqual(g.reasons.filter((r) => r.blocking).map((r) => r.code));
        expect(g2.reasons.find((r) => r.code === 'timing')?.crowd).toBe(n + 1);
        // D50: the same hold view on both devices, the restored one included
        expect(g.hold).toBeDefined();
        expect(g2.hold).toEqual(g.hold);
        if (!g.reasons.find((r) => r.code === 'timing')!.blocking) break;
        expect(g.verdict).toBe('hold');
        expect(g.reasons.filter((r) => r.blocking && r.code !== 'fresh-money').map((r) => r.code)).toEqual(['timing']);
        crowd(W.sim, 1);
        await rowAndSync(W, A, A2);
      }
      releasedAt.push(n);
      expect(n).toBe(k);
    }
    console.log(`[own exit] restored devices: draws ${draws.join(', ')}; released at ${releasedAt.join(', ')} others`);
    expect(releasedAt).toEqual(draws);
  }, 1_800_000);
});
