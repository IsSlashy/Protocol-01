/** Funding edges, read from the OLDEST end of an address's history (deposit-walk.mjs trap). */

export async function fundersOf(ctx, addr) {
  ctx.memo ??= new Map();
  const k = `f:${addr}`;
  if (ctx.memo.has(k)) return ctx.memo.get(k);
  const h = await ctx.source.history(addr, { cap: ctx.cfg.fundingHistoryCap ?? 1000 });
  const out = [];
  out.histLen = h.length;
  // a history past the cap is a high-volume service (a faucet, an exchange, a float): recorded as a node, never
  // expanded, and its oldest transactions are out of reach anyway
  if (h.truncated) { out.highVolume = true; ctx.memo.set(k, out); return out; }
  let read = 0; let scanned = 0;
  for (const s of h) {
    if (read >= (ctx.cfg.fundingReads ?? 4) || scanned++ >= (ctx.cfg.fundingScan ?? 30)) break;
    const t = await ctx.source.tx(s.sig);
    if (!t || !t.ok) continue;
    const ins = t.transfers.filter((x) => x.to === addr && x.from !== addr && x.lamports > 0);
    const created = t.created.find((c) => c.account === addr);
    if (!ins.length && !created && !(t.deltas && t.deltas[addr] > 0 && t.feePayer !== addr)) continue;
    read++;
    for (const x of ins) out.push({ from: x.from, sig: t.sig, time: t.time, lamports: x.lamports });
    if (!ins.length && t.deltas?.[addr] > 0) out.push({ from: t.feePayer, sig: t.sig, time: t.time, lamports: t.deltas[addr], inferred: true });
  }
  ctx.memo.set(k, out);
  return out;
}

/** BFS over funders to `depth`; infra addresses are recorded, never expanded. Returns Map addr -> { depth, path }. */
export async function fundingTree(ctx, start, depth = ctx.cfg.fundingDepth ?? 3) {
  const seen = new Map([[start, { depth: 0, path: [start] }]]);
  let frontier = [start];
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next = [];
    for (const a of frontier) {
      if (d > 1 && ctx.isInfra(a)) continue;
      const fs = await fundersOf(ctx, a);
      if (fs.highVolume) { seen.get(a).highVolume = true; continue; }
      for (const f of fs) {
        if (seen.has(f.from)) continue;
        seen.set(f.from, { depth: d, path: [...seen.get(a).path, f.from], edge: f });
        next.push(f.from);
      }
    }
    frontier = next;
  }
  return seen;
}

/** The non-infra accounts of the held transactions: signers, fee payers, created accounts and their funders, close destinations, transfer endpoints. */
export function heldAccounts(ctx) {
  const s = new Set();
  for (const t of ctx.anchors) {
    for (const a of [...t.signers, t.feePayer, ...t.created.flatMap((c) => [c.funder, c.account]), ...t.closes.flatMap((c) => [c.account, c.dest]), ...t.transfers.flatMap((x) => [x.from, x.to]), ...t.keys]) {
      if (!ctx.isInfra(a) && !ctx.self.has(a)) s.add(a);
    }
  }
  return s;
}
