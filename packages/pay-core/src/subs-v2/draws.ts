// The merchant's draw schedule (SPEC-DELTA-SUBSCRIPTIONS 1.5): each paid envelope drawn at a
// slot uniform in [t_due + 1 day, t_due + 30 days], independently; never within 24 h after a
// landing of the same subscription; two envelopes of two subscriptions in one tree paired in
// one VJS; at most one draw per epoch; internal only (outputs to the merchant's own notes).
import type { SubsParams } from './params';
import { epochOf, type Rng } from './scheduler';

export interface DrawCandidate {
  cm: string;
  sub: string;
  tDue: number;
  tree: number;
  /** drawn once at first sight, then kept */
  drawAt?: number;
}

export function assignDrawSlot(c: DrawCandidate, rng: Rng, p: SubsParams): number {
  if (c.drawAt === undefined) c.drawAt = c.tDue + p.drawMin + Math.floor(rng() * (p.drawMax - p.drawMin + 1));
  return c.drawAt;
}

export interface DrawState {
  /** last landing slot seen per subscription (creations and take-backs) */
  lastLanding: Map<string, number>;
  lastDrawEpoch: number | null;
}

const quiet = (c: DrawCandidate, now: number, st: DrawState, p: SubsParams): boolean => {
  const l = st.lastLanding.get(c.sub);
  return l !== undefined && now - l < p.drawQuiet;
};

/** the draw to make now, one or two envelopes, or null */
export function nextDraw(pending: DrawCandidate[], now: number, st: DrawState, rng: Rng, p: SubsParams): DrawCandidate[] | null {
  const ep = epochOf(now, p.E);
  if (st.lastDrawEpoch === ep) return null;
  const ready = pending
    .filter((c) => assignDrawSlot(c, rng, p) <= now && !quiet(c, now, st, p))
    .sort((a, b) => a.drawAt! - b.drawAt!);
  if (!ready.length) return null;
  const first = ready[0];
  const partner = pending
    .filter((c) => c !== first && c.sub !== first.sub && c.tree === first.tree && now >= c.tDue + p.drawMin && !quiet(c, now, st, p))
    .sort((a, b) => a.drawAt! - b.drawAt!)[0];
  st.lastDrawEpoch = ep;
  return partner ? [first, partner] : [first];
}
