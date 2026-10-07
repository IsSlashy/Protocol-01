/**
 * Method 8, operator accounts (founder point 45): the reused operator buffers, their lease records and the on-chain
 * nullifier reservations that a payment's transactions write. For each such account (written by a held transaction,
 * no wallet, no pool account, none of our keys), its whole signature list is intersected with every party's: a party
 * named in the history of a buffer, a lease or a reservation is a link, unless that transaction is another relayed
 * pool transaction (the relayer's shared buffers are a hub, like the relayer key itself). Reported apart: how many transactions reused
 * each account, and the lead of each short-lived account (first to last transaction, in slots: a reservation's lead).
 */
import { isOurs } from '../walk.mjs';

export const name = 'operator';
export const kind = 'structural';

export async function run(ctx) {
  const accts = new Set();
  for (const t of ctx.anchors) {
    for (const a of t.writable ?? []) {
      if (ctx.isInfra(a) || ctx.self.has(a) || isOurs(ctx, a) || t.signers.includes(a)) continue;
      if (!(await ctx.isWallet(a))) accts.add(a);
    }
  }
  const list = [...accts].slice(0, ctx.cfg.operatorCap ?? 40);
  const partySigs = new Map();
  for (const p of ctx.parties.values()) {
    partySigs.set(p.addr, new Set([...(await ctx.source.history(p.addr, { cap: ctx.cfg.directHistoryCap ?? 2000 })).map((s) => s.sig), ...p.events.map((e) => e.sig)]));
  }
  const anchors = new Set(ctx.anchors.map((t) => t.sig));
  const hits = new Map(); let maxReuse = 0; let reused = 0; const leads = [];
  for (const a of list) {
    const h = await ctx.source.history(a, { cap: ctx.cfg.operatorHistoryCap ?? 30_000 });
    maxReuse = Math.max(maxReuse, h.length);
    if (h.length > 4) reused++;
    else if (h.length >= 2) leads.push(h[h.length - 1].slot - h[0].slot);
    // the held transactions themselves are the direct method's (a payee they name is public by design)
    const sigs = new Set(h.map((s) => s.sig).filter((s) => !anchors.has(s)));
    // every relayed flow writes the same few buffers and leases (D-V17, one relayer): a party named in ANOTHER relayed
    // pool transaction of the account (an exit wallet that flow paid) shares only the relayer with this payment
    const relayed = async (s) => { const t = await ctx.source.tx(s); return !!t && t.programs.some((x) => ctx.cfg.programs.includes(x)) && (isOurs(ctx, t.feePayer) || ctx.isInfra(t.feePayer)); };
    for (const [p, ps] of partySigs) {
      for (const s of ps) {
        if (!sigs.has(s) || await relayed(s)) continue;
        if (!hits.has(p)) hits.set(p, { addr: p, evidence: [] });
        if (hits.get(p).evidence.length < 3) hits.get(p).evidence.push(`named with operator account ${a} (${h.length} transactions) in ${s}`);
        break;
      }
    }
  }
  const leadTxt = leads.length ? `; short-lived accounts ${leads.length}, lead ${Math.min(...leads)} to ${Math.max(...leads)} slots` : '';
  return {
    hits: [...hits.values()], consistent: null, maxReuse, leads,
    tried: `${list.length} operator accounts written by the held transactions (${reused} reused by more than 4 transactions); most reused by ${maxReuse} transactions${leadTxt}; intersected with ${partySigs.size} parties`,
  };
}
