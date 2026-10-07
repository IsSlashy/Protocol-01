/**
 * WP10e item 4 in the wallet core (real proofs, simulated pool): the default exit a plan offers is the shifted exit
 * (any amount on the 0.0001 SOL grid, never within the fees of a received payment), and the wallet sums what it already
 * sent to one exit wallet, as the payer would: a later exit that completes the received amount at that wallet is
 * flagged like an exact exit.
 */
import { describe, expect, it } from 'vitest';
import { EXIT_GRID, EXIT_SHIFT_BPS, matchesReceived, RECEIVED_MATCH_TOLERANCE } from '../src/linkChecks.js';
import { F, V_EXIT } from '../src/constants.js';
import { crowd, exitCrowd, fresh, world } from './world.js';

type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

async function funded(W: W, A: M) {
  await A.wal.create();
  const dep = fresh();
  await A.wal.deposit(1_000_000_000n, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
  W.sim.endEpoch(); crowd(W.sim, 25, 500_000_000n); W.sim.endEpoch(); W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}

describe('WP10e item 4: the shifted exit in the wallet core', () => {
  it('the payee of 0.37 SOL: the offered exit is shifted (down, no other balance); after it lands, the rest to the same wallet is flagged', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await funded(W, A);
    await B.wal.create(); await B.wal.sync();
    const X = 370_000_000n;
    const req = await B.wal.createRequest({ amountLamports: X });
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: X })), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); crowd(W.sim); exitCrowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    expect(B.wal.balance().v2.ready).toBe(X);
    const to = fresh().toBase58();
    B.wal.connect(to); // point 82: the payee withdraws to its own wallet
    const want = ((X - F) / EXIT_GRID) * EXIT_GRID; // exits are on the 0.0001 SOL grid (D-V7)
    const exact = B.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: want });
    expect(exact.exactExit).toBe('equals-received');
    const d = exact.dilution!;
    expect(d.pieces.length).toBe(1);
    expect(d.total).toBe(d.pieces[0]);
    expect(d.total % EXIT_GRID).toBe(0n);
    expect(d.topUp).toBe(0n);
    expect(d.noOtherBalance).toBe(true); // the residual the wallet states in plain words
    expect(d.kept).toBe(want - d.total);
    expect(d.total).toBeGreaterThanOrEqual(want - (want * BigInt(EXIT_SHIFT_BPS)) / 10_000n - EXIT_GRID);
    expect(matchesReceived(d.total, 1, [X], F)).toBeNull();
    // the part goes out (the wallet's own shifted amount); its landing is recorded locally with its exit wallet
    const part = B.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: d.total });
    expect(part.exactExit).not.toBe('equals-received');
    await B.wal.send(await B.wal.prepare(part, { confirmExactExit: true }), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); crowd(W.sim); exitCrowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    expect(B.wal.balance().v2.ready).toBe(X - d.total - F);
    // the rest to the SAME wallet completes X less two fees there: flagged, and its own shifted exit avoids it
    const restAmount = ((X - d.total - 2n * F) / EXIT_GRID) * EXIT_GRID; // all that is left after the second fee
    const rest = B.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: restAmount });
    expect(rest.route.route).toBe('v2');
    expect(rest.exactExit).toBe('equals-received');
    if (rest.dilution && rest.dilution.pieces.length > 0) expect(matchesReceived(d.total + rest.dilution.total, 2, [X], F)).toBeNull();
    // to ANOTHER wallet the rest alone gives nothing away
    expect(B.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: restAmount }).exactExit).not.toBe('equals-received');
  }, 900_000);

  async function paid(W: W, A: M, B: M, X: bigint) {
    const req = await B.wal.createRequest({ amountLamports: X });
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: X })), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); crowd(W.sim); exitCrowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await B.wal.sync(); await A.wal.sync();
  }

  it('after one exit to wallet D has landed, every shifted exit offered to D keeps the running total there (earlier exit plus the new total) off every received payment', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await funded(W, A);
    await B.wal.create(); await B.wal.sync();
    const X = 370_000_000n;
    await paid(W, A, B, X);
    const D = fresh().toBase58();
    // a first exit to D, typed by the user and confirmed after the warning: 4 mSOL short of completing X less two fees
    const A1 = X - 2n * F - 4_000_000n;
    const p1 = B.wal.planPayment({ to: { kind: 'address', address: D }, amountLamports: A1 });
    await B.wal.send(await B.wal.prepare(p1, { confirmExactExit: true }), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); crowd(W.sim); exitCrowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    expect(B.wal.balance().v2.ready).toBe(X - A1 - F);
    // any later total t to D with A1 + t in [X - 2F - tolerance, X + tolerance] gives X away: more than half of the range
    let offered = 0;
    for (let a = V_EXIT; a <= 4_000_000n; a += EXIT_GRID) {
      const plan = B.wal.planPayment({ to: { kind: 'address', address: D }, amountLamports: a });
      if (!plan.dilution || plan.dilution.pieces.length === 0) continue;
      offered++;
      const run = A1 + plan.dilution.total;
      expect(matchesReceived(run, 1 + plan.dilution.pieces.length, [X], F)).toBeNull();
      expect(run > X && run <= X + RECEIVED_MATCH_TOLERANCE).toBe(false);
      // and each offered part is an exit the router accepts (at least V_exit, on the grid)
      for (const part of plan.dilution.pieces) expect(B.wal.planPayment({ to: { kind: 'address', address: D }, amountLamports: part }).route.route).toBe('v2');
    }
    expect(offered).toBeGreaterThanOrEqual(15);
  }, 900_000);

  it('a part whose running total at the exit wallet completes a received payment stops the withdrawal before any hand-over (here a payment received after the exit was offered)', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await funded(W, A);
    await B.wal.create(); await B.wal.sync();
    const X = 370_000_000n;
    await paid(W, A, B, X);
    const D = fresh().toBase58();
    B.wal.connect(D); // point 82: the payee withdraws to its own wallet
    const want = ((X - F) / EXIT_GRID) * EXIT_GRID;
    const offer = B.wal.planPayment({ to: { kind: 'address', address: D }, amountLamports: want });
    const P = offer.dilution!.pieces[0];
    expect(offer.dilution!.pieces.length).toBe(1);
    // then B receives P + F: the offered part alone would now complete that payment at D
    await paid(W, A, B, P + F);
    expect(B.wal.planPayment({ to: { kind: 'address', address: D }, amountLamports: P }).exactExit).toBe('equals-received');
    const before = W.requests.length;
    const e = await B.wal.exitDiluted({ address: D, amountLamports: want, onSchedule: (at: number[]) => W.setClock(at[0]), waitLandingMs: 2_000, discreetWaitMs: 2_000, discreetPollMs: 100, queueWaitMs: 2_000 }).catch((x) => x);
    expect(String(e)).toMatch(/would complete a received payment/);
    expect(W.requests.slice(before).some((r) => r.body && r.url.includes('/api/v2/relay'))).toBe(false);
  }, 900_000);
});
