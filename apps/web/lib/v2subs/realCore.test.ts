/**
 * The subscription lane's VJS specs (pay-core subs-v2) through realSubsCore over the real client core, our relayer
 * and mirror behind their HTTP handlers, the real v2 prover and verifier and an in-process pool: the TS Poseidon2
 * twin's envelope commitment and nullifier equal the core's (the envelope owner holds the merchant's Ed25519 key,
 * decision 92), a take-back lands before t_due and a grace take-back from t_due + G. The sync feed reports both.
 * The draw is the relayer's (pool-core test/subsEnvelope.e2e.test.ts), never the subscriber wallet's.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  buildCreation, buildTakeBack, envelopeCm, envelopeNf, envelopeOwner, freshEnvSecrets, pkLimbsOf, type EnvelopeOpening,
} from '@protocol-01/pay-core/subs-v2';
import { platformCsprng, randomBytes } from '../../../../packages/pool-core/src/rng';
import { ENVELOPE_GRACE_SLOTS } from '../../../../packages/pool-core/src/constants';
import { subsWorld } from '../../../../packages/pool-core/test/subsWorld';
import { realSubsCore } from '@/lib/v2subs/realCore';
import type { SyncBatch } from '@/lib/v2subs/coreAdapter';

describe('realSubsCore: the lane on the real client core', () => {
  it('creation, take-back before t_due and after the grace: the twin matches the core, the feed reports', async () => {
    const W = subsWorld();
    W.sim.slot += ENVELOPE_GRACE_SLOTS + 100_000n; // room for an envelope already past its grace
    const S = W.mk();
    await S.create();
    const oneTime = new PublicKey(randomBytes(platformCsprng, 32));
    await S.deposit(100_000_000n, { address: oneTime.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(oneTime.toBytes(), door, x) });
    W.sim.endEpoch(); W.sim.endEpoch();
    await S.sync();
    const start = S.balance().v2.lamports;
    // the landing shows once its epoch completes: the sim ends one at each poll of the adapter
    const opts = { clock: async () => W.sim.slot, pollMs: 1, landingWaitMs: 60_000 };
    const tick = (wal: typeof S) => ({ ...wal, sync: async () => { W.sim.endEpoch(); return wal.sync(); } });
    const cS = realSubsCore(tick(S) as typeof S, opts);
    const feed: SyncBatch[] = [];
    cS.onSync((b) => feed.push(b));
    const pool = await cS.pool();
    const P = 5_000_000n;
    const pkM = pkLimbsOf(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));

    const open = async (tDue: number) => {
      const s = freshEnvSecrets();
      const note = (await cS.matureNotes())[0];
      const opening: EnvelopeOpening = {
        run: 0, m: 0, P, tDue, oS: cS.ownerDigest(s.d_S, s.beta_S), pkM, psi: s.psi, r: s.r, rho: await cS.nullifierOf(note.id), a: pool.a,
      };
      const spec = buildCreation({ envelope: { kind: 'envelope', okind: 2, v: P, o: envelopeOwner(opening), psi: s.psi, r: s.r }, inputs: [{ kind: 'own', noteId: note.id, v: note.v, tree: note.g }], F: pool.F, V_min: pool.V_min });
      const res = await cS.sendVjs(spec);
      expect(res.cm[0]).toBe(envelopeCm(opening)); // the TS twin equals the core's leaf
      return { s, opening, res };
    };
    const far = await open(Number(W.sim.slot) + 30_000);
    const old = await open(Number(W.sim.slot - ENVELOPE_GRACE_SLOTS) - 10_000);
    expect(feed.some((b) => b.landed.some((l) => l.cm === far.res.cm[0] && l.idx === far.res.idx[0]))).toBe(true);

    for (const e of [far, old]) {
      const tb = await cS.sendVjs(buildTakeBack([{ kind: 'envelope', opening: e.opening, branch: 'takeback', d: e.s.d_S, beta: e.s.beta_S, tree: 0 }], pool.F));
      expect(tb.nf[0]).toBe(envelopeNf(e.opening, e.res.idx[0], e.res.g, e.res.era));
    }
    await S.sync();
    expect(feed.some((b) => b.nullifiers.some((n) => n.nf === envelopeNf(old.opening, old.res.idx[0], old.res.g, old.res.era)))).toBe(true);
    expect(S.balance().v2.lamports).toBe(start - 4n * pool.F); // two creations and two take-backs
  }, 1_800_000);
});
