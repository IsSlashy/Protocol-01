/**
 * The subscription lane's VJS through the wallet core (sendEnvelopeVjs), our relayer and mirror behind their HTTP
 * handlers, the real v2 prover and verifier, an in-process pool: a subscriber creates two envelopes, takes one back
 * before its due slot, and the merchant's own wallet draws the other from its due slot. A draw before the due slot
 * and a take-back after it are refused by the builder (outside the relation).
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { freshNoteSecrets, type OwnNote } from '../src/notes.js';
import { h } from './fixture.js';
import { subsWorld as world } from './subsWorld.js';

describe('subscription envelopes through the wallet core', () => {
  it('create two, take one back before t_due, the merchant draws the other from t_due; the wrong side or time is refused', async () => {
    const W = world();
    const S = W.mk(); const M = W.mk();
    await S.create(); await M.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await S.deposit(100_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); W.sim.endEpoch();
    await S.sync(); await M.sync();
    const price = 5_000_000n;
    const mkTerms = (tDue: bigint) => {
      const bS = freshNoteSecrets(platformCsprng).beta; const bM = freshNoteSecrets(platformCsprng).beta;
      const oS = S.ownerDigest(0n, bS); const oM = M.ownerDigest(0n, bM);
      const { psi, r } = freshNoteSecrets(platformCsprng);
      return { bS, bM, oS, oM, tDue, psi, r, o: h.envOwner(oS, oM, tDue) };
    };
    const far = mkTerms(W.sim.slot + 20_000n);
    const near = mkTerms(W.sim.slot + 3_000n);
    const c1 = await S.sendEnvelopeVjs({ kind: 'create', o: far.o, psi: far.psi, r: far.r, price }, { waitLandingMs: 60_000 });
    W.sim.endEpoch();
    await S.sync();
    const c2 = await S.sendEnvelopeVjs({ kind: 'create', o: near.o, psi: near.psi, r: near.r, price }, { waitLandingMs: 60_000 });
    W.sim.endEpoch();
    await S.sync(); await M.sync();
    expect(S.landingOf(c1.cm[0])).not.toBeNull();
    const env = (t: typeof far, c: typeof c1, who: 'sub' | 'svc'): OwnNote => ({
      id: `env:${S.landingOf(c.cm[0])!.idx}`, v: price, a: 0n, kind: 0, okind: 2, d: 0n, beta: who === 'sub' ? t.bS : t.bM, rho: c.nf1, psi: t.psi, r: t.r, s: t.r,
      cm: c.cm[0], idx: S.landingOf(c.cm[0])!.idx, g: c.g, era: c.era, state: 'ready', env: { oS: t.oS, oM: t.oM, tDue: t.tDue },
    });
    // the merchant before t_due: outside the relation, nothing is sent
    await expect(M.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, c2, 'svc')] })).rejects.toThrow(/relation/);
    const before = S.balance().v2.lamports;
    await S.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(far, c1, 'sub')] }, { waitLandingMs: 60_000 });
    W.sim.endEpoch();
    await S.sync();
    expect(S.balance().v2.lamports).toBe(before + price - 650_000n);
    while (W.sim.slot < near.tDue + 750n) W.sim.endEpoch();
    await S.sync(); await M.sync();
    // the subscriber from t_due: outside the relation
    await expect(S.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, c2, 'sub')] })).rejects.toThrow(/relation/);
    await M.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, c2, 'svc')] }, { waitLandingMs: 60_000 });
    W.sim.endEpoch();
    await M.sync();
    expect(M.balance().v2.lamports).toBe(price - 650_000n);
  }, 1_800_000);
});
