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
import * as operator from './methods/operator.mjs';
import * as record from './methods/record.mjs';

export const METHODS = [direct, funding, timing, amount, fingerprint, relayer, operator, record];
const TS = '[test setup';
/** founder point 54: a transfer our test script made from a person's exit wallet back to its own deposit wallet (public
 * cfg.testSetup.selfSweeps, each { from, to, sig }) is a test-setup self-sweep: evidence through it is labelled */
export const SELF_SWEEP = '[test setup: test-setup self-sweep]';
export function tagSelfSweep(cfg, e) {
  const sw = cfg?.testSetup?.selfSweeps ?? [];
  if (e.includes(SELF_SWEEP)) return e;
  return sw.some((x) => (x.sig && e.includes(x.sig)) || e.includes(`${x.from} -> ${x.to}`)) ? `${e} ${SELF_SWEEP}` : e;
}

export async function attackSide({ viewpoint, side, held, source, cfg }) {
  const ctx = await buildContext({ viewpoint, side, held, source, cfg });
  const U = ctx.parties.size;
  const per = {};
  const ev = new Map();
  let consistent = new Set(ctx.parties.keys());
  let order = [];
  const structural = new Set();
  // evidence that rests only on the bench funding edge (founder point 43) is kept apart: reported, never a link
  const testSetup = new Set(); const directed = new Set();
  for (const m of METHODS) {
    const r = await m.run(ctx);
    for (const h of [...r.hits, ...(r.extra ?? [])]) h.evidence = h.evidence.map((e) => tagSelfSweep(ctx.cfg, e));
    const hitAddrs = r.hits.map((h) => h.addr);
    for (const h of [...r.hits, ...(r.extra ?? [])]) {
      if (!ev.has(h.addr)) ev.set(h.addr, { structural: [], statistical: [] });
      ev.get(h.addr)[m.kind].push(...h.evidence.map((e) => `${m.name}: ${e}`));
      if (m.kind !== 'structural') continue;
      if (h.evidence.length && h.evidence.every((e) => e.includes(TS))) testSetup.add(h.addr); else structural.add(h.addr);
      if (h.directed) directed.add(h.addr);
    }
    if (r.consistent) consistent = new Set([...consistent].filter((a) => r.consistent.has(a)));
    if (r.order) order = r.order;
    per[m.name] = { kind: m.kind, tried: r.tried, hits: hitAddrs.length, extra: r.extra?.length ?? 0, set: m.kind === 'structural' ? (hitAddrs.length || U) : (r.consistent ? r.consistent.size : U), hubs: r.hubs ?? [],
      ...(r.deepest !== undefined ? { deepest: r.deepest, hopsFound: r.hopsFound, truncatedOurs: r.truncatedOurs } : {}), ...(r.maxReuse !== undefined ? { maxReuse: r.maxReuse, leads: r.leads } : {}) };
  }
  const structuralParties = [...structural].filter((a) => ctx.parties.has(a));
  const combined = structuralParties.length ? structuralParties.length : consistent.size;
  const tier = (a) => (structural.has(a) ? (directed.has(a) ? 0 : 1) : testSetup.has(a) ? (directed.has(a) ? 2 : 3) : 4);
  const rank = (a) => tier(a) * 1e9 + (consistent.has(a) ? 0 : 1) * 1e6 + (order.indexOf(a) >= 0 ? order.indexOf(a) : 9e5);
  const ranked = [...new Set([...ctx.parties.keys(), ...ev.keys()])].sort((a, b) => rank(a) - rank(b))
    // every party is ranked (the scorer needs the true party's rank); evidence and funding ids only for the top N
    .map((a, i) => { const top = i < (ctx.cfg.topN ?? 25) || structural.has(a); return { addr: a, party: ctx.parties.has(a), structural: structural.has(a), testSetup: testSetup.has(a), directed: directed.has(a), consistent: consistent.has(a), ids: top && ctx.fundingTrees?.get(a) ? [...ctx.fundingTrees.get(a).keys()].filter((x) => !ctx.isInfra(x)) : [a], evidence: top ? (ev.get(a) ?? { structural: [], statistical: [] }) : null }; });
  return {
    side: ctx.side, T: ctx.T, universe: U, perMethod: per, statisticalSet: consistent.size, structuralSet: structuralParties.length, combined,
    testSetupSet: [...testSetup].filter((a) => ctx.parties.has(a) && !structural.has(a)).length,
    bitsLost: U && combined ? Math.log2(U / combined) : 0, ranked, infraCount: ctx.infra.size,
  };
}

/** viewpoint receiver: the sender side; sender: the receiver side; observer: both. */
export async function attack({ viewpoint, held, source, cfg }) {
  const sides = viewpoint === 'observer' ? ['before', 'after'] : [viewpoint === 'sender' ? 'after' : 'before'];
  const out = { viewpoint, case: held.case, methods: METHODS.map((m) => m.name), sides: {} };
  const t0 = Date.now();
  for (const s of sides) out.sides[s] = await attackSide({ viewpoint, side: s, held, source, cfg });
  out.ms = Date.now() - t0; // wall-clock time the attacker spent on this case (founder point 39)
  return out;
}
