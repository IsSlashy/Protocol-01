/**
 * Builds the v1 devnet scenario from our own bench runs (docs/bench/2026-09-23): the cases (what each viewpoint
 * holds) and, apart, the ground truth (who paid whom). This is the TRUTH BUILDER, not the attacker: it may read
 * whatever we know about our own runs. The attacker later reads only the split view folders.
 *
 * Ground truth: the bench key paid every withdrawal of the withdrawal run to its own re-derivable payee; a pool
 * depositor belongs to the bench (or the authority) when its funder is that key; the payee belongs to the bench.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const BENCH = '5ZyYaB8r29K1Mjm8nuEYy7AkNQREwyAsHpb8HSHLcoS9';
export const AUTHORITY = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
export const V1_POOLS = { '6NUS4E5PhQLxnYca6mCVGs3HcwXcgF1qEZtzm392jrBS': 1_000_000_000, HfSsGRgVFJGBiiEtRXrHocNPw5dyTQ78hEZH8GWpXaAG: 100_000_000 };
export const ZK_SHIELDED = 'GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c';

/** "withdrawal run 3: sigA sigB" -> [{ label, sigs }] */
export function parseSignatures(text, flow) {
  return text.split(/\r?\n/).map((l) => /^(.+?):\s+(.+)$/.exec(l.trim())).filter((m) => m && m[1].startsWith(flow))
    .map((m) => ({ label: m[1], sigs: m[2].split(/\s+/).filter(Boolean) }));
}

/** The payout of a withdrawal: the pool loses lamports; the payee is the wallet credited the most. */
export function payoutOf(t) {
  if (!t?.deltas) return null;
  const pool = Object.keys(V1_POOLS).find((p) => (t.deltas[p] ?? 0) < 0);
  if (!pool) return null;
  const created = new Set(t.created.map((c) => c.account));
  const gains = Object.entries(t.deltas).filter(([a, v]) => v > 0 && !created.has(a) && a !== t.feePayer).sort((a, b) => b[1] - a[1]);
  return gains.length ? { pool, payee: gains[0][0], lamports: gains[0][1] } : null;
}

/** The first account that sent lamports to `addr` (oldest history first, bounded scan). */
async function firstFunder(source, addr) {
  const h = await source.history(addr, { cap: 1000 });
  if (h.truncated) return null;
  for (const s of h.slice(0, 10)) {
    const t = await source.tx(s.sig);
    const x = t?.transfers.find((y) => y.to === addr && y.from !== addr);
    if (x) return x.from;
  }
  return null;
}

export async function buildV1Scenario({ runsDir, source, windowS = 200 * 86_400 }) {
  const runs = parseSignatures(readFileSync(join(runsDir, 'run-20260923T042841Z', 'signatures.txt'), 'utf8'), 'withdrawal run');
  const cases = []; const truthCases = {}; const owners = { [BENCH]: 'bench', [AUTHORITY]: 'authority' };
  const skipped = [];
  for (const r of runs) {
    let w = null;
    for (const sig of r.sigs) { const t = await source.tx(sig); const p = payoutOf(t); if (p) { w = { sig, t, p }; break; } }
    if (!w) { skipped.push(r.label); continue; }
    const id = r.label.replace(/^withdrawal run /, 'W').replace(/\s+/g, '');
    owners[w.p.payee] = 'bench';
    cases.push({ id, receiver: { txs: [w.sig], amount: w.p.lamports, fee: 0, self: [w.p.payee] }, observer: { txs: [w.sig] } });
    truthCases[id] = { sender: 'bench', receiver: 'bench', kind: 'v1 withdrawal', amount: String(w.p.lamports) };
  }
  // the owner of every pool depositor of the window, by its funder (what we know of our own bench runs)
  const pools = Object.keys(V1_POOLS);
  const seen = new Set(); let depositors = 0;
  for (const pool of pools) {
    for (const s of await source.history(pool, { cap: 2000 })) {
      if (seen.has(s.sig) || !s.ok) continue;
      seen.add(s.sig);
      const t = await source.tx(s.sig);
      if (!t?.deltas || (t.deltas[pool] ?? 0) <= 0 || (t.deltas[t.feePayer] ?? 0) > -V1_POOLS[pool]) continue;
      depositors++;
      if (owners[t.feePayer]) continue;
      const f = await firstFunder(source, t.feePayer);
      if (f === BENCH) owners[t.feePayer] = 'bench';
      else if (f === AUTHORITY) owners[t.feePayer] = 'authority';
    }
  }
  const cfg = {
    programs: [ZK_SHIELDED], depositIx: [], v1Pools: V1_POOLS, listAccounts: pools, listCap: 2000,
    infra: [], windowS, maturityS: 0, timingWindowS: 6 * 3600, hubMin: 3, fundingDepth: 2, directHistoryCap: 1000, minIntervalMs: 40,
  };
  return { scenario: { chain: 'rpc', public: { cfg }, cases, truth: { owners, cases: truthCases } }, stats: { cases: cases.length, skipped, depositors, owned: Object.values(owners).filter((o) => o === 'bench').length } };
}
