/**
 * privacy-2026-11 fix 10: the link minimum. A link payment's claim (and the payer's take-back) is a merge of the one
 * claim note: F is paid and v - F is kept only from V_min (SD 9). The core refuses a link below linkMinimum, and a
 * claim or take-back that would credit nothing, before anything is proved or sent.
 */
import { describe, expect, it } from 'vitest';
import { ed25519 } from '@noble/curves/ed25519.js';
import { DEFAULT_POOL_PARAMS as P, EXIT_GRID } from '../src/constants.js';
import { LAUNCH_FLOORS, linkMinimum, mergeCredit } from '../src/linkFloor.js';
import { planVjs, PlanError } from '../src/vjs.js';
import { encodeClaimLink } from '../src/claim.js';
import { freshNoteSecrets } from '../src/notes.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import type { OwnNote } from '../src/notes.js';
import { world } from './world.js';

const felt = () => randomBytes(platformCsprng, 32).map((b, k) => (k % 8 === 7 ? b & 0x3f : b));
const note = (v: bigint): OwnNote => ({ v, state: 'ready', g: 0n, era: 0n, idx: 7, cm: felt() }) as unknown as OwnNote;
const codeOf = (f: () => unknown): string | null => {
  try {
    f();
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? 'no-code';
  }
};
async function codeOfAsync(f: () => Promise<unknown>): Promise<string | null> {
  try {
    await f();
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? `no-code: ${(e as Error).message}`;
  }
}

describe('privacy-2026-11 fix 10: the link minimum', () => {
  it('at launch: 2,900,000 lamports (V_min + F, on the exit grid); the claim of it credits V_min', () => {
    expect(linkMinimum(P)).toBe(2_900_000n);
    expect(linkMinimum(LAUNCH_FLOORS)).toBe(2_900_000n);
    expect(linkMinimum(P) % EXIT_GRID).toBe(0n);
    expect(mergeCredit(2_900_000n, P)).toBe(P.V_min);
    expect(mergeCredit(2_899_999n, P)).toBe(0n);
    expect(mergeCredit(P.V_min, P)).toBe(0n);
    expect(mergeCredit(P.F, P)).toBe(0n);
    expect(mergeCredit(P.F - 1n, P)).toBe(0n);
    expect(mergeCredit(250_000_000n, P)).toBe(250_000_000n - P.F);
  });

  it('mergeCredit is what planVjs keeps of a one-note merge, around the floor and away from it', () => {
    const vs = [P.F, P.F + 1n, P.V_min, P.V_min + P.F - 1n, P.V_min + P.F, P.V_min + P.F + 1n, 3_000_000n, 250_000_000n];
    for (let v = P.F; v < 4_000_000n; v += 50_000n) vs.push(v);
    for (const v of vs) {
      const plan = planVjs([note(v)], { kind: 'merge' }, P, 'm');
      expect(plan.change, String(v)).toBe(mergeCredit(v, P));
      // nothing credited: all of v - F is abandoned to the vault (delta)
      if (mergeCredit(v, P) === 0n) expect(plan.delta, String(v)).toBe(v - P.F);
    }
    // under F the merge cannot even pay its fee
    expect(codeOf(() => planVjs([note(P.F - 1n)], { kind: 'merge' }, P, 'm'))).toBe('insufficient');
  });

  it('the credit of a link at the floor can leave alone as one exit of V_exit', () => {
    const credited = mergeCredit(linkMinimum(P), P);
    const plan = planVjs([note(credited)], { kind: 'exit', recipient: new Uint8Array(32).fill(3), amount: P.V_exit }, P, 'x');
    expect(plan.vOut).toBe(P.V_exit);
    expect(plan.delta).toBe(0n);
  });

  it('other parameters: the floor keeps both the V_min and the V_exit + F conditions, rounded up to the grid', () => {
    // V_min below V_exit + F: the exit condition sets it
    expect(linkMinimum({ F: 650_000n, V_min: 1_000_000n, V_exit: 1_600_000n })).toBe(2_900_000n);
    // V_min above: V_min + F, rounded up
    expect(linkMinimum({ F: 650_001n, V_min: 3_000_000n, V_exit: 1_600_000n })).toBe(3_700_000n);
    for (const p of [{ F: 650_001n, V_min: 3_000_000n, V_exit: 1_600_000n }, { F: 123_457n, V_min: 2_000_001n, V_exit: 1_600_000n }]) {
      const m = linkMinimum(p);
      expect(mergeCredit(m, p)).toBeGreaterThanOrEqual(p.V_min);
      expect(mergeCredit(m, p)).toBeGreaterThanOrEqual(p.V_exit + p.F);
      expect(mergeCredit(m - EXIT_GRID, p) === 0n || mergeCredit(m - EXIT_GRID, p) < p.V_exit + p.F).toBe(true);
    }
  });
});

describe('privacy-2026-11 fix 10: the wallet refuses, before any proof', () => {
  it('a link payment under the floor is refused at planPayment; at the floor it is not refused for its amount', async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const err = (() => {
      try {
        A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: linkMinimum(P) - 1n });
        return null;
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(PlanError);
    expect((err as PlanError).code).toBe('link-minimum');
    expect(codeOf(() => A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: P.V_min }))).toBe('link-minimum');
    expect(codeOf(() => A.wal.planPayment({ to: { kind: 'claim' }, amountLamports: linkMinimum(P) }))).not.toBe('link-minimum');
    // a payment to a request is not a link: its floor stays V_min (the payee's note)
    expect(codeOf(() => A.wal.planPayment({ to: { kind: 'address', address: '11111111111111111111111111111112' }, amountLamports: P.V_exit }))).not.toBe('link-minimum');
  });

  it('a link under the floor (made by an older client): its claim is refused before the relayer is asked anything', async () => {
    const W = world();
    const B = W.mk();
    await B.wal.create();
    const key = randomBytes(platformCsprng, 32);
    const link = (v: bigint) => {
      const { psi, r } = freshNoteSecrets(platformCsprng);
      return encodeClaimLink({ v, psi, r, oRef: felt(), tExp: 10_000_000n, key, pkB: ed25519.getPublicKey(key), cm: felt(), rho: felt() });
    };
    const relayBefore = W.requests.filter((r) => r.url.includes('/api/v2/relay')).length;
    expect(await codeOfAsync(() => B.wal.claim(link(2_500_000n), { waitLandingMs: 10 }))).toBe('link-credits-nothing');
    expect(await codeOfAsync(() => B.wal.claim(link(linkMinimum(P) - 1n), { waitLandingMs: 10 }))).toBe('link-credits-nothing');
    expect(W.requests.filter((r) => r.url.includes('/api/v2/relay')).length).toBe(relayBefore);
    // positive control: at the floor the amount is fine, and the claim goes on to look for its note (not landed here)
    expect(await codeOfAsync(() => B.wal.claim(link(linkMinimum(P)), { waitLandingMs: 10 }))).toBe('claim-unlanded');
  });

  it("the payer's take-back of a link under the floor is refused the same way; at the floor it goes on", async () => {
    const W = world();
    const A = W.mk();
    await A.wal.create();
    const entry = (id: string, v: bigint) => ({
      id, type: 'claim-refund' as const, value: v.toString(), clear: { kind: 'never' as const },
      data: { cm: '00'.repeat(32), rho: '00'.repeat(32), v: v.toString(), psi: '00'.repeat(32), r: '00'.repeat(32), betaRef: '00'.repeat(32), oRef: '00'.repeat(32), pkB: '00'.repeat(32), tExp: '1', g: '0', era: '0' },
    });
    await A.wal.vault().writePending([entry('refund:small', 2_500_000n), entry('refund:floor', linkMinimum(P))]);
    expect(await codeOfAsync(() => A.wal.refundClaim('refund:small', { waitLandingMs: 10 }))).toBe('link-credits-nothing');
    // positive control: the floor passes the amount check and stops where a link that never landed stops
    expect(await codeOfAsync(() => A.wal.refundClaim('refund:floor', { waitLandingMs: 10 }))).toBe('claim-unlanded');
  });
});
