/**
 * The deep walk of the final pass (founder points 39, 40, 43): backward from every payment-side account to depth 8,
 * EXPANDING our own keys (every lamport in-flow they ever received, not only the oldest), and forward from each
 * party's wallets and from every derived key (whom it funded, closes and rent refunds). A foreign hub (a history past
 * the cap, or a fan-out of hubFanout or more recipients) stops the walk; crossing it needs an amount and time match.
 * Money moves forward in time: an edge is followed only when it is no later than the edge it feeds.
 */
import { fundersOf } from './methods/graph.mjs';

export const isOurs = (ctx, a) => (ctx.cfg.ours ?? []).includes(a);
const memo = (ctx) => (ctx.source.walkMemo ??= new Map());
const hubFanout = (ctx) => ctx.cfg.hubFanout ?? 25;

/** lamport out-flows: system transfers it made, accounts closed to another address */
export async function outflows(ctx, addr) {
  const m = memo(ctx); const k = `o:${addr}`;
  if (m.has(k)) return m.get(k);
  const h = await ctx.source.history(addr, { cap: ctx.cfg.forwardHistoryCap ?? 3000 });
  const out = []; out.histLen = h.length;
  if (h.truncated) { out.highVolume = true; out.fanout = Infinity; m.set(k, out); return out; }
  await ctx.source.prefetch?.(h.filter((s) => s.ok).map((s) => s.sig));
  for (const s of h) {
    if (!s.ok) continue;
    const t = await ctx.source.tx(s.sig);
    if (!t || !t.ok) continue;
    for (const x of t.transfers) if (x.from === addr && x.to !== addr && x.lamports > 0) out.push({ to: x.to, sig: t.sig, time: t.time, lamports: x.lamports });
    for (const c of t.closes) if (c.account === addr && c.dest !== addr) out.push({ to: c.dest, sig: t.sig, time: t.time, lamports: -(t.deltas?.[addr] ?? 0), close: true });
  }
  out.fanout = new Set(out.map((o) => o.to)).size;
  m.set(k, out);
  return out;
}

/** every lamport in-flow of one of OUR keys over its whole history (up to oursHistoryCap signatures) */
export async function inflowsAll(ctx, addr) {
  const m = memo(ctx); const k = `i:${addr}`;
  if (m.has(k)) return m.get(k);
  const h = await ctx.source.history(addr, { cap: ctx.cfg.oursHistoryCap ?? 60_000 });
  const nb = ctx.cfg.notBefore ?? null;
  const out = []; out.histLen = h.length; out.truncated = !!h.truncated;
  // a key past the cap is read from notBefore on only (its oldest end is out of reach): reported as truncated
  await ctx.source.prefetch?.(h.filter((s) => s.ok && !(h.truncated && nb !== null && s.time !== null && s.time < nb)).map((s) => s.sig));
  for (const s of h) {
    if (!s.ok || (h.truncated && nb !== null && s.time !== null && s.time < nb)) continue;
    const t = await ctx.source.tx(s.sig);
    if (!t || !t.ok) continue;
    const ins = t.transfers.filter((x) => x.to === addr && x.from !== addr && x.lamports > 0);
    for (const x of ins) out.push({ from: x.from, sig: t.sig, time: t.time, lamports: x.lamports });
    if (!ins.length && t.feePayer !== addr && (t.deltas?.[addr] ?? 0) > 0 && !t.programs.some((p) => ctx.cfg.programs.includes(p))) out.push({ from: t.feePayer, sig: t.sig, time: t.time, lamports: t.deltas[addr], inferred: true });
  }
  m.set(k, out);
  return out;
}

const later = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && a > b;

/** Backward: Map addr -> { depth, path (start first), edge (addr -> child), tMax, ours, hub, lastOut }. */
export async function backTree(ctx, start, tMax = null, depth = ctx.cfg.walkDepth ?? 8) {
  // a tree with no time bound depends on the chain only: shared by every case of the run
  const mk = `b:${start}:${depth}`;
  if (tMax === null && memo(ctx).has(mk)) return memo(ctx).get(mk);
  const seen = new Map([[start, { depth: 0, path: [start], tMax, ours: isOurs(ctx, start), lastOut: tMax }]]);
  seen.deepest = 0; seen.truncatedOurs = [];
  let frontier = [start];
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next = [];
    for (const a of frontier) {
      const node = seen.get(a);
      if (!node.ours && d > 1) {
        if (ctx.isInfra(a)) continue;
        const o = await outflows(ctx, a);
        if (o.highVolume || o.fanout >= hubFanout(ctx)) { node.hub = o.highVolume ? 'high volume' : `fan-out ${o.fanout}`; continue; }
      }
      const fs = await fundersOf(ctx, a);
      if (fs.highVolume && !node.ours) { node.hub = 'high volume'; continue; }
      const all = node.ours ? await inflowsAll(ctx, a) : [];
      if (all.truncated) seen.truncatedOurs.push(a);
      for (const f of [...(fs.highVolume ? [] : fs), ...all]) {
        if (later(f.time, node.tMax)) continue;
        const prev = seen.get(f.from);
        if (prev) { if (f.time !== null && !(prev.lastOut >= f.time)) prev.lastOut = f.time; continue; }
        seen.set(f.from, { depth: d, path: [...node.path, f.from], edge: f, tMax: f.time ?? node.tMax, ours: isOurs(ctx, f.from), lastOut: f.time ?? null });
        next.push(f.from); seen.deepest = d;
      }
    }
    frontier = next;
  }
  if (tMax === null) memo(ctx).set(mk, seen);
  return seen;
}

/** Forward: Map addr -> { depth, path (start first), edge (parent -> addr), tMin, ours, hub }. Ours and hubs are leaves. */
export async function fwdTree(ctx, start, tMin = null, depth = ctx.cfg.walkDepth ?? 8) {
  const mk = `f:${start}:${depth}`;
  if (tMin === null && memo(ctx).has(mk)) return memo(ctx).get(mk);
  const seen = new Map([[start, { depth: 0, path: [start], tMin, ours: isOurs(ctx, start) }]]);
  seen.deepest = 0;
  let frontier = seen.get(start).ours ? [] : [start];
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next = [];
    for (const a of frontier) {
      const node = seen.get(a);
      const os = await outflows(ctx, a);
      if (os.highVolume || (d > 1 && os.fanout >= hubFanout(ctx))) { node.hub = os.highVolume ? 'high volume' : `fan-out ${os.fanout}`; continue; }
      for (const o of os) {
        if (later(node.tMin, o.time)) continue;
        if (ctx.isInfra(o.to) && !isOurs(ctx, o.to)) continue; // into the pool or a program account
        if (seen.has(o.to)) continue;
        const ours = isOurs(ctx, o.to);
        seen.set(o.to, { depth: d, path: [...node.path, o.to], edge: o, tMin: o.time ?? node.tMin, ours });
        seen.deepest = d;
        if (!ours) next.push(o.to);
      }
    }
    frontier = next;
  }
  if (tMin === null) memo(ctx).set(mk, seen);
  return seen;
}

/** the founder's point 43 label: the payment-side path crosses a funding edge from the bench to one of our keys */
export function testSetupPath(ctx, path) {
  const ts = ctx.cfg.testSetup;
  if (!ts) return false;
  for (let i = 0; i + 1 < path.length; i++) if (ts.keys.includes(path[i]) && ts.funders.includes(path[i + 1])) return true;
  return false;
}
export const TEST_SETUP = '[test setup: bench common funder]';
