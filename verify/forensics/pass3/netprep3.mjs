/**
 * Forensics pass 3, TRUTH BUILDER for the RPC and operator viewpoint (point 56) from the browser captures of 2026-10-07
 * (launch-browser/<run>/net<suffix>/browser-<actor>.jsonl). Same output contract as net/netprep.mts (operator-view/requests.jsonl:
 * { t, party, ip, what, ids } with one IP pseudonym per actor), so net/netview.mjs and net/netscore.mjs run unchanged.
 * Parties: 'rpc' (every browser request or WebSocket message to *.helius-rpc.com) and 'site' (every browser request to the
 * app's /api/ on a Vercel deploy, styx.cash or the local dev server). A sealed OHTTP body (/api/v2/ohttp, /api/v2/ohttp-read)
 * gives the site no ids: only its route, size and time. NOT captured, so absent: the worker's side (what it decrypts, with
 * no client IP) and any server log; the founder's own browser. Every actor ran on one machine: the pseudonyms stand for
 * the distinct IPs real users would have.
 *   node verify/forensics/pass3/netprep3.mjs --captures <launch-browser dir> --manifest <net-flows.json> --index <chain-index.json>
 *        --view <pass3/operator-view> --gt <ground-truth/pass3/net-truth.json>
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const B58 = /[1-9A-HJ-NP-Za-km-z]{32,88}/g;
const HEX = /\b[0-9a-f]{64}\b/g;
const SEALED = /\/api\/v2\/ohttp(-read)?$/;

export function partyOf(url) {
  if (/helius-rpc\.com/.test(url)) return 'rpc';
  if (/^https?:\/\/[^/]+\/api\//.test(url) && /vercel\.app|styx\.cash|localhost:3040/.test(url)) return 'site';
  return null;
}

export function rowOf(r, ip) {
  const url = String(r.url ?? '').replace(/api-key=[^&\s"]*/g, '').replace(/x-vercel-[a-z-]+=[^&]*/g, '');
  const party = partyOf(url); if (!party) return null;
  const path = url.replace(/^\w+:\/\/[^/]+/, '').replace(/\?.*$/, '');
  const ids = new Set();
  let what = `${r.method ?? r.kind} ${path}`;
  if (party === 'rpc') {
    try { const j = JSON.parse(r.body ?? ''); what = Array.isArray(j) ? j.map((x) => x.method).join('+') : j.method ?? what; } catch { /* not json */ }
    for (const m of `${url} ${r.body ?? ''}`.match(B58) ?? []) ids.add(m);
    for (const m of (r.body ?? '').match(HEX) ?? []) ids.add(m);
  } else if (SEALED.test(path)) {
    what = `${what} sealed ${r.bodyLen ?? r.bytes ?? '?'} B`;
  } else {
    const q = url.split('?')[1] ?? ''; if (q) what = `${what}?${q.split('&').map((x) => x.split('=')[0]).join('&')}`;
    for (const m of `${q} ${r.body ?? ''}`.match(B58) ?? []) ids.add(m);
  }
  return { t: Number(r.t), party, ip, what, ids: [...ids] };
}

function* captures(root) {
  for (const run of readdirSync(root)) {
    const d = join(root, run); if (!statSync(d).isDirectory()) continue;
    for (const n of readdirSync(d).filter((x) => x.startsWith('net'))) {
      const nd = join(d, n); if (!statSync(nd).isDirectory()) continue;
      for (const f of readdirSync(nd).filter((x) => /^browser-.+\.jsonl$/.test(x))) yield { run, file: join(nd, f), actor: `${run}/${f.slice(8, -6)}` };
    }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const salt = randomBytes(16).toString('hex');
  const ipOf = new Map(); const pseudo = (a) => { if (!ipOf.has(a)) ipOf.set(a, `ip-${createHash('sha256').update(salt + a).digest('hex').slice(0, 6)}`); return ipOf.get(a); };
  const out = []; const per = {};
  for (const c of captures(flag('captures'))) {
    for (const l of readFileSync(c.file, 'utf8').split('\n')) {
      if (!l.trim()) continue; let r; try { r = JSON.parse(l); } catch { continue; }
      if (r.kind === 'ws-open' || r.kind === 'note') continue;
      const row = rowOf(r, pseudo(c.actor)); if (!row) continue;
      out.push(row); per[c.actor] ??= { rpc: 0, site: 0, sealed: 0 }; per[c.actor][row.party]++; if (/sealed/.test(row.what)) per[c.actor].sealed++;
    }
  }
  out.sort((a, b) => a.t - b.t);
  mkdirSync(flag('view'), { recursive: true });
  writeFileSync(join(flag('view'), 'requests.jsonl'), out.map((x) => JSON.stringify(x)).join('\n') + '\n');
  // ground truth: the flows of the captured actors, their wallets, the IP map
  const m = JSON.parse(readFileSync(flag('manifest'), 'utf8'));
  const rows = JSON.parse(readFileSync(flag('index'), 'utf8')).rows;
  const full = (p) => rows.find((r) => r.sig.startsWith(p))?.sig ?? p;
  const payments = m.flows.map((f) => ({ id: f.id, kind: f.kind, payer: f.payer, payee: f.payee, ids: [full(f.sig)] }));
  writeFileSync(flag('gt'), JSON.stringify({ ipToActor: Object.fromEntries([...ipOf].map(([a, i]) => [i, a])), actors: m.actors, payments, perActor: per, notLanded: m.notLanded ?? [] }, null, 1));
  console.log(`operator view: ${out.length} requests (${out.filter((x) => x.party === 'rpc').length} rpc, ${out.filter((x) => x.party === 'site').length} site, ${out.filter((x) => /sealed/.test(x.what)).length} sealed) from ${ipOf.size} actor IPs; ${payments.length} flows`);
}

if (process.argv[1]?.endsWith('netprep3.mjs')) main().catch((e) => { console.error(`error: ${e.message}`); process.exit(2); });
