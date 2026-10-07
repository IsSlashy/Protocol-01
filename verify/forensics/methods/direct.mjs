/**
 * Method 1, direct links and co-naming: a party named by a held transaction
 * (signer, fee payer, rent payer of a created account, close destination,
 * transfer endpoint, any account), or ever named in ONE transaction with a
 * non-infra account of the held transactions (intersected signature lists, exact).
 */
import { heldAccounts } from './graph.mjs';

export const name = 'direct';
export const kind = 'structural';

export async function run(ctx) {
  const held = heldAccounts(ctx);
  const hits = [];
  const anchorSigs = new Set(ctx.anchors.map((t) => t.sig));
  const cap = ctx.cfg.directCap ?? 40;
  const heldList = [...held].slice(0, cap);
  const heldSigs = new Map();
  // our keys (founder point 39) are read over their whole history: a party co-named with our relayer anywhere is found
  const ours = new Set(ctx.cfg.ours ?? []);
  for (const a of heldList) heldSigs.set(a, new Set((await ctx.source.history(a, { cap: ours.has(a) ? (ctx.cfg.oursHistoryCap ?? 60_000) : (ctx.cfg.directHistoryCap ?? 2000) })).map((s) => s.sig)));
  // the bench funding one of our keys is the devnet test setup (point 43): labelled, not counted
  const ts = ctx.cfg.testSetup;
  // our operator keys sign every relayed flow: co-named with them in a pool transaction says nothing (one relayer at
  // launch, D-V17); co-named with them anywhere else (a transfer, a funding) is checked like any account
  const poolSigs = new Set(ctx.txs.map((t) => t.sig));
  const tsTag = (a, p) => (ts && ts.keys.includes(a) && ts.funders.includes(p) ? ' [test setup: bench common funder]' : '');
  // a held account co-named with hubMin or more parties is shared (a pool tree, a leased buffer): a hub, not a link
  const co = new Map();
  for (const p of ctx.parties.values()) {
    // the payee a held transaction pays (an exit to an address) or binds (a claim) is public by design: tagged, not a leak
    const role = new Map(p.events.map((e) => [e.sig, e.role]));
    const design = (sig) => (/-held$/.test(role.get(sig) ?? '') || role.get(sig) === 'claims' ? ` [by design: the payee ${role.get(sig)}]` : '');
    if (held.has(p.addr) || p.events.some((e) => anchorSigs.has(e.sig))) {
      const e = p.events.find((x) => anchorSigs.has(x.sig));
      hits.push({ addr: p.addr, evidence: [`named in a held transaction${e ? design(e.sig) : ''}`] });
      continue;
    }
    const mine = new Set([...(await ctx.source.history(p.addr, { cap: ctx.cfg.directHistoryCap ?? 2000 })).map((s) => s.sig), ...p.events.map((e) => e.sig)]);
    for (const [a, sigs] of heldSigs) {
      for (const s of sigs) if (mine.has(s) && !(ours.has(a) && poolSigs.has(s))) { if (!co.has(a)) co.set(a, []); co.get(a).push({ addr: p.addr, ev: `co-named with ${a} in ${s}${anchorSigs.has(s) ? ' (held)' : ''}${design(s)}${tsTag(a, p.addr)}` }); break; }
    }
  }
  // so is a program's account (no wallet) that hubMin or more other pool transactions of the window name (pool state)
  const poolNamed = new Map();
  for (const t of ctx.txs) if (!anchorSigs.has(t.sig)) for (const a of t.keys) poolNamed.set(a, (poolNamed.get(a) ?? 0) + 1);
  // (a program's account, or an address that holds nothing and was never credited: an unopened tree, a spare slot)
  const credited = new Set(ctx.txs.flatMap((t) => Object.entries(t.deltas ?? {}).filter(([, v]) => v > 0).map(([a]) => a)));
  const holdsNothing = async (a) => { const acct = await ctx.source.account?.(a); return acct === null && !credited.has(a); };
  const shared = async (a, l) => l.length >= ctx.hubMin || ((poolNamed.get(a) ?? 0) >= ctx.hubMin && (!(await ctx.isWallet(a)) || await holdsNothing(a)));
  const hubs = [];
  const per = new Map();
  for (const [a, l] of co) {
    if (await shared(a, l)) { hubs.push(`${a} (${l.length} parties, ${poolNamed.get(a) ?? 0} pool transactions)`); continue; }
    for (const x of l) { if (!per.has(x.addr)) per.set(x.addr, []); per.get(x.addr).push(x.ev); }
  }
  for (const [addr, ev] of per) hits.push({ addr, evidence: ev });
  return { hits, consistent: null, hubs, tried: `${heldList.length} held non-infra accounts (of ${held.size}) intersected with ${ctx.parties.size} parties' signature lists; ${hubs.length} shared by ${ctx.hubMin} or more parties` };
}
