/**
 * Scorer side of forensics pass 2: joins the harness result (receiver, sender, observer views), the network viewpoint
 * (point 56), the exit hunt (point 66) and the guard facts (point 55) into one file, with the point 53 comparison of
 * payment types and claimsMoreMatchable.
 *   node verify/forensics/pass2summary.mjs --dir <forensics-v2/pass2> --guard <guard-facts.json> --out <pass2-result.json>
 * guard-facts.json: [{ match: <case id regex>, recorded: bool, verdict, crowd, shouldHaveActed: bool|null, source }]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const TYPES = [
  ['immediate, 4m (A to B, bench)', /^wp10-4m-/], ['immediate, f requests', /^wp10-f\d-request$/], ['immediate, WP10c', /^wp10c-l\d+-/],
  ['immediate, WP10c repair', /^wp10c-(repair|gate)-/], ['immediate, Railway D to E', /^wp10b-railway-/], ['immediate, WP10d browser', /^wp10d-pay-/],
  ['claim link, f', /^wp10-f\d-claim$/], ['claim link, WP10d (pkB)', /^wp10d-link-/], ['claim link, WP10e (bearer)', /^wp10e-link-/],
  ['claim redemption, f', /^wp10-f\d-claim-redeem$/], ['claim redemption, WP10d (pkB)', /^wp10d-redeem-/], ['claim redemption, WP10e (bearer)', /^wp10e-redeem-/],
  ['exit, f (exact)', /^wp10-f\d-exit$/], ['exit, exit-run (swept)', /^wp10-exit-run-/], ['exit, WP10d (diluted part)', /^wp10d-exit-/],
  ['migration', /^wp10-migrate-/],
];
const med = (xs) => { const s = xs.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const span = (xs) => { const s = xs.filter((x) => x !== null && x !== undefined); return s.length ? `${Math.min(...s)} to ${Math.max(...s)}` : '-'; };
export const typeOf = (id) => (TYPES.find(([, re]) => re.test(id)) ?? ['other'])[0];

export function compare(rows) {
  const out = {};
  for (const [t] of [...TYPES, ['other']]) {
    const rs = rows.filter((r) => !r.control && typeOf(r.case) === t);
    if (!rs.length) continue;
    out[t] = {};
    for (const key of ['receiver/before', 'observer/before', 'observer/after', 'sender/after']) {
      const [v, s] = key.split('/');
      const x = rs.filter((r) => r.viewpoint === v && r.side === s);
      if (!x.length) continue;
      const cls = x.reduce((m, r) => ((m[r.cls] = (m[r.cls] ?? 0) + 1), m), {});
      out[t][key] = { n: x.length, rank: span(x.map((r) => r.rank)), rankMedian: med(x.map((r) => r.rank)), universe: med(x.map((r) => r.universe)), rankFracMedian: med(x.map((r) => (r.rank ? Number((r.rank / r.universe).toFixed(3)) : null))), combined: span(x.map((r) => r.combined)), cls };
    }
  }
  return out;
}

/** point 53: claims (links and redemptions) against immediate payments, receiver view (who paid me) */
export function claimsMoreMatchable(rows) {
  const A = rows.filter((r) => !r.control && r.viewpoint === 'receiver' && r.side === 'before' && r.rank);
  const pick = (re) => A.filter((r) => re.test(typeOf(r.case)));
  const claims = pick(/^claim/); const imm = pick(/^immediate, (f requests|WP10c|WP10c repair|WP10d browser)$/);
  const f = (xs) => ({ n: xs.length, rankFracMedian: med(xs.map((r) => r.rank / r.universe)), combinedMedian: med(xs.map((r) => r.combined)), top3: xs.filter((r) => r.cls === 'top3' || r.cls === 'named').length });
  const c = f(claims); const i = f(imm);
  return { claims: c, immediate: i, claimsMoreMatchable: c.n > 0 && i.n > 0 && c.rankFracMedian < i.rankFracMedian && c.combinedMedian < i.combinedMedian };
}

export function guardOverlay(rows, facts) {
  const small = rows.filter((r) => !r.control && (r.viewpoint === 'receiver' || (r.viewpoint === 'observer' && r.side === 'before')) && r.rank !== null && r.rank <= 3 && r.combined <= 3);
  return small.map((r) => {
    const f = facts.find((x) => new RegExp(x.match).test(r.case)) ?? { recorded: false, shouldHaveActed: null, source: 'no guard fact' };
    return { case: r.case, viewpoint: r.viewpoint, rank: r.rank, combined: r.combined, universe: r.universe, guard: f, link: f.shouldHaveActed === true };
  });
}

if (process.argv[1]?.endsWith('pass2summary.mjs')) {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const dir = flag('dir');
  const read = (f) => (existsSync(join(dir, f)) ? JSON.parse(readFileSync(join(dir, f), 'utf8')) : null);
  const h = read('harness-result.json'); const net = read('operator-scores.json') ?? []; const hunt = read('exithunt-results.json');
  const facts = JSON.parse(readFileSync(flag('guard'), 'utf8'));
  const guard = guardOverlay(h.rows, facts);
  const netLinks = net.filter((r) => r.link);
  const out = {
    structural: { verdict: h.verdict, blocking: h.blocking, selfSweep: h.selfSweep, controls: h.controls, byViewpoint: h.byViewpoint, deepestWalk: h.deepestWalk, attackerMs: h.attackerMs },
    point53: { ...claimsMoreMatchable(h.rows), byType: compare(h.rows) },
    point55: { smallCrowdRows: guard.length, links: guard.filter((g) => g.link).length, rows: guard },
    point56: { rows: net.length, links: netLinks.length, linkRows: netLinks, submitterIpNamed: net.filter((r) => r.submitterNamed).map((r) => `${r.payment}@${r.party}`), timing: net.map((r) => ({ payment: r.payment, party: r.party, makerRank: r.timingRankMaker, otherRank: r.timingRankOther, ips: r.ips })) },
    point66: hunt ? { exitWallets: hunt.exits, withPayeeExit: hunt.rows.filter((r) => r.payeeExits?.length) } : null,
  };
  out.verdict = h.blocking.length || netLinks.length || out.point55.links ? 'LINK_FOUND' : 'NO_LINK';
  writeFileSync(flag('out'), JSON.stringify(out, null, 1));
  console.log(`pass 2: ${out.verdict}; structural blocking ${h.blocking.length}; self-sweep rows ${h.selfSweep.length} (apart); point 55 small-crowd rows ${guard.length}, counted as links ${out.point55.links}; network links ${netLinks.length} of ${net.length}; claimsMoreMatchable ${out.point53.claimsMoreMatchable} (claims ${JSON.stringify(out.point53.claims)}, immediate ${JSON.stringify(out.point53.immediate)}); exit hunt ${out.point66 ? out.point66.withPayeeExit.map((r) => `${r.case} a3 ${r.a3Rank ?? '-'}/${r.a3Set}`).join(', ') : '-'}`);
}
