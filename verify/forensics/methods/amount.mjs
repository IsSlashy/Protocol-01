/**
 * Method 4, amount (statistical): with the amount the viewpoint holds, keep the
 * parties whose public amounts can explain it: subset sums of up to 3 of a
 * depositor's deposits covering amount + fee (sender side), or an exit no larger
 * than what was received (receiver side). Unknown amounts keep every party.
 */
export const name = 'amount';
export const kind = 'statistical';

function sums(xs, k) {
  const out = new Set([0]);
  for (let i = 0; i < k; i++) for (const s of [...out]) for (const x of xs) out.add(s + x);
  return out;
}

export async function run(ctx) {
  // records may carry lamports as strings: compare numbers, never concatenate strings
  const amt = ctx.held.amount === null || ctx.held.amount === undefined || ctx.held.amount === '' ? null : Number(ctx.held.amount);
  if (amt === null || Number.isNaN(amt)) return { hits: [], consistent: null, tried: 'no amount held: nothing to match' };
  const fee = Number(ctx.held.fee ?? 0) || 0;
  const ok = new Set();
  let unknown = 0;
  for (const p of ctx.parties.values()) {
    const xs = p.events.map((e) => e.amount).filter((x) => x !== null && x !== undefined);
    if (!xs.length) { ok.add(p.addr); unknown++; continue; }
    if (ctx.side === 'before') { if ([...sums(xs.slice(-8), 3)].some((s) => s >= amt + fee)) ok.add(p.addr); }
    else if (xs.some((x) => Math.abs(x) <= amt)) ok.add(p.addr);
  }
  return { hits: [], consistent: ok, tried: `amount ${amt} + fee ${fee}; ${unknown} parties with no public amount kept` };
}
