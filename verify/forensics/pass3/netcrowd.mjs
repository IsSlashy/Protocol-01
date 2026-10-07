/**
 * Forensics pass 3, SCORER beside net/netscore.mjs (reads the network truth): for each captured flow and party, how many
 * actor IPs were active at all around the landing, where the payer and the payee rank by request volume among THOSE
 * (a rank among 27 IPs means little when 3 were awake), and what the payee's requests after the landing were (a
 * protocol fetch or a page reload by the test driver).
 *   node verify/forensics/pass3/netcrowd.mjs --view <pass3/operator-view> --truth <ground-truth/pass3/net-truth.json> --out <file>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function crowdRows({ rows, truth, landed, preS = 120, postS = 120 }) {
  const ipOf = Object.fromEntries(Object.entries(truth.ipToActor).map(([ip, a]) => [a, ip]));
  const out = [];
  for (const p of truth.payments) {
    const L = landed[p.ids[0]]; if (!L) continue;
    for (const party of ['rpc', 'site']) {
      const pr = rows.filter((r) => r.party === party && r.ip.startsWith('ip-'));
      const win = (a, b) => { const m = new Map(); for (const r of pr) if (r.t >= a && r.t < b) m.set(r.ip, (m.get(r.ip) ?? 0) + 1); return m; };
      const before = win(L - preS * 1000, L); const after = win(L, L + postS * 1000);
      const rank = (m, ip) => { const s = [...m].sort((x, y) => y[1] - x[1]).map(([i]) => i); const k = s.indexOf(ip); return k < 0 ? null : k + 1; };
      const payee = p.payee ? ipOf[p.payee] : null;
      const what = payee ? Object.entries(pr.filter((r) => r.ip === payee && r.t >= L && r.t < L + postS * 1000).reduce((m, r) => ((m[r.what] = (m[r.what] ?? 0) + 1), m), {})).sort((a, b) => b[1] - a[1]).slice(0, 4) : [];
      out.push({ flow: p.id, kind: p.kind, party, activeBefore: before.size, activeAfter: after.size, payerRankBefore: rank(before, ipOf[p.payer]), payerReqBefore: before.get(ipOf[p.payer]) ?? 0,
        payeeRankAfter: payee ? rank(after, payee) : null, payeeReqAfter: payee ? after.get(payee) ?? 0 : null, payeeTopAfter: what });
    }
  }
  return out;
}

if (process.argv[1]?.endsWith('netcrowd.mjs')) {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const rows = readFileSync(join(flag('view'), 'requests.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const truth = JSON.parse(readFileSync(flag('truth'), 'utf8'));
  const index = JSON.parse(readFileSync(flag('index'), 'utf8'));
  const landed = Object.fromEntries(index.rows.map((r) => [r.sig, r.time * 1000]));
  const res = crowdRows({ rows, truth, landed });
  writeFileSync(flag('out'), JSON.stringify(res, null, 1));
  for (const r of res) console.log(`${r.flow.padEnd(18)} ${r.party.padEnd(4)} active ${r.activeBefore}/${r.activeAfter} payer#${r.payerRankBefore} (${r.payerReqBefore}) payee#${r.payeeRankAfter} (${r.payeeReqAfter}) ${r.payeeTopAfter.map(([w, n]) => `${w.slice(0, 40)}x${n}`).join(', ')}`);
}
