/**
 * Monthly envelopes (decision 92): creation, the subscriber's take-back before t_due, the draw from t_due by a wallet
 * that holds no key of the envelope (PK = the merchant's key), the subscriber's take-back from t_due + G (real proofs).
 */
import { describe, expect, it } from 'vitest';
import { buildDraw, buildEnvelopeCreation, buildTakeBack } from '../src/envelope.js';
import { encodeStatement } from '../src/vjs.js';
import { freshNoteSecrets, type OwnNote } from '../src/notes.js';
import { LocalTree } from '../src/hashes.js';
import { concat } from '../src/felt.js';
import { ENVELOPE_GRACE_SLOTS, PROFILE_V48 } from '../src/constants.js';
import { pkLimbs } from '../src/vjs.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { platformCsprng } from '../src/rng.js';
import { builder, h, makeTree, makeWallet, rootCtx, w, tick } from './fixture.js';

describe('monthly envelopes (okind 2)', () => {
  it('creation proves; take-back before t_due and draw from t_due prove and verify; the wrong side or the wrong time is refused', async () => {
    const sub = makeWallet(); const svc = makeWallet();
    const { tree, notes } = makeTree(sub, [1_000_000_000n]);
    const sCtx = builder(sub); const mCtx = builder(svc);
    const bS = freshNoteSecrets(platformCsprng).beta;
    const oS = h.owner(sub.nk, 0n, bS);
    const pkM = ed25519.getPublicKey(ed25519.utils.randomSecretKey());
    const price = 50_000_000n; const tDue = 5_000n;
    const { psi, r } = freshNoteSecrets(platformCsprng);
    const cr = await buildEnvelopeCreation(sCtx, notes, { oS, pkM, tDue, price, psi, r }, rootCtx(tree), 'env-create');
    await tick();
    const proof = w.vjs_prove(cr.witness, encodeStatement(cr.statement), sCtx.deployment, sCtx.submitter, PROFILE_V48);
    expect(w.vjs_verify(proof, encodeStatement(cr.statement), sCtx.deployment, sCtx.submitter, PROFILE_V48)).toBe(true);
    // the envelope lands as output 0 of that VJS
    const t2 = new LocalTree(h);
    for (let i = 0; i < tree.size; i++) t2.append(tree.leafAt(i)!);
    const idx = t2.append(cr.statement.cm1);
    const env = (who: 'sub' | 'svc'): OwnNote => ({
      id: 'env', v: price, a: 0n, kind: 0, okind: 2, d: 0n, beta: who === 'sub' ? bS : freshNoteSecrets(platformCsprng).beta, rho: cr.statement.nf1, psi, r, s: r,
      cm: cr.statement.cm1, idx, g: 0n, era: 0n, state: 'ready', env: { oS, pkM, tDue },
    });
    const before = { ...rootCtx(t2), tLo: 3_000n, tHi: 4_500n };
    const after = { ...rootCtx(t2), tLo: 5_000n, tHi: 6_500n };
    const tb = await buildTakeBack(sCtx, env('sub'), before, 'tb');
    const dr = await buildDraw(mCtx, env('svc'), after, 'draw');
    for (const [at, ctx] of [[tb, sCtx], [dr, mCtx]] as const) {
      const pub = encodeStatement(at.statement);
      await tick();
      const p = w.vjs_prove(at.witness, pub, ctx.deployment, ctx.submitter, PROFILE_V48);
      expect(w.vjs_verify(p, pub, ctx.deployment, ctx.submitter, PROFILE_V48)).toBe(true);
    }
    // the draw names the merchant's key as PK (its signature is the program's check)
    expect(Buffer.from(dr.statement.pk).equals(Buffer.from(pkLimbs(pkM)))).toBe(true);
    // both spends reveal the same nullifier (S_264 of the leaf): only one of them can land
    expect(Buffer.from(tb.statement.nf1).equals(Buffer.from(dr.statement.nf1))).toBe(true);
    // the draw before t_due, the subscriber between t_due and t_due + G: outside the relation
    await expect(buildDraw(mCtx, env('svc'), before, 'draw-early')).rejects.toThrow(/relation/);
    await expect(buildTakeBack(sCtx, env('sub'), after, 'tb-late')).rejects.toThrow(/relation/);
    const lastSlotBeforeGrace = { ...rootCtx(t2), tLo: tDue + ENVELOPE_GRACE_SLOTS - 1n, tHi: tDue + ENVELOPE_GRACE_SLOTS + 1_499n };
    await expect(buildTakeBack(sCtx, env('sub'), lastSlotBeforeGrace, 'tb-grace-early')).rejects.toThrow(/relation/);
    // from t_due + G the subscriber takes back what nobody drew (rb 2), with the same nullifier
    const grace = { ...rootCtx(t2), tLo: tDue + ENVELOPE_GRACE_SLOTS, tHi: tDue + ENVELOPE_GRACE_SLOTS + 1_500n };
    const gt = await buildTakeBack(sCtx, env('sub'), grace, 'tb-grace');
    await tick();
    const gp = w.vjs_prove(gt.witness, encodeStatement(gt.statement), sCtx.deployment, sCtx.submitter, PROFILE_V48);
    expect(w.vjs_verify(gp, encodeStatement(gt.statement), sCtx.deployment, sCtx.submitter, PROFILE_V48)).toBe(true);
    expect(Buffer.from(gt.statement.nf1).equals(Buffer.from(dr.statement.nf1))).toBe(true);
    expect(concat(oS).length).toBe(32);
  }, 900_000);
});
