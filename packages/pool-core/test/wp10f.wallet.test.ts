/**
 * WP10f in the wallet core (real proofs, simulated pool). Item 2 (forensics pass 2: a 10M + 50M split from one wallet
 * in the same second published the amount): one door per deposit action. Item 3 (exits): see the exit-crowd tests below.
 */
import { describe, expect, it } from 'vitest';
import { crowd, exitCrowd, fresh, world } from './world.js';

describe('WP10f item 2: one amount is never published as several doors from one wallet at once', () => {
  it('depositMany refuses more than one door; a second door from the same wallet within an hour is refused; after it, accepted', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = fresh();
    const signer = { address: dep.toBase58(), sendDeposit: async (d: bigint, x: Uint8Array) => W.sim.deposit(dep.toBytes(), d, x), sendDeposits: async (items: { door: bigint; x: Uint8Array }[]) => items.map((it) => W.sim.deposit(dep.toBytes(), it.door, it.x)) };
    const n0 = W.sim.seq;
    const before = A.wal.vault().all().length;
    await expect(A.wal.depositMany([50_000_000n, 10_000_000n], signer)).rejects.toMatchObject({ code: 'deposit-split' });
    expect(W.sim.seq).toBe(n0);
    expect(A.wal.vault().all().length).toBe(before);
    await A.wal.deposit(50_000_000n, signer);
    W.setClock(W.clock() + 1);
    await expect(A.wal.deposit(10_000_000n, signer)).rejects.toMatchObject({ code: 'deposit-spacing' });
    W.setClock(W.clock() + 3_598); // 3,599 s after the first door: still inside the hour
    await expect(A.wal.deposit(10_000_000n, signer)).rejects.toMatchObject({ code: 'deposit-spacing' });
    // another wallet of the same user is not refused (no chain link between the two addresses)
    const dep2 = fresh();
    await A.wal.deposit(10_000_000n, { address: dep2.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep2.toBytes(), d, x) });
    W.setClock(W.clock() + 2);
    await A.wal.deposit(10_000_000n, signer);
    // one door through depositMany is a deposit like any other
    const dep3 = fresh();
    await A.wal.depositMany([5_000_000n], { address: dep3.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep3.toBytes(), d, x) });
    expect(W.sim.seq - n0).toBe(4n);
  }, 120_000);

  it('framedesign-2026-10-20 (founder: several deposits in a row, chosen per funding): one chain goes back to back; its first door and any deposit outside it still wait out the hour', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const C1 = 'a'.repeat(32);
    const C2 = 'b'.repeat(32);
    const dep = fresh();
    const signer = { address: dep.toBase58(), sendDeposit: async (d: bigint, x: Uint8Array) => W.sim.deposit(dep.toBytes(), d, x) };
    const n0 = W.sim.seq;
    await A.wal.deposit(50_000_000n, signer, { chain: C1 });
    W.setClock(W.clock() + 1);
    // the second door of the same chained funding: at once
    await A.wal.deposit(10_000_000n, signer, { chain: C1 });
    expect(W.sim.seq - n0).toBe(2n);
    const chained = A.wal.vault().all().filter((e) => e.type === 'deposit' && e.data.chain === C1);
    expect(chained).toHaveLength(2);
    W.setClock(W.clock() + 1);
    // any deposit outside that chain still waits out the hour: no chain, another chain
    await expect(A.wal.deposit(10_000_000n, signer)).rejects.toMatchObject({ code: 'deposit-spacing' });
    await expect(A.wal.deposit(10_000_000n, signer, { chain: C2 })).rejects.toMatchObject({ code: 'deposit-spacing' });
    // a chain is named by 32 hex digits: anything else is refused before anything is written or sent, even from a
    // wallet with no deposit at all yet
    const dep0 = fresh();
    const s0 = { address: dep0.toBase58(), sendDeposit: async (d: bigint, x: Uint8Array) => W.sim.deposit(dep0.toBytes(), d, x) };
    const before = A.wal.vault().all().length;
    for (const bad of ['', 'x'.repeat(32), 'A'.repeat(32), 'a'.repeat(31)]) await expect(A.wal.deposit(10_000_000n, s0, { chain: bad })).rejects.toMatchObject({ code: 'deposit-spacing' });
    expect(A.wal.vault().all().length).toBe(before);
    expect(W.sim.seq - n0).toBe(2n);
    // the first door of a chain waits out the hour after this wallet's last deposit
    const dep2 = fresh();
    const s2 = { address: dep2.toBase58(), sendDeposit: async (d: bigint, x: Uint8Array) => W.sim.deposit(dep2.toBytes(), d, x) };
    await A.wal.deposit(10_000_000n, s2);
    W.setClock(W.clock() + 5);
    await expect(A.wal.deposit(10_000_000n, s2, { chain: C2 })).rejects.toMatchObject({ code: 'deposit-spacing' });
    // after the hour, any deposit again
    W.setClock(W.clock() + 3_600);
    await A.wal.deposit(10_000_000n, signer);
    expect(W.sim.seq - n0).toBe(4n);
  }, 120_000);

  it('framedesign-2026-10-20: selfLinkFor answers the self-link of an address on this balance own record (deposit wallets, their funders), nothing else', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const dep = fresh();
    const funder = fresh().toBase58();
    await A.wal.deposit(10_000_000n, { address: dep.toBase58(), sendDeposit: async (d: bigint, x: Uint8Array) => W.sim.deposit(dep.toBytes(), d, x), funders: async () => [funder] });
    expect(A.wal.selfLinkFor(dep.toBase58())).toEqual({ kind: 'own-deposit-wallet', address: dep.toBase58() });
    expect(A.wal.selfLinkFor(funder)).toEqual({ kind: 'funder', address: funder });
    expect(A.wal.selfLinkFor(fresh().toBase58())).toBeNull();
    // funders that could not be read: never a silent pass
    const dep2 = fresh();
    W.setClock(W.clock() + 1);
    await A.wal.deposit(10_000_000n, { address: dep2.toBase58(), sendDeposit: async (d: bigint, x: Uint8Array) => W.sim.deposit(dep2.toBytes(), d, x), funders: async () => { throw new Error('rpc'); } });
    expect(A.wal.selfLinkFor(fresh().toBase58())).toMatchObject({ kind: 'funders-unknown' });
  }, 120_000);

  it('planDeposit spreads a multi-door top-up: 0.06 SOL is 0.05 then 0.01 SOL 1 to 6 hours later, never at once', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    for (let i = 0; i < 20; i++) {
      const plan = A.wal.planDeposit({ targetLamports: 60_000_000n });
      expect(plan.pieces).toEqual([50_000_000n, 10_000_000n]);
      expect(plan.spreadSeconds[0]).toBe(0);
      expect(plan.spreadSeconds[1]).toBeGreaterThanOrEqual(3_600);
      expect(plan.spreadSeconds[1]).toBeLessThanOrEqual(6 * 3_600);
    }
    const ds = Array.from({ length: 20 }, () => A.wal.depositSpreadSeconds());
    for (const d of ds) { expect(d).toBeGreaterThanOrEqual(3_600); expect(d).toBeLessThanOrEqual(6 * 3_600); }
    // drawn, not a fixed hour (a fixed spacing is a fingerprint of the client)
    expect(new Set(ds).size).toBeGreaterThan(10);
    expect(new Set(Array.from({ length: 20 }, () => A.wal.planDeposit({ targetLamports: 60_000_000n }).spreadSeconds[1])).size).toBeGreaterThan(10);
  }, 60_000);
});

type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

const settle = async (W: W, ...ms: M[]) => {
  W.sim.endEpoch(); W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  for (const m of ms) await m.wal.sync();
};

/** A deposits 1 SOL, a crowd of 25 deposits after it, B is created, everything settles */
async function payer(W: W, A: M, B: M) {
  await A.wal.create();
  const dep = fresh();
  await A.wal.deposit(1_000_000_000n, { address: dep.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep.toBytes(), d, x) });
  W.sim.endEpoch(); crowd(W.sim);
  await B.wal.create();
  await settle(W, A, B);
}

describe('WP10f item 3: the user\'s own withdrawal of received money waits for other withdrawals', () => {
  it('a payee withdraws to its own wallet right after a request payment: held (exit-crowd); after 40 withdrawals by others: sent', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await payer(W, A, B);
    const X = 300_000_000n;
    const req = await B.wal.createRequest({ amountLamports: X });
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: X })), { waitLandingMs: 30_000 });
    await settle(W, A, B);
    expect(B.wal.balance().v2.ready).toBe(X);
    const to = fresh().toBase58();
    B.wal.connect(to);
    const plan = B.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 100_000_000n });
    expect(plan.guard.verdict).toBe('hold');
    expect(plan.guard.reasons.find((r) => r.code === 'exit-crowd')).toMatchObject({ blocking: true, crowd: 1 });
    await expect(B.wal.prepare(plan)).rejects.toThrow();
    // point 82: the same amount to someone else's address is a send and leaves at once, with no exit-crowd reason
    const other = B.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: 100_000_000n });
    expect(other.guard.verdict).toBe('send');
    expect(other.guard.reasons.some((r) => r.code === 'exit-crowd')).toBe(false);
    exitCrowd(W.sim, 40);
    await settle(W, B);
    const later = B.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 100_000_000n });
    expect(later.guard.reasons.find((r) => r.code === 'exit-crowd')?.blocking).toBe(false);
    expect(later.guard.verdict).toBe('send');
  }, 300_000);

  it('the holder of a redeemed bearer link is held the same way (the payer sees the redemption moment)', async () => {
    const W = world();
    const A = W.mk(); const H = W.mk();
    await payer(W, A, H);
    const res = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 250_000_000n })), { waitLandingMs: 30_000 });
    await settle(W, A, H);
    await H.wal.claim(res.claimLink!, { waitLandingMs: 30_000 });
    await settle(W, H);
    const to = fresh().toBase58();
    H.wal.connect(to);
    const plan = H.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 100_000_000n });
    expect(plan.guard.reasons.find((r) => r.code === 'exit-crowd')?.blocking).toBe(true);
    expect(plan.guard.verdict).toBe('hold');
  }, 300_000);
});

describe('WP10f item 3: exitDiluted waits out the exit crowd instead of failing', () => {
  it('held on exit-crowd: no hand-over while no other withdrawal landed; once 40 others withdraw, the part is handed over', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await payer(W, A, B);
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
    await settle(W, A, B);
    W.sim.endEpoch(); W.sim.slot -= 700n; W.setClock(W.sim.unixTs);
    await B.wal.sync();
    const before = W.requests.length;
    const holds: string[] = [];
    B.wal.on((e) => { if (e.kind === 'guardHold') holds.push(e.reasons.join('|')); });
    const relays = () => W.requests.slice(before).filter((r) => r.body && r.url.includes('/api/v2/relay'));
    const to = fresh().toBase58();
    B.wal.connect(to);
    const run = B.wal.exitDiluted({ address: to, amountLamports: 369_300_000n, onSchedule: (at) => W.setClock(at[0]), pollMs: 100, waitLandingMs: 2_000, discreetWaitMs: 2_000, discreetPollMs: 100, queueWaitMs: 2_000 }).catch((e) => e);
    let early: unknown = null;
    void run.then((x) => { early = x; });
    for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 100));
    expect(early).toBeNull(); // still waiting, not failed
    expect(relays().length).toBe(0);
    expect(holds.some((x) => /withdrawals to other wallets/.test(x))).toBe(true);
    exitCrowd(W.sim, 40);
    W.sim.endEpoch(); W.sim.slot -= 700n; W.setClock(W.sim.unixTs);
    for (let i = 0; i < 600 && relays().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(relays().length).toBeGreaterThan(0);
    await run;
  }, 600_000);
});
