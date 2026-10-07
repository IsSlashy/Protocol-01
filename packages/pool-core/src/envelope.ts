/**
 * Monthly envelopes (okind 2, SPEC-DELTA-SUBSCRIPTIONS 1.3 to 1.6 and 2.6, 2.7; decision 92 of 2026-10-07)
 * for the wp9subs lane: the subscriber's creation VJS (one envelope per VJS),
 * the subscriber's take-back (rb 0, lands before t_due; rb 2 from t_due + G when
 * nobody drew it) and the draw (rb 1, proved for an epoch that starts at or after
 * t_due, by anyone holding the opening, PK = the merchant's key, which signs the
 * statement). The circuit enforces the windows; these builders assemble the witness.
 */
import { buildAttempt, pkLimbs, planVjs, type Attempt, type BuilderContext, type RootContext } from './vjs';
import type { OwnNote } from './notes';

export interface EnvelopeTerms { oS: Uint8Array; pkM: Uint8Array; tDue: bigint; price: bigint; psi: Uint8Array; r: Uint8Array }

export function envelopeOwner(ctx: BuilderContext, t: Pick<EnvelopeTerms, 'oS' | 'pkM' | 'tDue'>): Uint8Array {
  return ctx.h.envOwner(t.oS, pkLimbs(t.pkM), t.tDue);
}

/** The subscriber's VJS that creates one envelope of the plan's price from its own notes. */
export async function buildEnvelopeCreation(ctx: BuilderContext, notes: OwnNote[], t: EnvelopeTerms, rc: RootContext, id: string): Promise<Attempt> {
  const plan = planVjs(notes, { kind: 'envelope', o: envelopeOwner(ctx, t), psi: t.psi, r: t.r, amount: t.price }, ctx.params, id);
  return buildAttempt(ctx, plan, rc);
}

function spend(ctx: BuilderContext, env: OwnNote, rc: RootContext, id: string): Promise<Attempt> {
  if (env.okind !== 2 || !env.env) throw new Error('not an envelope');
  return buildAttempt(ctx, planVjs([env], { kind: 'merge' }, ctx.params, id), rc);
}

/** Take-back by the subscriber (its own o_S): valid while t_hi < t_due, or from t_lo >= t_due + G. */
export const buildTakeBack = spend;
/** Draw by anyone holding the opening (PK = the merchant's key, which must sign): valid for t_lo >= t_due. */
export const buildDraw = spend;
