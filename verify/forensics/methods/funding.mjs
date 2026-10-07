/**
 * Method 2, funding graph (final pass, founder points 39, 40, 43): backward trees from every payment-side account
 * (derived keys and OUR keys included) to depth 8, through our keys; each party's backward tree; forward trees from
 * each party's wallets and from every derived key. A link is:
 *   a directed path: money from a party (or a wallet of its own funding) reached a payment-side account, through any
 *     number of hops and through any of our keys, time ordered; through a FOREIGN hub only with an amount and time
 *     match (in-flow from the party side against the hub's out-flow to the payment side);
 *   a derived key that funded a party's wallet;
 *   a common funder that is no foreign hub (one of OUR keys always counts, labelled when it is the bench funding edge).
 * Every path is reported with its hop count; the deepest walk is reported.
 */
import { heldAccounts } from './graph.mjs';
import { backTree, fwdTree, isOurs, outflows, testSetupPath, TEST_SETUP } from '../walk.mjs';

export const name = 'funding';
export const kind = 'structural';

const arrow = (p) => p.join(' -> ');
const hops = (n) => `hops ${n}`;

export async function run(ctx) {
  const cfg = ctx.cfg;
  const derived = [...(ctx.held.derived ?? [])];
  const held = [...new Set([...derived, ...heldAccounts(ctx)])].slice(0, cfg.fundingHeldCap ?? 40);
  let deepest = 0; const truncatedOurs = new Set();
  // payment side: one merged backward map, the shortest path kept, the latest out-flow time kept
  const pay = new Map();
  for (const a of held) {
    const tr = await backTree(ctx, a, ctx.T);
    deepest = Math.max(deepest, tr.deepest); tr.truncatedOurs.forEach((x) => truncatedOurs.add(x));
    for (const [n, v] of tr) {
      const cur = pay.get(n);
      if (!cur) pay.set(n, { from: a, ...v });
      else { if (v.path.length < cur.path.length) pay.set(n, { from: a, ...v, lastOut: Math.max(cur.lastOut ?? -Infinity, v.lastOut ?? -Infinity) }); else if ((v.lastOut ?? -Infinity) > (cur.lastOut ?? -Infinity)) cur.lastOut = v.lastOut; }
    }
  }
  const skip = (n) => ctx.self.has(n) || (ctx.isInfra(n) && !isOurs(ctx, n));
  // parties: backward trees, and their own wallets (the party and its non-hub funders up to clusterDepth)
  const trees = new Map(); const cluster = new Map();
  for (const p of ctx.parties.values()) {
    const tr = await backTree(ctx, p.addr, null);
    deepest = Math.max(deepest, tr.deepest);
    trees.set(p.addr, tr);
  }
  // a party's own wallets: itself and its funders up to clusterDepth that fund fewer than hubMin parties
  const inTrees = new Map();
  for (const tr of trees.values()) for (const n of tr.keys()) inTrees.set(n, (inTrees.get(n) ?? 0) + 1);
  // (one of our keys that is a party, the bench as a depositor, has no wallets of its own: its funders are not its)
  for (const [addr, tr] of trees) {
    cluster.set(addr, isOurs(ctx, addr) ? [addr] : [...tr].filter(([n, v]) => n === addr || (v.depth <= (cfg.clusterDepth ?? 2) && !v.ours && !v.hub && !skip(n) && inTrees.get(n) < ctx.hubMin)).map(([n]) => n));
  }
  const touch = new Map();
  for (const [addr, tr] of trees) for (const n of tr.keys()) if (pay.has(n)) { if (!touch.has(n)) touch.set(n, new Set()); touch.get(n).add(addr); }
  const hubs = new Set(); const found = new Map(); const pathHops = [];
  const hit = (addr, ev, directed, n) => { if (!found.has(addr)) found.set(addr, { addr, evidence: [], directed: false }); const f = found.get(addr); if (f.evidence.length < 4) f.evidence.push(ev); f.directed ||= directed; pathHops.push(n); };
  const tol = cfg.hubCorrTolLamports ?? 5_000_000; const win = cfg.hubCorrWindowS ?? 3600;
  const match = (i, o) => o && i && i.time != null && o.time != null && o.time - i.time >= 0 && o.time - i.time <= win && Math.abs(o.lamports - i.lamports) <= tol;
  // a hub: a foreign one (high volume, wide fan-out) or one of OUR keys that funds hubMin parties or more (the bench):
  // money through it counts only when an in-flow from the party side matches an out-flow toward the payment side
  const oursHub = (n) => isOurs(ctx, n) && (touch.get(n)?.size ?? 0) >= ctx.hubMin;
  const outsToPay = async (n, pn) => { const o = await outflows(ctx, n); return [pn.edge, ...(o.highVolume ? [] : o.filter((x) => pay.has(x.to)))].filter(Boolean); };
  for (const [addr, tr] of trees) {
    // (a) the party itself on the payment side's backward map: its money reached the payment
    const own = pay.get(addr);
    if (own && own.path.length > 1) {
      const fwd = [...own.path].reverse(); // party first
      // through a hub on the way (ours or foreign), the party's in-flow must match the hub's out-flow toward the payment
      const hi = fwd.findIndex((n, i) => i > 0 && i < fwd.length - 1 && (oursHub(n) || pay.get(n)?.hub));
      if (hi > 0) {
        const h = fwd[hi]; const inEdge = pay.get(fwd[hi - 1])?.edge;
        const e = (await outsToPay(h, pay.get(h))).find((o) => match(inEdge, o));
        if (e) hit(addr, `correlated through hub ${h}: ${inEdge.lamports} lamports in at ${inEdge.time}, ${e.lamports} out at ${e.time}; ${arrow(fwd)} (${hops(fwd.length - 1)})`, true, fwd.length - 1);
        else hubs.add(`${h} (hub on the party's path; no amount and time match)`);
      } else {
        const tag = testSetupPath(ctx, own.path) ? ` ${TEST_SETUP}` : '';
        hit(addr, `directed path ${arrow(fwd)} (${hops(fwd.length - 1)})${tag}`, true, fwd.length - 1);
      }
    }
    // (b) forward from the party's own wallets into the payment side
    for (const c of cluster.get(addr)) {
      const f = await fwdTree(ctx, c, null);
      deepest = Math.max(deepest, f.deepest);
      for (const [n, v] of f) {
        if (n === c || !pay.has(n)) continue;
        const pn = pay.get(n);
        if (pn.path.length === 1 && n === addr) continue;
        const back = [...pn.path].reverse().slice(1);
        const full = [...v.path, ...back];
        const via = c === addr ? '' : `party ${addr} funded by its wallet ${c}; `;
        if ((v.hub && !v.ours) || oursHub(n)) {
          const e = (await outsToPay(n, pn)).find((o) => match(v.edge, o));
          if (e) hit(addr, `${via}correlated through hub ${n}: ${v.edge.lamports} lamports in at ${v.edge.time}, ${e.lamports} out at ${e.time}; ${arrow(full)} (${hops(full.length - 1)})`, true, full.length - 1);
          else hubs.add(`${n} (${v.hub ?? `ours, ${touch.get(n).size} parties`}; no amount and time match)`);
          continue;
        }
        if (v.edge?.time != null && pn.lastOut != null && v.edge.time > pn.lastOut) continue; // money arrived after it left
        hit(addr, `${via}directed path ${arrow(full)} (${hops(full.length - 1)})`, true, full.length - 1);
        break; // one path per wallet: the first node of the payment side it reaches
      }
    }
    // (c) a common funder of the party and the payment side
    for (const [n, v] of tr) {
      if (n === addr || !pay.has(n) || skip(n)) continue;
      const pn = pay.get(n);
      const foreignHub = !v.ours && !pn.ours && (touch.get(n).size >= ctx.hubMin || v.hub || pn.hub);
      if (foreignHub) { hubs.add(`${n} (${touch.get(n).size} parties)`); continue; }
      const tag = testSetupPath(ctx, pn.path) ? ` ${TEST_SETUP}` : (pn.ours || v.ours ? ' [ours]' : '');
      // one of our keys that funded hubMin parties or more is a hub too: a common funder carries none of the party's
      // money (that would be a directed path, above); reported, labelled when it is the bench funding edge
      if (oursHub(n) && !tag.includes('test setup')) { hubs.add(`${n} (ours, common funder of ${touch.get(n).size} parties)`); continue; }
      hit(addr, `common funder ${n}: party ${arrow([...v.path].reverse())}; payment ${arrow([...pn.path].reverse())} (${hops(v.path.length - 1 + pn.path.length - 1)})${tag}`, false, v.path.length + pn.path.length - 2);
    }
  }
  // (d) a derived key that funded a party's own wallet, at any depth
  const owner = new Map();
  for (const [p, cs] of cluster) for (const c of cs) if (!owner.has(c)) owner.set(c, p);
  for (const k of derived) {
    const f = await fwdTree(ctx, k, null);
    deepest = Math.max(deepest, f.deepest);
    for (const [n, v] of f) if (n !== k && owner.has(n)) hit(owner.get(n), `derived key ${k} funded ${n}: ${arrow(v.path)} (${hops(v.path.length - 1)})`, true, v.path.length - 1);
  }
  // whoever funded an account of the payment is itself a candidate identity (not ours, not the pool)
  const extra = [];
  for (const [n, v] of pay) {
    if (n === v.from || v.path.length < 2 || v.ours || skip(n) || ctx.parties.has(n)) continue;
    const tag = testSetupPath(ctx, v.path) ? ` ${TEST_SETUP}` : '';
    extra.push({ addr: n, evidence: [`funded the payment's account ${v.from} (path ${arrow([...v.path].reverse())}, ${hops(v.path.length - 1)}${v.edge ? `, ${v.edge.lamports} lamports at ${v.edge.time}` : ''})${tag}`] });
  }
  ctx.fundingTrees = trees;
  return {
    hits: [...found.values()], extra: extra.slice(0, 50), consistent: null, hubs: [...hubs].slice(0, 20), deepest,
    hopsFound: pathHops.length ? { min: Math.min(...pathHops), max: Math.max(...pathHops), n: pathHops.length } : null,
    truncatedOurs: [...truncatedOurs],
    tried: `${held.length} held accounts (${derived.length} derived) and ${trees.size} parties walked backward to depth ${cfg.walkDepth ?? 8} through our keys, forward from ${[...cluster.values()].flat().length} party wallets and ${derived.length} derived keys; payment-side nodes ${pay.size}; deepest walk ${deepest}`,
  };
}
