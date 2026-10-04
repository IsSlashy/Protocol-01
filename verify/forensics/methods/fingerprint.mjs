/**
 * Method 5, transaction fingerprint: fields of the held transactions (fee payer,
 * compute limit and price, version, lookup tables, instruction and account
 * counts, programs, blockhash, fee) against each party's own transactions.
 * A field value carried by fewer than hubMin pool transactions of the window and present in the payment
 * is a structural link (a field that differs by user).
 */
export const name = 'fingerprint';
export const kind = 'structural';

export const features = (t) => [
  `payer=${t.feePayer}`, `cuLimit=${t.cuLimit}`, `cuPrice=${t.cuPrice}`, `version=${t.version}`, `alts=${t.alts.join('+')}`,
  `shape=${t.ixs.length}/${t.keys.length}`, `programs=${t.programs.join('+')}`, `blockhash=${t.blockhash}`, `fee=${t.fee}`,
];

export async function run(ctx) {
  const pay = new Set(ctx.anchors.flatMap(features));
  const heldSigs = new Set(ctx.anchors.map((t) => t.sig));
  const per = new Map();
  for (const p of ctx.parties.values()) {
    const fs = new Set();
    // the party's OWN other transactions: a held transaction compared with itself proves nothing
    for (const e of p.events) { if (heldSigs.has(e.sig)) continue; const t = await ctx.source.tx(e.sig); if (t) features(t).forEach((f) => fs.add(f)); }
    per.set(p.addr, fs);
  }
  // rarity over the whole population of pool transactions in the window (held ones excepted), not over the parties:
  // a value our relayer gives every flow is common however few parties show it
  const freq = new Map();
  for (const t of ctx.txs) if (!heldSigs.has(t.sig)) for (const f of new Set(features(t))) freq.set(f, (freq.get(f) ?? 0) + 1);
  for (const fs of per.values()) for (const f of fs) if (!freq.has(f)) freq.set(f, 1);
  const hits = [];
  for (const [addr, fs] of per) {
    const ev = [...fs].filter((f) => pay.has(f) && freq.get(f) < ctx.hubMin && !/=null$|=$/.test(f));
    if (ev.length) hits.push({ addr, evidence: ev.map((f) => `rare field ${f} (${freq.get(f)} pool transactions) also in the payment`) });
  }
  return { hits, consistent: null, tried: `${pay.size} payment field values against ${per.size} parties' own transactions` };
}
