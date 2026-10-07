/**
 * The subscription lane's VJS through the wallet core (sendEnvelopeVjs), our relayer and mirror behind their HTTP
 * handlers, the real v2 prover and verifier, an in-process pool (decision 92): a subscriber creates envelopes, takes
 * one back before its due slot, a third wallet (the relayer's) draws one from its due slot to the merchant's static
 * address with the merchant key's signature, and the subscriber takes back from t_due + G an envelope nobody drew.
 * A draw before the due slot, a take-back between t_due and t_due + G, and a draw signed by another key are refused.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { freshNoteSecrets, type OwnNote } from '../src/notes.js';
import { ENVELOPE_GRACE_SLOTS } from '../src/constants.js';
import { pkLimbs } from '../src/vjs.js';
import { h } from './fixture.js';
import { subsWorld as world } from './subsWorld.js';

describe('subscription envelopes through the wallet core', () => {
  it('create, take back before t_due, a relayer-triggered draw signed by the merchant, a grace take-back; refusals', async () => {
    const W = world();
    W.sim.slot += ENVELOPE_GRACE_SLOTS + 100_000n; // room for an envelope already past its grace
    const S = W.mk(); const R = W.mk(); const M = W.mk();
    await S.create(); await R.create(); await M.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await S.deposit(100_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); W.sim.endEpoch();
    await S.sync(); await R.sync(); await M.sync();
    const price = 5_000_000n;
    const kM = ed25519.utils.randomSecretKey();
    const pkM = ed25519.getPublicKey(kM);
    const merchantSign = async (d: Uint8Array) => ed25519.sign(d, kM);
    const to = { kind: 'static' as const, text: (await M.staticAddress()).text };
    const mkTerms = (tDue: bigint) => {
      const bS = freshNoteSecrets(platformCsprng).beta;
      const oS = S.ownerDigest(0n, bS);
      const { psi, r } = freshNoteSecrets(platformCsprng);
      return { bS, oS, tDue, psi, r, o: h.envOwner(oS, pkLimbs(pkM), tDue) };
    };
    const create = async (t: ReturnType<typeof mkTerms>) => {
      const c = await S.sendEnvelopeVjs({ kind: 'create', o: t.o, psi: t.psi, r: t.r, price }, { waitLandingMs: 60_000 });
      W.sim.endEpoch();
      await S.sync(); await R.sync();
      return c;
    };
    const far = mkTerms(W.sim.slot + 20_000n);
    const near = mkTerms(W.sim.slot + 3_000n);
    const old = mkTerms(W.sim.slot - ENVELOPE_GRACE_SLOTS - 10_000n); // past its grace already
    const c1 = await create(far);
    const c2 = await create(near);
    const c3 = await create(old);
    const env = (t: typeof far, c: typeof c1, who: 'sub' | 'other'): OwnNote => ({
      id: `env:${S.landingOf(c.cm[0])!.idx}`, v: price, a: 0n, kind: 0, okind: 2, d: 0n, beta: who === 'sub' ? t.bS : freshNoteSecrets(platformCsprng).beta,
      rho: c.nf1, psi: t.psi, r: t.r, s: t.r, cm: c.cm[0], idx: S.landingOf(c.cm[0])!.idx, g: c.g, era: c.era, state: 'ready', env: { oS: t.oS, pkM, tDue: t.tDue },
    });
    // the draw before t_due: outside the relation, nothing is sent
    await expect(R.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, c2, 'other')], sign: merchantSign, to })).rejects.toThrow(/relation/);
    // a draw needs the merchant's address and signature
    await expect(R.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, c2, 'other')] })).rejects.toThrow(/signature/);
    const before = S.balance().v2.lamports;
    await S.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(far, c1, 'sub')] }, { waitLandingMs: 60_000 });
    W.sim.endEpoch();
    await S.sync();
    expect(S.balance().v2.lamports).toBe(before + price - 650_000n);
    while (W.sim.slot < near.tDue + 750n) W.sim.endEpoch();
    await S.sync(); await R.sync(); await M.sync();
    // the subscriber between t_due and t_due + G: outside the relation
    await expect(S.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, c2, 'sub')] })).rejects.toThrow(/relation/);
    // a draw signed by another key: our relayer refuses it before the chain (and the program would)
    const other = ed25519.utils.randomSecretKey();
    await expect(R.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, c2, 'other')], sign: async (d) => ed25519.sign(d, other), to }, { waitLandingMs: 5_000 })).rejects.toThrow();
    // the relayer's wallet draws with the merchant's signature; the merchant's static address receives P - F
    await R.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(near, c2, 'other')], sign: merchantSign, to }, { waitLandingMs: 60_000 });
    W.sim.endEpoch();
    await M.sync(); await R.sync();
    expect(M.balance().v2.lamports).toBe(price - 650_000n);
    expect(R.balance().v2.lamports).toBe(0n);
    // the grace take-back of an envelope nobody drew; then a draw of it can no longer land (one nullifier)
    const sBefore = S.balance().v2.lamports;
    await S.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(old, c3, 'sub')] }, { waitLandingMs: 60_000 });
    W.sim.endEpoch();
    await S.sync(); await R.sync();
    expect(S.balance().v2.lamports).toBe(sBefore + price - 650_000n);
    await expect(R.sendEnvelopeVjs({ kind: 'spend', envelopes: [env(old, c3, 'other')], sign: merchantSign, to }, { waitLandingMs: 5_000 })).rejects.toThrow();
  }, 1_800_000);
});
