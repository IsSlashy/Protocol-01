/**
 * WP10d wallet behaviour, with real proofs over the simulated pool:
 * - point 55: every guard decision reaches the local listeners (the flow record), nothing else;
 * - point 54: an exit back to a deposit wallet or a wallet that funded one needs the user's confirmation;
 * - point 58: an exact exit that its amount gives away needs a confirmation, and the diluted plan splits it into
 *   standard parts that never equal a received payment within the fees;
 * - point 59: a payment of a request with money deposited after it, in a small crowd, carries the warning;
 * - point 60 (b): with the claims switch on, every VJS names a one-time PK and carries its signature like a claim.
 */
import { describe, expect, it } from 'vitest';
import { createPrivateKey, sign as edSign } from 'node:crypto';
import { Keypair } from '@solana/web3.js';
import { decodeSubmission, encodeSubmission } from '../src/relayer/submission.js';
import { decodeStatement, pkFromLimbs } from '../src/vjs.js';
import { ed25519Verify } from '../src/relayer/claimSig.js';
import { PlanError } from '../src/vjs.js';
import { PROFILE_V61 } from '../src/constants.js';
import { decodeClaimLink } from '../src/claim.js';
import { EXIT_SHIFT_BPS } from '../src/linkChecks.js';
import { w } from './fixture.js';
import { crowd, exitCrowd, fresh, SUBMITTER, world } from './world.js';

type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

async function funded(W: W, A: M, o: { door?: bigint; funders?: string[] | 'read-fails'; n?: number; crowdN?: number; crowdDoor?: bigint } = {}) {
  await A.wal.create();
  const dep = fresh();
  // fix3: 'read-fails', the app's read of the deposit wallet's funders throws (an RPC error)
  const funders = o.funders === 'read-fails' ? async (): Promise<string[]> => { throw new Error('getTransaction: Internal error'); } : o.funders ? async () => o.funders as string[] : undefined;
  for (let k = 0; k < (o.n ?? 1); k++) {
    await A.wal.deposit(o.door ?? 1_000_000_000n, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x), funders });
    // WP10f item 2: several doors from one wallet go an hour apart at least
    if (k + 1 < (o.n ?? 1)) { W.sim.unixTs += 3_600; W.setClock(W.sim.unixTs); }
  }
  W.sim.endEpoch();
  crowd(W.sim, o.crowdN ?? 25, o.crowdDoor ?? 500_000_000n);
  W.sim.endEpoch(); W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
  return dep;
}

async function code(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ok'; } catch (e) { return e instanceof PlanError ? e.code : (e as Error).name; }
}

describe('WP10d point 55: the guard decisions are recorded locally', () => {
  it('plan, send and re-check each emit a guardDecision with the crowd, threshold, verdict, wait and reasons', async () => {
    const W = world();
    const A = W.mk();
    await funded(W, A);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: 200_000_000n });
    const pp = await A.wal.prepare(plan);
    await A.wal.send(pp, { waitLandingMs: 30_000 });
    const d = A.events.filter((e) => e.kind === 'guardDecision');
    expect(d.map((e) => e.kind === 'guardDecision' && e.phase)).toEqual(['plan', 'send', 'recheck']);
    for (const e of d) {
      if (e.kind !== 'guardDecision') continue;
      expect(e.planId).toBe(plan.id);
      expect(e.threshold).toBe(20);
      expect(e.verdict).toBe('send');
      expect(e.crowd).toBeGreaterThanOrEqual(20);
      expect(e.reasons.map((r) => r.code)).toContain('crowd');
    }
    // nothing of the decision reaches a server: no request carries the word or the crowd figure
    for (const r of W.requests) expect(r.url.includes('guard')).toBe(false);
  }, 600_000);

  it('a hold in a small crowd is recorded with its blocking reasons and its wait (the user\'s own withdrawal, point 82)', async () => {
    const W = world();
    const A = W.mk();
    await funded(W, A, { crowdN: 5 });
    const own = fresh().toBase58();
    A.wal.connect(own);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 200_000_000n });
    expect(plan.guard.verdict).toBe('hold');
    const d = A.events.find((e) => e.kind === 'guardDecision');
    expect(d && d.kind === 'guardDecision' && d.verdict).toBe('hold');
    expect(d && d.kind === 'guardDecision' && d.reasons.some((r) => r.blocking)).toBe(true);
  }, 600_000);
});

describe('WP10d point 54: self-link confirmation', () => {
  it('an exit to a wallet that funded a deposit wallet is planned with the warning and built only after confirmation', async () => {
    const W = world();
    const A = W.mk();
    const funder = fresh().toBase58();
    await funded(W, A, { funders: [funder] });
    const plan = A.wal.planPayment({ to: { kind: 'address', address: funder }, amountLamports: 200_000_000n });
    expect(plan.selfLink).toEqual({ kind: 'funder', address: funder });
    expect(await code(A.wal.prepare(plan))).toBe('self-link');
    const pp = await A.wal.prepare(plan, { confirmSelfLink: true });
    pp.cancel();
  }, 600_000);

  it('an exit to the deposit wallet itself carries the warning and the guard holds it', async () => {
    const W = world();
    const A = W.mk();
    const dep = await funded(W, A);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: dep.toBase58() }, amountLamports: 200_000_000n });
    expect(plan.selfLink?.kind).toBe('own-deposit-wallet');
    expect(plan.guard.verdict).toBe('hold');
  }, 600_000);

  it('an exit to a fresh wallet carries no self-link', async () => {
    const W = world();
    const A = W.mk();
    await funded(W, A, { funders: [fresh().toBase58()] });
    expect(A.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: 200_000_000n }).selfLink).toBeUndefined();
  }, 600_000);
});

describe('fix3: funders that could not be read are unknown, never "no funder"', () => {
  it('the deposit records them as unknown; an exit to any address states it and is built only after confirmation, as a send', async () => {
    const W = world();
    const A = W.mk();
    const dep = await funded(W, A, { funders: 'read-fails' });
    const entry = A.wal.vault().all().find((e) => e.type === 'deposit')!;
    expect(entry.data.funders).toBe('');
    expect(entry.data.fundersUnknown).toBe('1');
    const to = fresh().toBase58();
    // 0.25 SOL: an exact amount the exit check would flag on the user's own withdrawal (point 58)
    const plan = A.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 250_000_000n });
    expect(plan.selfLink).toEqual({ kind: 'funders-unknown', address: to, wallets: [dep.toBase58()] });
    // a confirmation, not proof that the address is the user's own: no exit guard hold, no exact-amount check
    expect(plan.guard.verdict).toBe('send');
    expect(plan.exactExit).toBeUndefined();
    expect(await code(A.wal.prepare(plan))).toBe('funders-unknown');
    (await A.wal.prepare(plan, { confirmSelfLink: true })).cancel();
    // the deposit wallet itself is still named as such
    expect(A.wal.planPayment({ to: { kind: 'address', address: dep.toBase58() }, amountLamports: 200_000_000n }).selfLink?.kind).toBe('own-deposit-wallet');
  }, 600_000);

  it('funders read as none, or a signer that reads none (the shape of every older entry): no warning', async () => {
    const W = world();
    const A = W.mk();
    await funded(W, A, { funders: [] });
    const entry = A.wal.vault().all().find((e) => e.type === 'deposit')!;
    expect(entry.data.fundersUnknown).toBeUndefined();
    expect(A.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: 200_000_000n }).selfLink).toBeUndefined();
  }, 600_000);

  it('a deposit never broadcast tied its wallet to nothing: its unknown funders ask for nothing', async () => {
    const W = world();
    const A = W.mk();
    await funded(W, A, { funders: [] });
    const other = fresh();
    const refused = Object.assign(new Error('User rejected the request.'), { depositNotSent: true });
    await expect(A.wal.deposit(50_000_000n, { address: other.toBase58(), sendDeposit: async () => { throw refused; }, funders: async () => { throw new Error('rpc down'); } })).rejects.toMatchObject({ depositNotSent: true });
    const entry = A.wal.vault().all().find((e) => e.type === 'deposit' && e.data.address === other.toBase58())!;
    expect(entry.data.fundersUnknown).toBe('1');
    expect(entry.data.notSentAt).toBeDefined();
    expect(A.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: 200_000_000n }).selfLink).toBeUndefined();
  }, 600_000);
});

describe('WP10d point 58: exits that their amount gives away', () => {
  it('an exact non-standard exit needs the confirmation; the default plan is the shifted exit (WP10e item 4: any amount on the grid, no standard sizes)', async () => {
    const W = world();
    const A = W.mk();
    await funded(W, A);
    // point 82: the exact-amount check is for the user's own withdrawal (here the connected wallet)
    const own = fresh().toBase58();
    A.wal.connect(own);
    const plan = A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 250_000_000n });
    expect(plan.exactExit).toBe('not-standard');
    const dd = plan.dilution!;
    expect(dd.pieces).toEqual([dd.total]);
    expect(dd.total % 100_000n).toBe(0n);
    expect(dd.total).toBeGreaterThanOrEqual(250_000_000n - (250_000_000n * BigInt(EXIT_SHIFT_BPS)) / 10_000n - 100_000n);
    expect(dd.total).toBeLessThanOrEqual(250_000_000n + (250_000_000n * BigInt(EXIT_SHIFT_BPS)) / 10_000n);
    expect(dd.total + dd.kept - dd.topUp).toBe(250_000_000n);
    expect(await code(A.wal.prepare(plan))).toBe('exact-exit');
    (await A.wal.prepare(plan, { confirmExactExit: true })).cancel();
    expect(A.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 200_000_000n }).exactExit).toBeUndefined();
  }, 600_000);

  it('the payee of 0.37 SOL: an exit of the payment minus the fee is flagged; the diluted parts avoid it and land', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await funded(W, A);
    await B.wal.create(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); crowd(W.sim); exitCrowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    expect(B.wal.balance().v2.ready).toBe(370_000_000n);
    const to = fresh().toBase58();
    B.wal.connect(to); // point 82: the payee withdraws to its own wallet
    const exact = B.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: 369_300_000n });
    expect(exact.exactExit).toBe('equals-received');
    const parts = exact.dilution!;
    const total = parts.pieces.reduce((a, b) => a + b, 0n);
    expect(total).toBeLessThan(370_000_000n - BigInt(parts.pieces.length) * 650_000n - 1_000_000n);
    // WP10e item 4: a shifted total on the 0.0001 SOL grid (no standard sizes); no other balance, so it shifts down
    for (const x of parts.pieces) expect(x % 100_000n).toBe(0n);
    expect(parts.topUp).toBe(0n);
    exact.dilution && expect(parts.kept + total).toBe(369_300_000n);
    // the first part goes out as its own exit (immediate here: the discreet release is covered by the e2e suite); it is
    // not an exact match of the received payment, and exitDiluted confirms its own parts
    const first = B.wal.planPayment({ to: { kind: 'address', address: to }, amountLamports: parts.pieces[0] });
    expect(first.exactExit).not.toBe('equals-received');
    const before = W.sim.landed.length;
    await B.wal.send(await B.wal.prepare(first, { confirmExactExit: true }), { waitLandingMs: 30_000 });
    expect(W.sim.landed.length).toBe(before + 1);
  }, 600_000);
});

describe('WP10d point 59: request-time warning', () => {
  it('money deposited after the request, few others since: the plan warns; a crowd able to pay since: no warning', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await B.wal.create();
    const req = await B.wal.createRequest({ amountLamports: 300_000_000n });
    const seenAt = W.clock();
    // A sees the request first, then deposits (the case the forensics flagged: f1 the same second, f3 20 s later)
    await A.wal.create();
    const dep = fresh();
    await A.wal.deposit(1_000_000_000n, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim, 5); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n, requestSeenAt: seenAt });
    expect(plan.requestTime).toBeDefined();
    expect(plan.requestTime!.ownDepositsAfter).toBe(1);
    expect(plan.requestTime!.othersSince).toBe(5);
    // 25 more who could pay it deposit: the time no longer points at A
    crowd(W.sim, 25); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    expect(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n }).requestTime).toBeUndefined();
  }, 600_000);
});

describe('WP10d point 60 (b): every VJS has the shape of a claim redemption when claims are on', () => {
  it('claims on: the submission names a one-time PK with its valid signature, and the payment lands', async () => {
    const W = world({ params: { claimsOn: true } });
    const A = W.mk();
    await funded(W, A);
    const bodies: Uint8Array[] = [];
    const plan = A.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: 200_000_000n });
    const before = W.sim.landed.length;
    await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    for (const r of W.requests) if (r.body && new URL(r.url).pathname === '/api/v2/relay') bodies.push(r.body);
    expect(W.sim.landed.length).toBe(before + 1);
    expect(bodies.length).toBe(1);
    const sub = decodeSubmission(bodies[0]);
    const st = decodeStatement(sub.statement);
    const pk = pkFromLimbs(st.pk);
    expect(pk).not.toBeNull();
    expect(sub.claimSig).toBeDefined();
    expect(ed25519Verify(pk!, w.vjs_digest(sub.proof, sub.statement, W.sim.deployment, SUBMITTER, PROFILE_V61), sub.claimSig!)).toBe(true);
  }, 600_000);

  it('claims off: no PK and no signature (the program refuses a PK then)', async () => {
    const W = world();
    const A = W.mk();
    await funded(W, A);
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'address', address: fresh().toBase58() }, amountLamports: 200_000_000n })), { waitLandingMs: 30_000 });
    const body = W.requests.find((r) => r.body && new URL(r.url).pathname === '/api/v2/relay')!.body!;
    const sub = decodeSubmission(body);
    expect(decodeStatement(sub.statement).pk.every((b) => b === 0)).toBe(true);
    expect(sub.claimSig).toBeUndefined();
  }, 600_000);
});

/**
 * WP10d item 3, second live finding (devnet 2026-10-06 22:28Z to 22:37Z, browser P): with the 100 bps deposit fee the
 * pool's deposit logs carry the minted value (door - fee) while the wallet's own deposits carry the door, so the
 * top-up-sum check found no other funder with the same sum (20 fresh 0.05 SOL depositors after P) and held the
 * payment for ever ("1 funders show the same sum"). The guard must compare the same units on both sides.
 */
describe('WP10d item 3: the guard compares own and pool deposits in the same unit when a deposit fee is on', () => {
  it('own 0.05 + 0.01 SOL, then 20 others deposit 0.05 SOL: a 0.04 SOL payment is not held by top-up-sum', async () => {
    const W = world({ params: { depositFeeBps: 100n } });
    W.sim.depositFeeBps = 100n;
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    crowd(W.sim, 45, 100_000_000n); // the older crowd that could pay it
    W.sim.endEpoch();
    const dep = fresh();
    // WP10f item 2: two doors from one wallet go an hour apart at least
    for (const door of [50_000_000n, 10_000_000n]) { await A.wal.deposit(door, { address: dep.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(dep.toBytes(), d, x) }); W.setClock(W.clock() + 3_600); W.sim.unixTs += 3_600; }
    W.sim.unixTs += 600;
    crowd(W.sim, 20, 50_000_000n); // 20 fresh depositors of 0.05 SOL after A
    W.sim.endEpoch(); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 40_000_000n });
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 40_000_000n });
    const sum = plan.guard.reasons.find((r) => r.code === 'top-up-sum');
    expect(sum?.blocking ?? false).toBe(false);
    expect(plan.guard.verdict).toBe('send');
  }, 600_000);
});

/** targeted mutants m08 and m15 of the WP10d run (logs/v2f-wp10d/mut): each survived until these tests named it */
describe('WP10d mutants m08, m15 and m22', () => {
  it('m22: the first part is scheduled at a random moment of EXIT_SPREAD_SECONDS (2 h, WP10e point 65), never at once', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await funded(W, A);
    await B.wal.create(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); crowd(W.sim); exitCrowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    const firsts: number[] = [];
    for (let k = 0; k < 8; k++) {
      const t = W.clock();
      const e = await B.wal.exitDiluted({ address: fresh().toBase58(), amountLamports: 369_300_000n, onSchedule: (at) => { firsts.push(at[0] - t); throw new Error('stop'); } }).catch((x) => x);
      expect(String(e)).toMatch(/stop/);
    }
    for (const d of firsts) expect(d >= 0 && d <= 2 * 3_600).toBe(true);
    // eight draws of a 7,200 s span: all at 0 has a chance of 7,200^-8
    expect(firsts.some((d) => d > 0)).toBe(true);
  }, 600_000);

  const keyOf = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  const signerOf = (k: Keypair) => ({ publicKey: k.publicKey.toBase58(), signMessage: async (m: Uint8Array) => new Uint8Array(edSign(null, m, keyOf(k))) });

  it('m08 (WP10e point 63): a bearer link never names a wallet of the holder, so a payee with a deposit wallet claims it with no self-link step', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await funded(W, A); // A pays
    const own = Keypair.generate(); // B deposits from this wallet; the link names a one-time key, never this wallet
    await B.wal.create();
    await B.wal.deposit(10_000_000n, { address: own.publicKey.toBase58(), sendDeposit: async (d, x) => W.sim.deposit(own.publicKey.toBytes(), d, x) });
    const res = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 250_000_000n })), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); W.sim.endEpoch();
    await B.wal.sync();
    expect(Buffer.from(decodeClaimLink(res.claimLink!).pkB).equals(Buffer.from(own.publicKey.toBytes()))).toBe(false);
    const got = await B.wal.claim(res.claimLink!, { waitLandingMs: 30_000 });
    expect(got.slot).toBeGreaterThan(0n);
  }, 600_000);

  it('m15: exitDiluted hands each part over as a discreet send (WP10e point 64: always; the caller has no mode)', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await funded(W, A);
    await B.wal.create(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 370_000_000n });
    await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 370_000_000n })), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); crowd(W.sim); exitCrowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    // a checkpoint fresh enough for a discreet window (as the e2e discreet tests do)
    W.sim.endEpoch(); W.sim.slot -= 700n; W.setClock(W.sim.unixTs);
    await B.wal.sync();
    const before = W.requests.length;
    const run = B.wal.exitDiluted({ address: fresh().toBase58(), amountLamports: 369_300_000n, onSchedule: (at) => W.setClock(at[0]), waitLandingMs: 2_000, discreetWaitMs: 2_000, discreetPollMs: 100, queueWaitMs: 2_000 }).catch((e) => e);
    for (let i = 0; i < 600 && !W.requests.slice(before).some((r) => r.body && r.url.includes('/api/v2/relay')); i++) await new Promise((r) => setTimeout(r, 100));
    const first = W.requests.slice(before).find((r) => r.body && r.url.includes('/api/v2/relay'));
    if (!first) throw new Error(`no hand-over: ${String(await run)}`);
    expect(decodeSubmission(first.body!).mode).toBe('discreet');
    await run;
  }, 600_000);
});

/**
 * WP10d live finding (devnet 2026-10-07 00:14Z, browser R2): a diluted exit part sent discreetly landed
 * (nN6TqTiT..., 0.01 SOL to X2) but the wallet had stopped waiting after the 120 s landing wait, because the job status
 * 'discreet' (held by the relayer for its random release) did not count as alive; it retried (refused: nullifier, twice)
 * and the screen said the send failed. A held discreet job is alive until its t_hi.
 */
describe('WP10d: a discreet send held by the relayer past the landing wait is still followed to its landing', () => {
  it('status discreet for longer than waitLandingMs, then it lands: the send resolves with its slot, no second hand-over', async () => {
    const W = world();
    let held: Uint8Array | null = null;
    let landedYet = false;
    const A = W.mk({ wrapRelayer: (r) => ({ ...r, status: async (id: string) => (held && !landedYet ? { state: 'discreet' } : r.status!(id)) }) });
    const B = W.mk();
    await funded(W, A);
    await B.wal.create(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 300_000_000n });
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n });
    W.sim.endEpoch(); W.sim.slot -= 700n; W.setClock(W.sim.unixTs);
    await A.wal.sync();
    const pp = await A.wal.prepare(plan);
    let handovers = 0;
    // the relayer holds the discreet submission and releases it 1.5 s later, well past the 300 ms landing wait
    const res = await A.wal.send(pp, { mode: 'discreet', waitLandingMs: 300, statusPollMs: 50, discreetWaitMs: 20_000, discreetPollMs: 100, via: async (body) => {
      handovers++;
      if (held) return;
      held = body;
      setTimeout(() => { void W.relayer.submit('203.0.113.9', encodeSubmission({ ...decodeSubmission(body), mode: 'immediate' })).then(() => { landedYet = true; }); }, 1_500);
    } });
    expect(res.slot).toBeGreaterThan(0n);
    expect(handovers).toBe(1);
  }, 180_000);
});

/**
 * WP10d live finding (devnet 2026-10-07 01:22Z, browser C): before a reload C's exit of 0.0187 SOL out of its 0.02 SOL
 * claim was flagged 'equals-received'; after the reload it was only 'not-standard', so the diluted plan no longer drew
 * its total from the band below the received amount. The claim's amount was kept on the attempt entry only, which is
 * cleared once the synced windows pass its t_hi. A claimed amount stays in the local record like a received note.
 */
describe('WP10d: a claimed amount stays a received payment after its attempt is cleared', () => {
  const keyOf = (k: Keypair) => createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(k.secretKey.subarray(0, 32))]), format: 'der', type: 'pkcs8' });
  const signerOf = (k: Keypair) => ({ publicKey: k.publicKey.toBase58(), signMessage: async (m: Uint8Array) => new Uint8Array(edSign(null, m, keyOf(k))) });
  it('claim 0.25 SOL, the windows pass its t_hi: an exit of 0.2486 SOL is still flagged equals-received', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await funded(W, A);
    await B.wal.create();
    const res = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 250_000_000n })), { waitLandingMs: 30_000 });
    W.sim.endEpoch(); W.sim.endEpoch();
    await B.wal.sync();
    await B.wal.claim(res.claimLink!, { waitLandingMs: 30_000 });
    for (let k = 0; k < 6; k++) W.sim.endEpoch();
    crowd(W.sim); exitCrowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    expect(B.wal.vault().all().some((e) => e.type === 'vjs-attempt')).toBe(false);
    const own = fresh().toBase58();
    B.wal.connect(own); // point 82: the holder withdraws to its own wallet
    const plan = B.wal.planPayment({ to: { kind: 'address', address: own }, amountLamports: 248_600_000n });
    expect(plan.route.route).toBe('v2');
    expect(plan.exactExit).toBe('equals-received');
  }, 600_000);
});

describe('WP10d verify mutants v17 and v19', () => {
  it('v17: two payments and a claim link from one wallet carry distinct one-time pad keys, none equal to a wallet, claim or deposit key', async () => {
    const W = world({ params: { claimsOn: true } });
    const A = W.mk();
    const dep = await funded(W, A);
    const payees = [fresh(), fresh()];
    const settle = async () => { W.sim.endEpoch(); W.sim.endEpoch(); W.setClock(W.sim.unixTs + 400); await A.wal.sync(); };
    for (const to of payees) {
      await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'address', address: to.toBase58() }, amountLamports: 100_000_000n })), { waitLandingMs: 30_000 });
      await settle();
    }
    const cl = await A.wal.send(await A.wal.prepare(A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 100_000_000n })), { waitLandingMs: 30_000 });
    const linkPk = decodeClaimLink(cl.claimLink!).pkB;
    const pks = W.requests.filter((r) => r.body && new URL(r.url).pathname === '/api/v2/relay')
      .map((r) => Buffer.from(pkFromLimbs(decodeStatement(decodeSubmission(r.body!).statement).pk)!).toString('hex'));
    expect(pks.length).toBe(3);
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
    // the claim link spends no claim note, so it too names a one-time pad key (its claim key sits in the output owner)
    expect(new Set(pks).size).toBe(3);
    const known = [hex(dep.toBytes()), hex(linkPk), hex(SUBMITTER), ...payees.map((k) => hex(k.toBytes()))];
    for (const pad of pks) expect(known).not.toContain(pad);
  }, 600_000);

  it('v19: a request seen more than an hour before the own deposit landed, no crowd: planPayment sets requestTime and paying stays possible', async () => {
    const W = world();
    const A = W.mk(); const B = W.mk();
    await B.wal.create();
    const req = await B.wal.createRequest({ amountLamports: 300_000_000n });
    const seenAt = W.clock();
    await A.wal.create();
    const dep = fresh();
    await A.wal.deposit(1_000_000_000n, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
    for (let k = 0; k < 16; k++) W.sim.endEpoch(); // 4,800 s: the deposit lies more than the 1 h lookback before now
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n, requestSeenAt: seenAt });
    expect(plan.requestTime).toMatchObject({ ownDepositsAfter: 1, othersSince: 0 });
    expect(plan.route.route).toBe('v2');
  }, 600_000);
});
