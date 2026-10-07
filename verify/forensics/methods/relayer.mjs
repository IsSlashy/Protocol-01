/**
 * Method 6, relayer and hub pattern: for every hub that funded or paid for a held
 * account (our relayer, a funding float, an exchange), the addresses that paid
 * that hub shortly before it acted for the payment (the 2026-08-18 walk:
 * the buyer paid the funder one second before the funder financed the ephemeral).
 * Also any transfer from a hub to a party inside the held transactions.
 */
import { fundersOf, heldAccounts } from './graph.mjs';

export const name = 'relayer';
export const kind = 'structural';

export async function run(ctx) {
  const lag = ctx.cfg.hubLagS ?? 120;
  const acts = [];
  for (const a of [...heldAccounts(ctx)].slice(0, ctx.cfg.fundingHeldCap ?? 20)) for (const f of await fundersOf(ctx, a)) acts.push({ hub: f.from, time: f.time, why: `funded ${a}` });
  for (const t of ctx.anchors) acts.push({ hub: t.feePayer, time: t.time, why: `paid the fee of ${t.sig.slice(0, 12)}` });
  const named = new Map();
  const hubsSeen = new Set();
  for (const { hub, time, why } of acts) {
    if (ctx.self.has(hub) || time === null || hubsSeen.has(`${hub}:${time}`)) continue;
    hubsSeen.add(`${hub}:${time}`);
    const h = await ctx.source.history(hub, { cap: ctx.cfg.hubHistoryCap ?? 1000 });
    for (const s of h) {
      if (s.time === null || s.time > time || s.time < time - lag || !s.ok) continue;
      const t = await ctx.source.tx(s.sig);
      for (const x of t?.transfers ?? []) {
        if (x.to !== hub || x.from === hub || ctx.isInfra(x.from) || ctx.self.has(x.from)) continue;
        const ev = `paid hub ${hub} ${x.lamports} lamports ${time - s.time} s before the hub ${why}`;
        if (!named.has(x.from)) named.set(x.from, []);
        named.get(x.from).push(ev);
      }
    }
  }
  // a named payer maps onto a party when it is that party or one of its funders
  const hits = [];
  // a payer maps onto a party only as the party itself or one of its own wallets: not one of our keys, not a funder
  // shared by hubMin or more parties (the bench funds nearly every devnet wallet: it identifies no one)
  const inTrees = new Map();
  for (const tr of ctx.fundingTrees?.values() ?? []) for (const n of tr.keys()) inTrees.set(n, (inTrees.get(n) ?? 0) + 1);
  const ours = new Set(ctx.cfg.ours ?? []);
  for (const p of ctx.parties.values()) {
    const tree = ctx.fundingTrees?.get(p.addr);
    const ids = tree ? [...tree.keys()].filter((i) => i === p.addr || (!ours.has(i) && (inTrees.get(i) ?? 0) < ctx.hubMin)) : [p.addr];
    const ev = ids.flatMap((i) => (named.get(i) ?? []).map((e) => `${i}: ${e}`));
    if (ev.length) hits.push({ addr: p.addr, evidence: ev.slice(0, 3) });
  }
  // a named payer that is no party is still an identity the attacker learned
  const extra = [...named].filter(([a]) => !ctx.parties.has(a)).map(([a, ev]) => ({ addr: a, evidence: ev.slice(0, 3) }));
  return { hits, extra, consistent: null, tried: `${hubsSeen.size} hub actions, payers within ${lag} s before each` };
}
