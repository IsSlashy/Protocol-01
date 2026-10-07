/**
 * TRUTH BUILDER for forensics pass 2 (not the attacker): the pass-1 flows (WP10, WP10b, WP10c l42 and l44), the
 * WP10d coverage flows (the 14 payments after the WP10c repair, the Railway flows of wallet D, migrate_v1), the WP10d
 * browser-path flows (payments, link, redemption, two exits), the WP10e bearer link and its redemption, the on-chain
 * multi-hop control and the v1 withdrawals.
 *   node verify/forensics/pass2scenario.mjs --flows a.jsonl,b.jsonl,... --wp10c <logs/v2f-wp10c/live> --cfg <cfg.json>
 *        --rpc-env <VAR> --out <scenario.json>
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rpcSource } from './source.mjs';
import { buildWp10Scenario } from './wp10scenario.mjs';
import { wp10cFlows, crankControl } from './finalscenario.mjs';
import { resolveRpcUrl } from '../lib/rpc.mjs';

const lines = (p) => readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

/**
 * One flows line -> the scenario contract. The bench is person A's identity (pass 1): a flow whose only sender wallet
 * is the bench is person A's; a person merely FUNDED by the bench (P of WP10d, test setup) does not own the bench.
 * WP10d exits and the redemption become origin cases aimed at the original payer (points 39 and 41).
 * prep: Map S<i> -> { wallet, sig } for the WP10c one-time deposit addresses. Returns null for a flow with no tx.
 */
export function normalizeFlow(f, { bench, prep = new Map(), amounts = {}, prefixes = {} }) {
  if (!f.txs?.length) return null;
  const g = structuredClone(f);
  // person names are per run (WP10b and WP10d both have an R1): a run's prefix keeps them apart in the ground truth
  for (const [p, pre] of Object.entries(prefixes)) if (g.id.startsWith(p)) for (const side of [g.sender, g.receiver, g.origin]) if (side?.person) side.person = `${pre}${side.person}`;
  const s = g.sender ?? {};
  const m = /^S(\d+)$/.exec(s.person ?? '');
  if (m && !(s.wallets ?? []).length && prep.has(Number(m[1]))) { const d = prep.get(Number(m[1])); s.wallets = [d.wallet]; s.txs = [d.sig]; }
  if ((s.wallets ?? []).length === 1 && s.wallets[0] === bench) s.person = 'A';
  else s.wallets = (s.wallets ?? []).filter((w) => w !== bench);
  if (/^bench/.test(g.receiver?.person ?? '')) g.receiver.person = s.person;
  for (const [p, v] of Object.entries(amounts)) if (g.amount == null && g.id.startsWith(p)) g.amount = v;
  g.sender = s;
  if (!g.origin && g.kind === 'exit') {
    const exitW = (g.given ?? [])[0];
    const holder = g.receiver.person;
    g.origin = { person: s.person, wallets: s.wallets, txs: s.txs ?? [] };
    g.sender = { person: holder, wallets: [] };
    g.receiver = { person: `${holder}-exit`, wallets: [exitW] };
  } else if (!g.origin && g.kind === 'claim-redeem') {
    const key = (g.given ?? [])[0];
    g.origin = { person: s.person, wallets: s.wallets, txs: s.txs ?? [] };
    g.sender = { person: g.receiver.person, wallets: [], claimKey: key };
    delete g.receiver;
  }
  return g;
}

function prepMap(dir) {
  const prep = new Map();
  for (const f of readdirSync(dir).filter((x) => /^l\d+-prep\d*\.jsonl$/.test(x))) {
    for (const l of lines(join(dir, f))) { const m = /^S(\d+) deposit (\d+)$/.exec(l.what ?? ''); if (m && l.ok) prep.set(Number(m[1]), { sig: l.sig }); }
  }
  return prep;
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const cfg = JSON.parse(readFileSync(flag('cfg'), 'utf8'));
  const source = rpcSource({ url: resolveRpcUrl({ rpcEnv: flag('rpc-env'), env: process.env }), cacheDir: flag('cache') ?? 'D:/Protocol-01-HQ/forensics-cache', minIntervalMs: cfg.minIntervalMs ?? 40, snapshot: cfg.snapshot });
  const k = cfg.keys;
  const prep = prepMap(flag('wp10c'));
  for (const [i, d] of prep) { const t = await source.tx(d.sig); d.wallet = t?.feePayer ?? null; if (!d.wallet) prep.delete(i); }
  const raw = flag('flows').split(',').flatMap(lines);
  const flows = []; const dropped = [];
  for (const f of raw) { const g = normalizeFlow(f, { bench: k.bench, prep, amounts: cfg.amounts ?? {}, prefixes: cfg.personPrefixes ?? {} }); if (g) flows.push(g); else dropped.push(f.id); }
  const c = await wp10cFlows({ dir: flag('wp10c'), source, relayer: k.relayerLocal, zk: k.zk, pays: (flag('pays') ?? 'l42,l44').split(',') });
  const ctl = await crankControl({ source, crank: k.crank, zk: k.zk });
  const v1 = (cfg.v1After ?? []).map((sig, i) => ({ id: `v1-after-upgrade-${i + 1}`, kind: 'control', control: 'v1-bench-harness', txs: [sig], amount: null, fee: 0, sender: { person: 'A', wallets: [] } }));
  const ids = new Set(); const all = [];
  for (const f of [...flows, ...c.flows, ...(ctl ? [ctl] : []), ...v1]) { if (ids.has(f.id)) { dropped.push(`dup ${f.id}`); continue; } ids.add(f.id); all.push(f); }
  const sc = buildWp10Scenario({ flows: all, programs: cfg.programs, infra: cfg.infra, chain: 'rpc', cfg: cfg.attack });
  sc.truth.owners[k.bench] = 'A';
  writeFileSync(flag('out'), JSON.stringify(sc, null, 1));
  console.log(`pass-2 scenario: ${sc.cases.length} cases (${flows.length} from flows files, ${c.flows.length} WP10c, control ${ctl ? 1 : 0}, v1 ${v1.length}); dropped ${JSON.stringify(dropped)}; WP10c misses ${c.misses.length}; rpc ${JSON.stringify({ requests: source.stats().requests, cacheHits: source.stats().cacheHits })}`);
}

if (process.argv[1]?.endsWith('pass2scenario.mjs')) main().catch((e) => { console.error(`error: ${String(e.message).replace(/api-key=[^&\s"]+/g, 'api-key=<redacted>')}`); process.exit(2); });
