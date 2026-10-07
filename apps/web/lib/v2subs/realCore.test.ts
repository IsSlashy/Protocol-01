/**
 * The subscription lane's VJS specs (pay-core subs-v2) through realSubsCore over the real client core, our relayer
 * and mirror behind their HTTP handlers, the real v2 prover and verifier and an in-process pool: the TS Poseidon2
 * twin's envelope commitment and nullifier equal the core's, a take-back lands before t_due, and the merchant's own
 * core draws a second envelope from t_due. The sync feed reports both landings and nullifiers.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import {
  buildCreation, buildDraw, buildTakeBack, envelopeCm, envelopeNf, envelopeOwner, freshEnvSecrets, type EnvelopeOpening,
} from '@protocol-01/pay-core/subs-v2';
import { platformCsprng, randomBytes } from '../../../../packages/pool-core/src/rng';
import { subsWorld } from '../../../../packages/pool-core/test/subsWorld';
import { realSubsCore } from '@/lib/v2subs/realCore';
import type { SyncBatch } from '@/lib/v2subs/coreAdapter';

describe('realSubsCore: the lane on the real client core', () => {
  it('creation, take-back and draw: the twin matches the core, the windows hold, the feed reports', async () => {
    const W = subsWorld();
    const S = W.mk(); const M = W.mk();
    await S.create(); await M.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await S.deposit(100_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); W.sim.endEpoch();
    await S.sync(); await M.sync();
    // the landing shows once its epoch completes: the sim ends one at each poll of the adapter
    const opts = { clock: async () => W.sim.slot, pollMs: 1, landingWaitMs: 60_000 };
    const tick = (wal: typeof S) => ({ ...wal, sync: async () => { W.sim.endEpoch(); return wal.sync(); } });
    const cS = realSubsCore(tick(S) as typeof S, opts);
    const cM = realSubsCore(tick(M) as typeof M, opts);
    const feed: SyncBatch[] = [];
    cS.onSync((b) => feed.push(b));
    const pool = await cS.pool();
    const P = 5_000_000n;

    const open = async (tDue: number) => {
      const s = freshEnvSecrets(); const m = freshEnvSecrets();
      const note = (await cS.matureNotes())[0];
      const opening: EnvelopeOpening = {
        run: 0, m: 0, P, tDue, oS: cS.ownerDigest(s.d_S, s.beta_S), oM: cM.ownerDigest(m.d_S, m.beta_S), psi: s.psi, r: s.r, rho: await cS.nullifierOf(note.id), a: pool.a,
      };
      const spec = buildCreation({ envelope: { kind: 'envelope', okind: 2, v: P, o: envelopeOwner(opening), psi: s.psi, r: s.r }, inputs: [{ kind: 'own', noteId: note.id, v: note.v, tree: note.g }], F: pool.F, V_min: pool.V_min });
      const res = await cS.sendVjs(spec);
      expect(res.cm[0]).toBe(envelopeCm(opening)); // the TS twin equals the core's leaf
      return { s, m, opening, res };
    };
    const far = await open(Number(W.sim.slot) + 30_000);
    const near = await open(Number(W.sim.slot) + 3_000);
    expect(feed.some((b) => b.landed.some((l) => l.cm === far.res.cm[0] && l.idx === far.res.idx[0]))).toBe(true);

    const tb = await cS.sendVjs(buildTakeBack([{ kind: 'envelope', opening: far.opening, branch: 'takeback', d: far.s.d_S, beta: far.s.beta_S, tree: 0 }], pool.F));
    expect(tb.nf[0]).toBe(envelopeNf(far.opening, far.res.idx[0], far.res.g, far.res.era));
    while (W.sim.slot < BigInt(near.opening.tDue) + 750n) W.sim.endEpoch();
    await M.sync();
    const dr = await cM.sendVjs(buildDraw([{ kind: 'envelope', opening: near.opening, branch: 'draw', d: near.m.d_S, beta: near.m.beta_S, tree: 0 }], pool.F));
    expect(dr.nf[0]).toBe(envelopeNf(near.opening, near.res.idx[0], near.res.g, near.res.era));
    await S.sync();
    expect(feed.some((b) => b.nullifiers.some((n) => n.nf === tb.nf[0]))).toBe(true);
    expect(M.balance().v2.lamports).toBe(P - pool.F);
  }, 1_800_000);
});
