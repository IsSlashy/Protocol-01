/**
 * Monthly envelopes (okind 2, SPEC-DELTA-SUBSCRIPTIONS 1.3 to 1.6 and 2.6, 2.7)
 * for the wp9subs lane: the subscriber's creation VJS (one envelope per VJS),
 * the subscriber's take-back (rb 0, lands before t_due) and the service's draw
 * (rb 1, proved for an epoch that starts at or after t_due). The circuit
 * enforces the time windows; these builders only assemble the witness.
 */
import { buildAttempt, planVjs, type Attempt, type BuilderContext, type RootContext } from './vjs.js';
import type { OwnNote } from './notes.js';

export interface EnvelopeTerms { oS: Uint8Array; oM: Uint8Array; tDue: bigint; price: bigint; psi: Uint8Array; r: Uint8Array }

export function envelopeOwner(ctx: BuilderContext, t: Pick<EnvelopeTerms, 'oS' | 'oM' | 'tDue'>): Uint8Array {
  return ctx.h.envOwner(t.oS, t.oM, t.tDue);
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

/** Take-back by the subscriber (its own o_S): valid only while t_hi < t_due. */
export const buildTakeBack = spend;
/** Draw by the service (its collection owner o_M): valid only for t_lo >= t_due. */
export const buildDraw = spend;
