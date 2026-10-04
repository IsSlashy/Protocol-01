/**
 * Method 2, funding graph: funders of every held account back to a bounded
 * depth, against each party and its own funders. A shared node that touches
 * hubMin or more parties is a hub (an exchange, our relayer): reported, not a link.
 */
import { fundingTree, heldAccounts } from './graph.mjs';

export const name = 'funding';
export const kind = 'structural';

export async function run(ctx) {
  const held = [...heldAccounts(ctx)].slice(0, ctx.cfg.fundingHeldCap ?? 20);
  const pay = new Map();
  for (const a of held) for (const [n, v] of await fundingTree(ctx, a)) if (!ctx.isInfra(n) && !ctx.self.has(n) && !pay.has(n)) pay.set(n, { from: a, ...v });
  const trees = new Map();
  for (const p of ctx.parties.values()) trees.set(p.addr, await fundingTree(ctx, p.addr));
  const touch = new Map();
  for (const [addr, tr] of trees) for (const n of tr.keys()) if (pay.has(n)) { if (!touch.has(n)) touch.set(n, new Set()); touch.get(n).add(addr); }
  const hubs = [...touch].filter(([, s]) => s.size >= ctx.hubMin).map(([n, s]) => `${n} (${s.size} parties)`);
  const hits = [];
  for (const [addr, tr] of trees) {
    const ev = [];
    for (const [n, v] of tr) {
      if (!pay.has(n) || touch.get(n).size >= ctx.hubMin) continue;
      if (n === addr && pay.get(n).path.length === 1) continue; // the party is itself a held account: method 1 reports it
      ev.push(`shares funding node ${n}: party path ${v.path.join(' <- ')}; held path ${pay.get(n).path.join(' <- ')}`);
    }
    if (ev.length) hits.push({ addr, evidence: ev.slice(0, 3) });
  }
  // whoever funded an account of the payment (its fee payer, a created account) is itself a candidate identity, hub
  // or not: when the sender's own wallet funded the payer, it also funded the sender's deposits (a hub of one owner)
  const extra = [];
  for (const [n, v] of pay) {
    if (n === v.from || v.path.length < 2) continue;
    extra.push({ addr: n, evidence: [`funded the payment's account ${v.from} (path ${v.path.join(' <- ')}${v.edge ? `, ${v.edge.lamports} lamports at ${v.edge.time}` : ''})${touch.has(n) ? `; also in the funding of ${touch.get(n).size} parties` : ''}`] });
  }
  ctx.fundingTrees = trees;
  return { hits, extra, consistent: null, hubs, tried: `${held.length} held accounts and ${trees.size} parties walked to depth ${ctx.cfg.fundingDepth ?? 3}; payment-side nodes ${pay.size}` };
}
