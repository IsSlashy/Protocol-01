#!/usr/bin/env node
/**
 * receiver-forensics: can a receiver find the sender (or a sender the receiver,
 * or an observer either)? READ-ONLY on chain: sends no transaction.
 *
 *   split  --scenario <file> --out <dir>
 *   attack --view <dir>/<viewpoint>-view --out <results.json> [--rpc-env <VAR> --cache <dir>]
 *   score  --results <results.json> --truth <dir>/ground-truth/truth.json --out <scores.json>
 *
 * attack reads ONLY its view folder and the chain (local records in the view, or
 * the RPC with every answer cached on disk); it refuses a path naming ground truth.
 * The URL comes from the variable named by --rpc-env and is never printed.
 * Exit codes: 0 done; 2 usage or read error. Never pipe it (deposit-walk.mjs).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { attack } from './forensics/attack.mjs';
import { localSource, rpcSource } from './forensics/source.mjs';
import { split } from './forensics/views.mjs';
import { redactUrls, resolveRpcUrl } from './lib/rpc.mjs';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const json = (p) => JSON.parse(readFileSync(p, 'utf8'));

export function refuseTruth(p) {
  if (/ground-truth|truth\.json/i.test(String(p))) throw new Error(`the attacker never reads ground truth: ${p}`);
  return p;
}

export async function runAttack({ view, rpcEnv, cache, env = process.env, onCase }) {
  refuseTruth(view);
  const pub = json(refuseTruth(join(view, 'public.json')));
  const held = json(refuseTruth(join(view, 'held.json')));
  const viewpoint = /(receiver|sender|observer)-view/.exec(view)?.[1];
  if (!viewpoint) throw new Error('the view folder must be <receiver|sender|observer>-view');
  const source = pub.chain === 'rpc'
    ? rpcSource({ url: resolveRpcUrl({ rpcEnv, env }), cacheDir: refuseTruth(cache ?? 'D:/Protocol-01-HQ/forensics-cache'), minIntervalMs: pub.cfg.minIntervalMs ?? 40, snapshot: pub.cfg.snapshot ?? null })
    : localSource(json(refuseTruth(join(view, pub.chain))));
  const out = [];
  for (const h of held) {
    const r = await attack({ viewpoint, held: h, source, cfg: pub.cfg });
    out.push(r);
    onCase?.(r);
  }
  return { results: out, stats: source.stats() };
}

async function main() {
  if (cmd === 'split') {
    const s = flag('scenario');
    const r = split(json(s), s, flag('out'));
    console.log(`views: ${r.views.join(', ')}\ntruth: ${r.truth}`);
  } else if (cmd === 'attack') {
    const { results, stats } = await runAttack({
      view: flag('view'), rpcEnv: flag('rpc-env'), cache: flag('cache'),
      onCase: (r) => console.log(`case ${r.case}: ${Object.values(r.sides).map((s) => `${s.side} U=${s.universe} structural=${s.structuralSet} testSetup=${s.testSetupSet ?? 0} statistical=${s.statisticalSet} combined=${s.combined} bits=${s.bitsLost.toFixed(2)} deepest=${s.perMethod.funding?.deepest ?? '-'}`).join(' | ')} ms=${r.ms}`),
    });
    writeFileSync(flag('out'), JSON.stringify({ results, stats }));
    console.log(`rpc/reads: ${JSON.stringify(stats.perMethod ? { requests: stats.requests, cacheHits: stats.cacheHits } : stats)}`);
  } else if (cmd === 'v1-scenario') {
    // the truth builder for our v1 devnet bench runs (reads the chain; the attacker never runs this)
    const { buildV1Scenario } = await import('./forensics/v1scenario.mjs');
    const source = rpcSource({ url: resolveRpcUrl({ rpcEnv: flag('rpc-env'), env: process.env }), cacheDir: flag('cache') ?? 'D:/Protocol-01-HQ/forensics-cache', minIntervalMs: 40 });
    const { scenario, stats } = await buildV1Scenario({ runsDir: flag('runs'), source });
    writeFileSync(flag('out'), JSON.stringify(scenario, null, 1));
    console.log(`v1 scenario: ${JSON.stringify(stats)}; rpc ${JSON.stringify({ requests: source.stats().requests, cacheHits: source.stats().cacheHits })}`);
  } else if (cmd === 'wp10-scenario') {
    // WP10's v2 devnet flows -> scenario; then `split` gives the view folders and the ground truth apart
    const { buildWp10Scenario, programsFromDeploy } = await import('./forensics/wp10scenario.mjs');
    const flows = readFileSync(flag('flows'), 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
    const programs = flag('programs') ? flag('programs').split(',') : programsFromDeploy(readFileSync(flag('deploy'), 'utf8'));
    const sc = buildWp10Scenario({ flows, programs, infra: (flag('infra') ?? '').split(',').filter(Boolean), chain: flag('chain') ?? 'rpc' });
    writeFileSync(flag('out'), JSON.stringify(sc, null, 1));
    console.log(`wp10 scenario: ${sc.cases.length} flows, programs ${programs.length}`);
  } else if (cmd === 'score') {
    const { score } = await import('./forensics/score.mjs');
    const rows = score(json(flag('results')).results, json(flag('truth')));
    writeFileSync(flag('out'), JSON.stringify(rows, null, 1));
    for (const r of rows) console.log(`${r.case} ${r.viewpoint}/${r.side}: ${r.cls} rank=${r.rank} structuralLink=${r.structuralLink} testSetupPath=${r.testSetupPath} U=${r.universe} combined=${r.combined} bits=${r.bitsLost}${r.control ? ` control=${r.control}` : ''}`);
  } else {
    console.error('usage: receiver-forensics.mjs split|attack|score ...');
    process.exit(2);
  }
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/').replace(/^\//, '')}` || process.argv[1]?.endsWith('receiver-forensics.mjs')) {
  main().catch((e) => { console.error(`error: ${redactUrls(e.message)}`); process.exit(2); });
}
