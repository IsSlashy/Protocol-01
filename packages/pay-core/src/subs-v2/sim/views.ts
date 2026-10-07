// What each party holds under a design, projected from one simulated world (decisions 88 to 90, 2026-10-07).
//  - merchantBlind: the fix. Our relayer holds the openings and draws; the merchant learns, per paid period, the price,
//    the due slot (on a merchant-wide grid, so it names nobody), the landing of the draw that paid it (a slot the
//    relayer drew at random) and the licensed software's checks with that period's token. No subscriber id, no
//    creation, take-back, registration or control message reaches it.
//  - merchantBlindGrouped: the same, but the attacker is also handed which periods belong to one subscription
//    (stronger than decision 90 allows): a robustness check.
//  - merchantWithOpenings: the earlier design (the merchant draws, so it holds each opening and the creation's
//    landing, grouped by sid with its registration, controls and take-backs): the positive control.
//  - envelopeOpenings: one envelope's opening alone (its creation landing, no grouping): what the party that draws
//    learns, our relayer under the fix (decision 89), or a merchant drawing without any subscriber id.
import { SLOTS_PER_DAY } from '../params';
import type { Observed, SubView, Truth } from './world';

export type Run = { obs: Observed; truth: Truth };

const T = 30 * SLOTS_PER_DAY;

function drawSlots(obs: Observed): Map<string, number> {
  const at = new Map<string, number>();
  for (const d of obs.draws) for (const cm of d.cms) at.set(cm, d.slot);
  return at;
}

function project(r: Run, subs: SubView[], addrOf: Map<string, string>, walletOf?: Map<string, string>): Run {
  return { obs: { ...r.obs, subs }, truth: { ...r.truth, addrOf, walletOf: walletOf ?? addrOf } };
}

export function merchantBlind(r: Run): Run {
  const drawn = drawSlots(r.obs);
  const checks = new Map(r.obs.subs.map((s) => [s.sid, s.keyChecks]));
  const subs: SubView[] = [];
  const addrOf = new Map<string, string>();
  for (const e of r.obs.envelopes) {
    const at = drawn.get(e.cm);
    if (at === undefined) continue; // taken back or not drawn yet: the merchant never hears of it
    subs.push({
      sid: e.cm, regSlot: at, creations: [at], takeBacks: [], controls: [],
      keyChecks: (checks.get(e.sid) ?? []).filter((k) => k.slot >= e.tDue && k.slot < e.tDue + T),
    });
    addrOf.set(e.cm, r.truth.addrOf.get(e.sid)!);
  }
  return project(r, subs, addrOf);
}

export function merchantBlindGrouped(r: Run): Run {
  const drawn = drawSlots(r.obs);
  const by = new Map<string, number[]>();
  for (const e of r.obs.envelopes) {
    const at = drawn.get(e.cm);
    if (at !== undefined) by.set(e.sid, [...(by.get(e.sid) ?? []), at]);
  }
  const subs: SubView[] = r.obs.subs
    .filter((s) => by.has(s.sid))
    .map((s) => {
      const at = by.get(s.sid)!.sort((a, b) => a - b);
      return { sid: s.sid, regSlot: at[0], creations: at, takeBacks: [], controls: [], keyChecks: s.keyChecks };
    });
  return project(r, subs, r.truth.addrOf, r.truth.walletOf);
}

export const merchantWithOpenings = (r: Run): Run => r;

export function envelopeOpenings(r: Run): Run {
  const subs: SubView[] = [];
  const addrOf = new Map<string, string>();
  for (const e of r.obs.envelopes) {
    subs.push({ sid: e.cm, regSlot: e.created, creations: [e.created], takeBacks: [], controls: [], keyChecks: [] });
    addrOf.set(e.cm, r.truth.addrOf.get(e.sid)!);
  }
  return project(r, subs, addrOf);
}
