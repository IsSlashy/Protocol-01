/**
 * Scorer side: joins the three viewpoints' attack results and scores into one result file (harness-result.json).
 *   node verify/forensics/summary.mjs --dir <forensics-v2> --out <harness-result.json>
 * Reads <dir>/<viewpoint>-results.json and <dir>/<viewpoint>-scores.json. A structural link on the TRUE party of a
 * non-control case is a blocking failure; a control that is not named is a harness failure.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };

export function summarize(dir) {
  const rows = []; const stats = {};
  for (const v of ['receiver', 'sender', 'observer']) {
    const rf = join(dir, `${v}-results.json`); const sf = join(dir, `${v}-scores.json`);
    if (!existsSync(rf) || !existsSync(sf)) continue;
    const res = JSON.parse(readFileSync(rf, 'utf8')); const sc = JSON.parse(readFileSync(sf, 'utf8'));
    stats[v] = res.stats;
    const byCase = new Map(res.results.map((r) => [r.case, r]));
    for (const s of sc) {
      const r = byCase.get(s.case); const side = r?.sides?.[s.side];
      const f = side?.perMethod?.funding ?? {}; const op = side?.perMethod?.operator ?? {};
      rows.push({
        case: s.case, viewpoint: v, side: s.side, control: s.control, target: s.target, cls: s.cls, rank: s.rank,
        structuralLink: s.structuralLink, testSetupPath: s.testSetupPath, selfSweepPath: s.selfSweepPath ?? false, byDesign: s.byDesign, wrongStructural: s.wrongStructural,
        universe: s.universe, perMethod: s.perMethod, statisticalSet: s.statisticalSet, combined: s.combined, bitsLost: s.bitsLost,
        testSetupSet: s.testSetupSet, deepest: f.deepest ?? null, hopsFound: f.hopsFound ?? null, truncatedOurs: f.truncatedOurs ?? [],
        operatorMaxReuse: op.maxReuse ?? null, reservationLeads: op.leads ?? [], ms: r?.ms ?? null, evidence: s.structuralEvidence,
      });
    }
  }
  return { ...summarizeRows(rows), rpc: stats, rows };
}

/** verdict over scored rows; the test-setup self-sweep (point 54) is reported apart under its own label, never counted */
export function summarizeRows(rows) {
  const blocking = rows.filter((r) => !r.control && r.structuralLink);
  const controls = rows.filter((r) => r.control);
  const controlFail = controls.filter((r) => r.cls !== 'named');
  const count = (xs, k) => xs.reduce((m, x) => ((m[x[k]] = (m[x[k]] ?? 0) + 1), m), {});
  return {
    verdict: blocking.length ? 'LINK FOUND' : controlFail.length ? 'HARNESS CONTROL FAILED' : 'NO_LINK',
    blocking: blocking.map((r) => ({ case: r.case, viewpoint: r.viewpoint, side: r.side, evidence: r.evidence })),
    selfSweep: rows.filter((r) => !r.control && r.selfSweepPath).map((r) => ({ label: 'test-setup self-sweep', case: r.case, viewpoint: r.viewpoint, side: r.side, rank: r.rank })),
    controls: controls.map((r) => ({ case: r.case, viewpoint: r.viewpoint, side: r.side, control: r.control, cls: r.cls, rank: r.rank, hopsFound: r.hopsFound, evidence: r.evidence.slice(0, 2) })),
    byViewpoint: Object.fromEntries(['receiver', 'sender', 'observer'].map((v) => [v, count(rows.filter((r) => r.viewpoint === v && !r.control), 'cls')])),
    testSetupPaths: rows.filter((r) => !r.control && r.testSetupPath).length,
    deepestWalk: Math.max(0, ...rows.map((r) => r.deepest ?? 0)),
    attackerMs: { max: Math.max(0, ...rows.map((r) => r.ms ?? 0)), median: median(rows.map((r) => r.ms ?? null).filter((x) => x !== null)) },
  };
}

function median(xs) { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; }

if (process.argv[1]?.endsWith('summary.mjs')) {
  const out = summarize(flag('dir'));
  writeFileSync(flag('out'), JSON.stringify(out, null, 1));
  console.log(`verdict ${out.verdict}; blocking ${out.blocking.length}; test-setup self-sweep rows ${out.selfSweep.length}; controls ${out.controls.map((c) => `${c.case}/${c.viewpoint}=${c.cls}`).join(' ')}; by viewpoint ${JSON.stringify(out.byViewpoint)}; test-setup paths ${out.testSetupPaths}; deepest ${out.deepestWalk}; attacker ms ${JSON.stringify(out.attackerMs)}`);
}
