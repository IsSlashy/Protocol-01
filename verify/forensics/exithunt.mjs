/**
 * WP10e point 66, the payer hunts the payee's exit wallet. The payer knows what it paid (amount A, fee F) and when
 * (t0). The shifted exit draws the total in [A - R, A + R] (R = A, EXIT_SHIFT_BPS 10,000), never below V_exit, its
 * first part at a uniform moment of 2 h (EXIT_SPREAD_SECONDS), discreet. Attacker a3 of the WP10e repair, on the REAL
 * devnet exits: keep every wallet whose first credit from a pool transaction falls in [t0 + 300 s, t0 + 2 h + 900 s]
 * with an amount in [V_exit, 2A + 1,000,000]; rank them by closeness to A - F (a1s). Reads the chain only.
 *   node verify/forensics/exithunt.mjs --view <sender-view> --cfg <pass2-cfg.json> --rpc-env <VAR> --out <file>
 *        [--truth <truth.json>]   (the scoring step: where the payee's own exit wallet ranks)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rpcSource } from './source.mjs';
import { resolveRpcUrl } from '../lib/rpc.mjs';

export const V_EXIT = 1_600_000;
const SYSTEM = '11111111111111111111111111111111';

export function huntExit({ amount, fee = 0, t0, exits, windowS = 7200 + 900, floorS = 300 }) {
  const A = Number(amount);
  const set = exits.filter((e) => e.time >= t0 + floorS && e.time <= t0 + windowS && e.lamports >= V_EXIT && e.lamports <= 2 * A + 1_000_000).map((e) => e.wallet);
  const by = new Map(exits.map((e) => [e.wallet, e]));
  const ranked = [...set].sort((a, b) => Math.abs(by.get(a).lamports - (A - fee)) - Math.abs(by.get(b).lamports - (A - fee)));
  return { set, ranked };
}

/** the first credit of each system-owned wallet by a pool transaction (an exit or a part of one) */
export async function chainExits({ source, cfg }) {
  const h = await source.history(cfg.keys.zk, { cap: cfg.attack.listCap });
  const sigs = h.filter((s) => s.ok && (s.time ?? 0) >= cfg.attack.notBefore).map((s) => s.sig);
  await source.prefetch(sigs, 16);
  const skip = new Set([...(cfg.infra ?? []), ...(cfg.programs ?? []), ...(cfg.attack.ours ?? [])]);
  const first = new Map();
  for (const s of sigs) {
    const t = await source.tx(s);
    if (!t?.ok) continue;
    for (const [a, d] of Object.entries(t.deltas ?? {})) {
      if (d <= 0 || a === t.feePayer || skip.has(a) || first.has(a)) continue;
      first.set(a, { wallet: a, time: t.time, lamports: d, sig: t.sig });
    }
  }
  const out = [];
  for (const e of first.values()) { const acct = await source.account(e.wallet); if (acct?.owner === SYSTEM) out.push(e); }
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const cfg = JSON.parse(readFileSync(flag('cfg'), 'utf8'));
  const source = rpcSource({ url: resolveRpcUrl({ rpcEnv: flag('rpc-env'), env: process.env }), cacheDir: flag('cache') ?? 'D:/Protocol-01-HQ/forensics-cache', minIntervalMs: 40, snapshot: cfg.snapshot });
  const held = JSON.parse(readFileSync(join(flag('view'), 'held.json'), 'utf8'));
  const cases = Array.isArray(held) ? held : held.cases;
  const exits = await chainExits({ source, cfg });
  const truth = flag('truth') ? JSON.parse(readFileSync(flag('truth'), 'utf8')) : null;
  const rows = [];
  for (const c of cases) {
    if (!c.amount) continue;
    const ts = (await Promise.all(c.txs.map((s) => source.tx(s)))).filter((t) => t?.ok && !c.self.includes(t.feePayer));
    if (!ts.length) continue;
    const t0 = Math.max(...ts.map((t) => t.time));
    const a3 = huntExit({ amount: c.amount, fee: Number(c.fee ?? 0), t0, exits });
    const wide = huntExit({ amount: c.amount, fee: Number(c.fee ?? 0), t0, exits, windowS: 7 * 3600, floorS: 0 });
    const row = { case: c.case, amount: c.amount, t0: new Date(t0 * 1000).toISOString(), a3Set: a3.set.length, wideSet: wide.set.length, a3Top: a3.ranked.slice(0, 3), wideTop: wide.ranked.slice(0, 3) };
    if (truth) {
      const payee = truth.cases[c.case]?.receiver;
      const own = (l) => { const i = l.findIndex((w) => truth.owners[w] === payee); return i < 0 ? null : i + 1; };
      Object.assign(row, { payee, a3Rank: own(a3.ranked), wideRank: own(wide.ranked), payeeExits: exits.filter((e) => truth.owners[e.wallet] === payee).map((e) => ({ wallet: e.wallet, at: new Date(e.time * 1000).toISOString(), lamports: e.lamports, afterS: e.time - t0 })) });
    }
    rows.push(row);
  }
  writeFileSync(flag('out'), JSON.stringify({ exits: exits.length, rows }, null, 1));
  const hit = rows.filter((r) => r.payeeExits?.length);
  console.log(`exit hunt: ${exits.length} exit wallets on devnet since notBefore; ${rows.length} payments; with a payee exit ${hit.length}: ${hit.map((r) => `${r.case} a3 ${r.a3Rank ?? '-'}/${r.a3Set} wide ${r.wideRank ?? '-'}/${r.wideSet}`).join('; ')}`);
}

if (process.argv[1]?.endsWith('exithunt.mjs')) main().catch((e) => { console.error(`error: ${String(e.message).replace(/api-key=[^&\s"]+/g, 'api-key=<redacted>')}`); process.exit(2); });
