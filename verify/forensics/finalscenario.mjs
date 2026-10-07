/**
 * TRUTH BUILDER for the final pass (not the attacker): WP10 and WP10b flows (flows-wp10.jsonl), the WP10c relayed
 * payments rebuilt from their ground-truth records (sender S<i> paid in l*-pay-*.json, its one-time deposit address from
 * the prep logs, the flow's transactions found on chain from the landing slot and the relayer key), the on-chain
 * multi-hop control (our crank key funded by the relayer, funded by the bench) and the v1 withdrawals after the upgrade.
 *   node verify/forensics/finalscenario.mjs --flows <flows-wp10.jsonl> --wp10c <logs/v2f-wp10c/live> --cfg <cfg.json>
 *        --rpc-env <VAR> --out <scenario.json> [--pays l42,l44]
 * Reads the chain only (cached). Writes the scenario; `split` then separates the views from the ground truth.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rpcSource } from './source.mjs';
import { buildWp10Scenario } from './wp10scenario.mjs';
import { resolveRpcUrl } from '../lib/rpc.mjs';

const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const lines = (p) => readFileSync(p, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

export async function wp10cFlows({ dir, source, relayer, zk, pays }) {
  const prep = new Map();
  for (const f of readdirSync(dir).filter((x) => /^l\d+-prep\d*\.jsonl$/.test(x))) {
    for (const l of lines(join(dir, f))) { const m = /^S(\d+) deposit (\d+)$/.exec(l.what ?? ''); if (m && l.ok) prep.set(Number(m[1]), { sig: l.sig, door: Number(m[2]) }); }
  }
  const amounts = {};
  for (const f of readdirSync(dir).filter((x) => /^flood\d*\.sh$/.test(x))) {
    const s = readFileSync(join(dir, f), 'utf8'); const m = /--pay (\d+)/.exec(s); const o = /--out "\$W\\(l\d+)-pay/.exec(s);
    if (m && o) amounts[o[1]] = Number(m[1]);
  }
  const hist = await source.history(relayer, { cap: 60_000 });
  const bySlot = new Map();
  for (const s of hist) { if (!bySlot.has(s.slot)) bySlot.set(s.slot, []); bySlot.get(s.slot).push(s); }
  const flows = []; const misses = []; const used = new Set();
  const files = readdirSync(dir).filter((x) => pays.some((p) => x.startsWith(`${p}-pay-`)) && x.endsWith('.json')).sort();
  // ground truth must be exact: a payment whose recorded slot is within 5 slots of another one is left out (ambiguous)
  const okSlots = files.flatMap((f) => [].concat(JSON.parse(readFileSync(join(dir, f), 'utf8'))).filter((p) => p.ok).map((p) => Number(p.slot)));
  for (const f of files) {
    const run = f.slice(0, 3);
    for (const p of [].concat(JSON.parse(readFileSync(join(dir, f), 'utf8')))) {
      if (!p.ok) continue;
      const slot = Number(p.slot);
      if (okSlots.filter((x) => Math.abs(x - slot) <= 5).length > 1) { misses.push({ f, i: p.i, slot, ambiguous: true }); continue; }
      // the recorded slot is the one the client saw confirmed: the pool transaction landed there or a few slots before
      let pool = null;
      for (const d of [0, 1, 2, 3, 4]) {
        const near = bySlot.get(slot - d) ?? [];
        await source.prefetch(near.map((s) => s.sig));
        for (const s of near) { const t = await source.tx(s.sig); if (t?.ok && t.programs.includes(zk) && t.closes.length && !used.has(t.sig)) { pool = t; break; } }
        if (pool) { used.add(pool.sig); break; }
      }
      const dep = prep.get(p.i);
      if (!pool || !dep) { misses.push({ f, i: p.i, slot, pool: !!pool, dep: !!dep }); continue; }
      // the reservation (closed by the pool transaction): its first transaction is the flow's first
      let first = pool.slot;
      for (const c of pool.closes) { const h = await source.history(c.account, { cap: 50 }); if (h.length && h.length <= 4) first = Math.min(first, h[0].slot); }
      const range = hist.filter((s) => s.slot >= first && s.slot <= pool.slot && s.ok);
      const cand = [];
      await source.prefetch(range.map((s) => s.sig));
      for (const s of range) { const t = await source.tx(s.sig); if (t) cand.push(t); }
      const freq = new Map();
      for (const t of cand) for (const a of t.writable) if (a !== relayer) freq.set(a, (freq.get(a) ?? 0) + 1);
      const buffer = [...pool.writable].filter((a) => a !== relayer).sort((a, b) => (freq.get(b) ?? 0) - (freq.get(a) ?? 0))[0];
      const txs = cand.filter((t) => t.slot === first || t.writable.includes(buffer) || t.sig === pool.sig).map((t) => t.sig);
      const depTx = await source.tx(dep.sig);
      flows.push({ id: `wp10c-${run}-S${p.i}`, kind: 'request', txs, poolTxs: [pool.sig], amount: amounts[run] ?? null, fee: 0,
        sender: { person: `S${p.i}`, wallets: [depTx.feePayer], txs: [dep.sig] }, receiver: { person: `P-${run}-S${p.i}`, wallets: [] },
        note: `WP10c ${run}, buffer ${buffer}, ${txs.length} transactions, reservation lead ${pool.slot - first} slots` });
    }
  }
  return { flows, misses };
}

export async function crankControl({ source, crank, zk }) {
  const h = await source.history(crank, { cap: 5000 });
  for (const s of h) {
    const t = await source.tx(s.sig);
    if (t?.ok && t.feePayer === crank && t.programs.includes(zk)) {
      return { id: 'ctl-onchain-crank', kind: 'control', control: 'multi-hop-onchain', txs: [t.sig], amount: null, fee: 0, derived: [crank],
        sender: { person: 'A', wallets: [] }, note: 'our crank key (signer) <- our relayer <- the bench: the bench is person A' };
    }
  }
  return null;
}

async function main() {
  const cfg = JSON.parse(readFileSync(flag('cfg'), 'utf8'));
  const source = rpcSource({ url: resolveRpcUrl({ rpcEnv: flag('rpc-env'), env: process.env }), cacheDir: flag('cache') ?? 'D:/Protocol-01-HQ/forensics-cache', minIntervalMs: cfg.minIntervalMs ?? 40, snapshot: cfg.snapshot });
  const flows = lines(flag('flows'));
  const k = cfg.keys;
  const c = await wp10cFlows({ dir: flag('wp10c'), source, relayer: k.relayerLocal, zk: k.zk, pays: (flag('pays') ?? 'l42,l44').split(',') });
  const ctl = await crankControl({ source, crank: k.crank, zk: k.zk });
  const v1 = (cfg.v1After ?? []).map((sig, i) => ({ id: `v1-after-upgrade-${i + 1}`, kind: 'control', control: 'v1-bench-harness', txs: [sig], amount: null, fee: 0, sender: { person: 'A', wallets: [] } }));
  const all = [...flows, ...c.flows, ...(ctl ? [ctl] : []), ...v1];
  const sc = buildWp10Scenario({ flows: all, programs: cfg.programs, infra: cfg.infra, chain: 'rpc', cfg: cfg.attack });
  sc.truth.owners[k.bench] = 'A';
  writeFileSync(flag('out'), JSON.stringify(sc, null, 1));
  console.log(`final scenario: ${sc.cases.length} cases (${flows.length} WP10/WP10b, ${c.flows.length} WP10c, control ${ctl ? 1 : 0}, v1 ${v1.length}); WP10c misses ${c.misses.length} ${JSON.stringify(c.misses.slice(0, 5))}; rpc ${JSON.stringify({ requests: source.stats().requests, cacheHits: source.stats().cacheHits })}`);
}

if (process.argv[1]?.endsWith('finalscenario.mjs')) main().catch((e) => { console.error(`error: ${String(e.message).replace(/api-key=[^&\s"]+/g, 'api-key=<redacted>')}`); process.exit(2); });
