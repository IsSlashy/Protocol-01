/**
 * WP10e (founder points 63 to 65, 2026-10-07):
 * - point 63: a claim link is a bearer link. The payer's wallet draws a one-time Ed25519 key, the link carries it, the
 *   redemption is signed with it, so no key of the payee ever reaches the chain. Whoever holds the link can redeem it.
 *   The payer still sees the redemption moment (WP10d r65, inherent): asserted here, not hidden.
 * - point 64: no privacy setting. The guard threshold, its window, the request-time threshold, the exit spread and the
 *   exit mode are constants of the core: a caller passing its own values changes nothing.
 * - point 65: the diluted exit spread is 2 h.
 */
import { describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { decodeClaimLink, encodeClaimLink, newLinkKey } from '../src/claim.js';
import { platformCsprng, type Csprng } from '../src/rng.js';
import { EXIT_SPREAD_SECONDS, requestTimeCheck } from '../src/linkChecks.js';
import { decodeSubmission } from '../src/relayer/submission.js';
import { decodeStatement, pkFromLimbs, PlanError } from '../src/vjs.js';
import { DEFAULT_POOL_PARAMS, GUARD_THRESHOLD, PROFILE_V48 } from '../src/constants.js';
import { w } from './fixture.js';
import { base64url, fromBase64url } from '../src/notes.js';
import { toHex } from '../src/felt.js';
import { crowd, exitCrowd, fresh, SUBMITTER, world } from './world.js';

type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;

const b = (n: number, fill: number) => new Uint8Array(n).fill(fill);

describe('WP10e point 63: the claim link carries a one-time key', () => {
  it('a link encodes the key itself (format 2); its public key is derived from it; a format-1 link (bound to a wallet) is refused', () => {
    const key = ed25519.utils.randomSecretKey();
    const text = encodeClaimLink({ v: 5n, psi: b(64, 1), r: b(64, 2), oRef: b(32, 3), tExp: 9n, key, cm: b(32, 4), rho: b(32, 5) });
    const raw = fromBase64url(text.slice(11));
    expect(raw[0]).toBe(2);
    const l = decodeClaimLink(text);
    expect(toHex(l.key!)).toBe(toHex(key));
    expect(toHex(l.pkB)).toBe(toHex(ed25519.getPublicKey(key)));
    const v1 = raw.slice(); v1[0] = 1;
    expect(() => decodeClaimLink(`styx-claim:${base64url(v1)}`)).toThrow(/older link/);
  });

  it('an unknown format byte is refused; a link whose pkB is not the key\'s public key is never encoded', () => {
    const key = ed25519.utils.randomSecretKey();
    const raw = fromBase64url(encodeClaimLink({ v: 5n, psi: b(64, 1), r: b(64, 2), oRef: b(32, 3), tExp: 9n, key, cm: b(32, 4), rho: b(32, 5) }).slice(11));
    for (const f of [0, 3, 4, 255]) {
      const x = raw.slice(); x[0] = f;
      expect(() => decodeClaimLink(`styx-claim:${base64url(x)}`)).toThrow(/claim link/);
    }
    const other = ed25519.getPublicKey(ed25519.utils.randomSecretKey());
    expect(() => encodeClaimLink({ v: 5n, psi: b(64, 1), r: b(64, 2), oRef: b(32, 3), tExp: 9n, key, pkB: other, cm: b(32, 4), rho: b(32, 5) })).toThrow(/claim link key/);
    expect(() => encodeClaimLink({ v: 5n, psi: b(64, 1), r: b(64, 2), oRef: b(32, 3), tExp: 9n, key, pkB: ed25519.getPublicKey(key), cm: b(32, 4), rho: b(32, 5) })).not.toThrow();
  });

  it('newLinkKey: the key is the 32 bytes the generator gives, a new key for each draw', () => {
    const draws: Uint8Array[] = [];
    const gen = (n: number) => { const x = ed25519.utils.randomSecretKey().slice(0, n); draws.push(x); return x; };
    const k1 = newLinkKey(gen); const k2 = newLinkKey(gen);
    expect(toHex(k1.key)).toBe(toHex(draws[0]));
    expect(toHex(k2.key)).toBe(toHex(draws[1]));
    expect(toHex(k1.key)).not.toBe(toHex(k2.key));
    expect(toHex(k1.pkB)).not.toBe(toHex(k2.pkB));
    expect(toHex(k1.pkB)).toBe(toHex(ed25519.getPublicKey(k1.key)));
    // two fixed generators give two different keys: the key follows the generator, nothing in newLinkKey fixes it
    expect(toHex(newLinkKey((n) => b(n, 7)).key)).toBe(toHex(b(32, 7)));
    expect(toHex(newLinkKey((n) => b(n, 7)).pkB)).not.toBe(toHex(newLinkKey((n) => b(n, 8)).pkB));
  });
});

describe('WP10e point 64: privacy values are constants of the core', () => {
  it('requestTimeCheck uses GUARD_THRESHOLD whatever threshold a caller passes', () => {
    const p = DEFAULT_POOL_PARAMS;
    const own = [{ address: 'me', door: 1_000_000_000n, time: 9_500, g: 0 }];
    const w = requestTimeCheck({ now: 10_000, amount: 50_000_000n, params: p, ownAddresses: ['me'], requestSeenAt: 9_000, ownDeposits: own, poolDeposits: own, threshold: 1 } as unknown as Parameters<typeof requestTimeCheck>[0]);
    expect(w).toEqual({ ownDepositsAfter: 1, othersSince: 0, threshold: GUARD_THRESHOLD });
  });
});

describe('WP10e point 65: the diluted exit window', () => {
  it('EXIT_SPREAD_SECONDS is 2 h', () => {
    expect(EXIT_SPREAD_SECONDS).toBe(2 * 3_600);
  });
});

async function funded(W: W, A: M) {
  await A.wal.create();
  const dep = fresh();
  await A.wal.deposit(1_000_000_000n, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
  W.sim.endEpoch(); crowd(W.sim, 25, 500_000_000n); W.sim.endEpoch(); W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
  return dep;
}

describe('WP10e point 63: bearer claim links end to end (real proofs, simulated pool)', () => {
  it('the payer names no payee key; the holder redeems with the link alone; the chain sees only the link key; a second holder then fails; a tampered key is refused before any hand-over; the payer still sees the moment', async () => {
    const W = world({ params: { claimsOn: true } });
    const A = W.mk(); const B = W.mk(); const C = W.mk();
    const dep = await funded(W, A);
    await B.wal.create(); await C.wal.create();
    const plan = A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 250_000_000n });
    expect(plan.guard.verdict).toBe('send');
    const res = await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    const link = decodeClaimLink(res.claimLink!);
    const linkPk = toHex(ed25519.getPublicKey(link.key!));
    // the payer can show the link again: its key is kept in the payer's encrypted vault with the refund opening
    expect(A.wal.vault().all().some((e) => e.type === 'claim-refund' && e.data.linkKey === toHex(link.key!))).toBe(true);
    W.sim.endEpoch(); W.sim.endEpoch();
    await B.wal.sync(); await C.wal.sync();
    // a tampered key (same link, another key): refused by the wallet, nothing reaches the relayer
    const raw = fromBase64url(res.claimLink!.slice(11));
    raw.set(ed25519.utils.randomSecretKey(), 1 + 8 + 64 + 64 + 32 + 8);
    const before = W.requests.filter((r) => r.body && r.url.includes('/api/v2/relay')).length;
    await expect(B.wal.claim(`styx-claim:${base64url(raw)}`, { waitLandingMs: 500 })).rejects.toBeInstanceOf(PlanError);
    expect(W.requests.filter((r) => r.body && r.url.includes('/api/v2/relay')).length).toBe(before);
    // the payer's view (WP10d r65, inherent): it can compute the claim note's nullifier from its own link
    const landedBefore = W.sim.landed.length;
    const got = await B.wal.claim(res.claimLink!, { waitLandingMs: 30_000 });
    expect(W.sim.landed.length).toBe(landedBefore + 1);
    const relays = W.requests.filter((r) => r.body && r.url.includes('/api/v2/relay'));
    const sub = decodeSubmission(relays[relays.length - 1].body!);
    const st = decodeStatement(sub.statement);
    // on chain the redemption names the link's one-time key and nothing of B: B has no Solana key in this flow at all
    expect(toHex(pkFromLimbs(st.pk)!)).toBe(linkPk);
    expect(linkPk).not.toBe(toHex(dep.toBytes()));
    expect(sub.claimSig).toBeDefined();
    expect(ed25519.verify(sub.claimSig!, w.vjs_digest(sub.proof, sub.statement, W.sim.deployment, SUBMITTER, PROFILE_V48), ed25519.getPublicKey(link.key!))).toBe(true);
    expect(B.events.some((e) => e.kind === 'signatureGiven')).toBe(false);
    // the payer sees the redemption moment: the claim's nullifier is computable from the link and the landing data
    expect(W.sim.landed[W.sim.landed.length - 1].nf1).toBeDefined();
    // a second holder of the same link gets nothing: the note is spent
    W.sim.endEpoch();
    await C.wal.sync();
    const n = W.sim.landed.length;
    await expect(C.wal.claim(res.claimLink!, { waitLandingMs: 500 })).rejects.toThrow();
    expect(W.sim.landed.length).toBe(n);
    W.sim.endEpoch();
    await B.wal.sync();
    expect(B.wal.notes().some((x) => x.v === 250_000_000n - 650_000n && toHex(x.cm!) === toHex(got.cm[0]))).toBe(true);
    // the payer's list says claimed; it never names a wallet of the payee
    await A.wal.sync();
    expect(A.wal.claimRefunds()[0]).toMatchObject({ claimed: true, refunded: false });
  }, 900_000);

  it('each link gets a fresh key from the wallet\'s own generator: two links from one wallet, and links from two wallets, never share a key or a pkB', async () => {
    const W = world({ params: { claimsOn: true } });
    // an injected generator: every 32-byte draw of wallet A is recorded, so the test sees where A's link keys come from
    const drawn = new Set<string>();
    const rec: Csprng = { fill(out: Uint8Array) { platformCsprng.fill(out); if (out.length === 32) drawn.add(toHex(out)); } };
    const A = W.mk({ rng: rec }); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    for (const M of [A, A, B]) {
      const dep = fresh();
      await M.wal.deposit(1_000_000_000n, { address: dep.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(dep.toBytes(), door, x) });
    }
    W.sim.endEpoch(); crowd(W.sim, 25, 500_000_000n); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    const links: ReturnType<typeof decodeClaimLink>[] = [];
    for (const M of [A, A, B]) {
      const plan = M.wal.planPayment({ to: { kind: 'claim' }, amountLamports: 100_000_000n });
      expect(plan.guard.verdict).toBe('send');
      const res = await M.wal.send(await M.wal.prepare(plan), { waitLandingMs: 30_000 });
      links.push(decodeClaimLink(res.claimLink!));
    }
    const keys = links.map((l) => toHex(l.key!));
    const pks = links.map((l) => toHex(l.pkB));
    expect(new Set(keys).size).toBe(3);
    expect(new Set(pks).size).toBe(3);
    // A's two keys are draws of A's own generator; B's key is not one of them
    expect(drawn.has(keys[0])).toBe(true);
    expect(drawn.has(keys[1])).toBe(true);
    expect(drawn.has(keys[2])).toBe(false);
  }, 900_000);

  it('exitDiluted takes no span and no mode from its caller (point 64): the first part is drawn in EXIT_SPREAD_SECONDS and each part is discreet', async () => {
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
    for (let k = 0; k < 12; k++) {
      const t = W.clock();
      const e = await B.wal.exitDiluted({ address: fresh().toBase58(), amountLamports: 369_300_000n, spreadSeconds: 0, mode: 'immediate', onSchedule: (at: number[]) => { firsts.push(at[0] - t); throw new Error('stop'); } } as unknown as Parameters<M['wal']['exitDiluted']>[0]).catch((x) => x);
      expect(String(e)).toMatch(/stop/);
    }
    for (const d of firsts) expect(d >= 0 && d <= EXIT_SPREAD_SECONDS).toBe(true);
    // twelve draws of a 7,200 s span all at 0 (a caller span of 0 obeyed): chance 7,200^-12
    expect(firsts.filter((d) => d > 0).length).toBeGreaterThan(0);
    // the part goes out discreet even when the caller asks for immediate: jump the clock to the drawn moment
    W.sim.endEpoch(); W.sim.slot -= 700n; W.setClock(W.sim.unixTs);
    await B.wal.sync();
    const before = W.requests.length;
    const run = B.wal.exitDiluted({ address: fresh().toBase58(), amountLamports: 369_300_000n, mode: 'immediate', onSchedule: (at: number[]) => W.setClock(at[0]), waitLandingMs: 2_000, discreetWaitMs: 2_000, discreetPollMs: 100, queueWaitMs: 2_000 } as unknown as Parameters<M['wal']['exitDiluted']>[0]).catch((e) => e);
    for (let i = 0; i < 600 && !W.requests.slice(before).some((r) => r.body && r.url.includes('/api/v2/relay')); i++) await new Promise((r) => setTimeout(r, 100));
    const first = W.requests.slice(before).find((r) => r.body && r.url.includes('/api/v2/relay'));
    if (!first) throw new Error(`no hand-over: ${String(await run)}`);
    expect(decodeSubmission(first.body!).mode).toBe('discreet');
    await run;
  }, 600_000);
});
