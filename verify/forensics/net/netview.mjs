/**
 * Founder point 56, ATTACKER for the fourth viewpoint: each party (the RPC provider, Vercel, the worker) holds only the
 * requests it received (operator-view/requests.jsonl: time, IP, what, payload ids) plus the public chain. Per landed
 * v2 flow of the capture window it names:
 *   - submitter IPs: an IP that sent a datum of the flow (a nullifier, a commitment, an account of its own) BEFORE the
 *     flow's first transaction landed (only the submitter knows it then);
 *   - follower IPs: an IP that asked for a datum of the flow after it landed, when not every IP asked for it;
 *   - each IP's wallets: base58 ids that only this IP sent to the party and that the chain shows are wallets;
 *   - timing: browser IPs ranked by how much busier they were than their own average just before the flow (submitter)
 *     and just after it (follower).
 * It reads no ground truth.
 *   node verify/forensics/net/netview.mjs --view <operator-view> --cfg <pass2-cfg.json> --rpc-env <VAR> --out <file>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rpcSource } from '../source.mjs';
import { resolveRpcUrl } from '../../lib/rpc.mjs';

const SYSTEM = '11111111111111111111111111111111';
const PRE_S = 180; const POST_S = 600;

/** union of a window's pool transactions into flows: two transactions sharing an account that no third one names */
export function groupFlows(txs) {
  const by = new Map();
  for (const t of txs) for (const a of t.keys) { if (a === t.feePayer) continue; if (!by.has(a)) by.set(a, []); by.get(a).push(t.sig); }
  const parent = new Map(txs.map((t) => [t.sig, t.sig]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const own = new Map();
  for (const [a, sigs] of by) if (sigs.length === 2) { parent.set(find(sigs[0]), find(sigs[1])); for (const s of sigs) { if (!own.has(s)) own.set(s, []); own.get(s).push(a); } }
  const groups = new Map();
  for (const t of txs) { const r = find(t.sig); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(t); }
  return [...groups.values()].map((g) => ({ sigs: g.map((t) => t.sig), first: Math.min(...g.map((t) => t.time)), last: Math.max(...g.map((t) => t.time)), own: [...new Set(g.flatMap((t) => own.get(t.sig) ?? []))], txs: g }));
}

/** every 32-byte window of the flow's instruction data, as hex: a nullifier or commitment the operator holds matches */
function windows(flow) {
  const out = new Set();
  for (const t of flow.txs) for (const ix of t.ixs ?? []) { const h = Buffer.from(ix.data).toString('hex'); for (let i = 0; i + 64 <= h.length; i += 2) out.add(h.slice(i, i + 64)); }
  return out;
}

export function attackNet({ rows, flows, wallets }) {
  const parties = [...new Set(rows.map((r) => r.party))];
  const browser = (ip) => ip.startsWith('ip-');
  const res = [];
  const ips = [...new Set(rows.map((r) => r.ip).filter(browser))];
  const span = rows.reduce((m, r) => ({ min: Math.min(m.min, r.t), max: Math.max(m.max, r.t) }), { min: Infinity, max: -Infinity });
  for (const party of parties) {
    const pr = rows.filter((r) => r.party === party);
    const idx = new Map();
    for (const r of pr) for (const id of r.ids) { if (!idx.has(id)) idx.set(id, []); idx.get(id).push(r); }
    const pIps = [...new Set(pr.map((r) => r.ip).filter(browser))];
    // an IP's wallets at this party: ids only this IP sent, that the chain shows as wallets
    const ipWallets = {};
    for (const [id, rs] of idx) { const who = [...new Set(rs.map((r) => r.ip))]; if (who.length === 1 && browser(who[0]) && wallets.has(id)) (ipWallets[who[0]] ??= []).push(id); }
    const times = new Map(pIps.map((ip) => [ip, pr.filter((r) => r.ip === ip).map((r) => r.t).sort((a, b) => a - b)]));
    const rate = new Map(pIps.map((ip) => [ip, times.get(ip).length / Math.max(1, (span.max - span.min) / 1000)]));
    const lb = (xs, v) => { let lo = 0, hi = xs.length; while (lo < hi) { const m = (lo + hi) >> 1; if (xs[m] < v) lo = m + 1; else hi = m; } return lo; };
    const busy = (ip, a, b) => (lb(times.get(ip), b) - lb(times.get(ip), a)) / Math.max(1e-9, rate.get(ip) * (b - a) / 1000);
    const hexKeys = [...idx.keys()].filter((k) => /^[0-9a-f]{64}$/.test(k));
    for (const f of flows) {
      if (f.last * 1000 + POST_S * 1000 < span.min || f.first * 1000 - PRE_S * 1000 > span.max) continue;
      const ids = new Set([...f.sigs, ...f.own]); const win = windows(f);
      const sub = new Map(); const fol = new Map();
      for (const id of new Set([...ids, ...hexKeys.filter((k) => win.has(k))])) {
        const rs = idx.get(id); if (!rs) continue;
        const askers = new Set(rs.map((r) => r.ip).filter(browser));
        for (const r of rs) {
          if (!browser(r.ip)) continue;
          if (r.t < f.first * 1000) { if (!sub.has(r.ip)) sub.set(r.ip, []); sub.get(r.ip).push(`${r.what} at ${new Date(r.t).toISOString()} carried ${id.slice(0, 16)}`); }
          else if (r.t <= f.last * 1000 + POST_S * 1000 && askers.size < pIps.length) { if (!fol.has(r.ip)) fol.set(r.ip, []); fol.get(r.ip).push(`${r.what} at ${new Date(r.t).toISOString()} asked ${id.slice(0, 16)} (${askers.size} of ${pIps.length} IPs)`); }
        }
      }
      const inCapture = f.first * 1000 >= span.min && f.last * 1000 <= span.max;
      const rank = (a, b) => pIps.map((ip) => ({ ip, score: Number(busy(ip, a, b).toFixed(2)) })).sort((x, y) => y.score - x.score);
      res.push({
        party, flow: f.sigs, first: f.first, last: f.last, inCapture,
        submitterIps: [...sub].map(([ip, ev]) => ({ ip, evidence: ev.slice(0, 3) })),
        followerIps: [...fol].map(([ip, ev]) => ({ ip, evidence: ev.slice(0, 3) })),
        timingSubmitter: inCapture ? rank(f.first * 1000 - PRE_S * 1000, f.last * 1000 + 1) : [],
        timingFollower: inCapture ? rank(f.last * 1000, f.last * 1000 + POST_S * 1000) : [],
      });
    }
    res.push({ party, ipWallets, ips: pIps.length });
  }
  return res;
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const cfg = JSON.parse(readFileSync(flag('cfg'), 'utf8'));
  const source = rpcSource({ url: resolveRpcUrl({ rpcEnv: flag('rpc-env'), env: process.env }), cacheDir: flag('cache') ?? 'D:/Protocol-01-HQ/forensics-cache', minIntervalMs: 40, snapshot: cfg.snapshot });
  const rows = readFileSync(join(flag('view'), 'requests.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const t0 = rows.reduce((m, r) => Math.min(m, r.t), Infinity) / 1000; const t1 = rows.reduce((m, r) => Math.max(m, r.t), -Infinity) / 1000;
  const h = await source.history(cfg.keys.zk, { cap: cfg.attack.listCap });
  const sigs = h.filter((s) => s.ok && s.time >= t0 - 3600 && s.time <= t1 + 3600).map((s) => s.sig);
  await source.prefetch(sigs, 16);
  const txs = (await Promise.all(sigs.map((s) => source.tx(s)))).filter((t) => t?.ok);
  const flows = groupFlows(txs);
  // wallet check for ids sent by one browser IP only (personal): a system-owned account or a signer seen on chain
  const solo = new Map();
  for (const r of rows) if (r.ip.startsWith('ip-')) for (const id of r.ids) if (id.length >= 32 && id.length <= 44) { if (!solo.has(id)) solo.set(id, new Set()); solo.get(id).add(r.ip); }
  const infra = new Set([...(cfg.infra ?? []), ...(cfg.programs ?? []), SYSTEM]);
  const wallets = new Set();
  for (const [id, s] of solo) {
    if (s.size !== 1 || infra.has(id)) continue;
    const a = await source.account(id).catch(() => null);
    if (a?.owner === SYSTEM) wallets.add(id);
  }
  const out = attackNet({ rows, flows, wallets });
  writeFileSync(flag('out'), JSON.stringify({ window: [new Date(t0 * 1000).toISOString(), new Date(t1 * 1000).toISOString()], flows: flows.length, walletsChecked: [...solo.values()].filter((s) => s.size === 1).length, wallets: wallets.size, results: out, rpc: source.stats().requests }, null, 1));
  console.log(`netview: ${rows.length} requests, ${flows.length} flows in window, ${wallets.size} personal wallets; rpc ${JSON.stringify(source.stats().requests)}`);
}

if (process.argv[1]?.endsWith('netview.mjs')) main().catch((e) => { console.error(`error: ${String(e.message).replace(/api-key=[^&\s"]+/g, 'api-key=<redacted>')}`); process.exit(2); });
