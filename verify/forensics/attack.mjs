/**
 * The attacker: runs the seven methods over one held view and ranks the parties.
 * Output per case: ranked candidates with each method's evidence, the candidate
 * set size after each method and combined, the effective anonymity set and the
 * bits lost. It reads the view and the chain source only.
 */
import { buildContext } from './context.mjs';
import * as direct from './methods/direct.mjs';
import * as funding from './methods/funding.mjs';
import * as timing from './methods/timing.mjs';
import * as amount from './methods/amount.mjs';
import * as fingerprint from './methods/fingerprint.mjs';
import * as relayer from './methods/relayer.mjs';
import * as record from './methods/record.mjs';

export const METHODS = [direct, funding, timing, amount, fingerprint, relayer, record];

export async function attackSide({ viewpoint, side, held, source, cfg }) {
  const ctx = await buildContext({ viewpoint, side, held, source, cfg });
  const U = ctx.parties.size;
  const per = {};
  const ev = new Map();
  let consistent = new Set(ctx.parties.keys());
  let order = [];
  const structural = new Set();
  for (const m of METHODS) {
    const r = await m.run(ctx);
    const hitAddrs = r.hits.map((h) => h.addr);
    for (const h of [...r.hits, ...(r.extra ?? [])]) {
      if (!ev.has(h.addr)) ev.set(h.addr, { structural: [], statistical: [] });
      ev.get(h.addr)[m.kind].push(...h.evidence.map((e) => `${m.name}: ${e}`));
      if (m.kind === 'structural') structural.add(h.addr);
    }
    if (r.consistent) consistent = new Set([...consistent].filter((a) => r.consistent.has(a)));
    if (r.order) order = r.order;
    per[m.name] = { kind: m.kind, tried: r.tried, hits: hitAddrs.length, extra: r.extra?.length ?? 0, set: m.kind === 'structural' ? (hitAddrs.length || U) : (r.consistent ? r.consistent.size : U), hubs: r.hubs ?? [] };
  }
  const structuralParties = [...structural].filter((a) => ctx.parties.has(a));
  const combined = structuralParties.length ? structuralParties.length : consistent.size;
  const rank = (a) => (structural.has(a) ? 0 : 1) * 1e9 + (consistent.has(a) ? 0 : 1) * 1e6 + (order.indexOf(a) >= 0 ? order.indexOf(a) : 9e5);
  const ranked = [...new Set([...ctx.parties.keys(), ...ev.keys()])].sort((a, b) => rank(a) - rank(b))
    // every party is ranked (the scorer needs the true party's rank); evidence and funding ids only for the top N
    .map((a, i) => { const top = i < (ctx.cfg.topN ?? 25) || structural.has(a); return { addr: a, party: ctx.parties.has(a), structural: structural.has(a), consistent: consistent.has(a), ids: top && ctx.fundingTrees?.get(a) ? [...ctx.fundingTrees.get(a).keys()].filter((x) => !ctx.isInfra(x)) : [a], evidence: top ? (ev.get(a) ?? { structural: [], statistical: [] }) : null }; });
  return {
    side: ctx.side, T: ctx.T, universe: U, perMethod: per, statisticalSet: consistent.size, structuralSet: structuralParties.length, combined,
    bitsLost: U && combined ? Math.log2(U / combined) : 0, ranked, infraCount: ctx.infra.size,
  };
}

/** viewpoint receiver: the sender side; sender: the receiver side; observer: both. */
export async function attack({ viewpoint, held, source, cfg }) {
  const sides = viewpoint === 'observer' ? ['before', 'after'] : [viewpoint === 'sender' ? 'after' : 'before'];
  const out = { viewpoint, case: held.case, methods: METHODS.map((m) => m.name), sides: {} };
  for (const s of sides) out.sides[s] = await attackSide({ viewpoint, side: s, held, source, cfg });
  return out;
}
