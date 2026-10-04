/**
 * The SCORER, kept apart from the attacker: the only module that reads ground
 * truth. Per case and side: where the true party ranks, whether a STRUCTURAL
 * method pointed at it, and the class: named (rank 1), top3, not separable, or
 * absent (the true party never acts in the attacker's universe).
 */
export function scoreSide(side, truthCase, owners) {
  const target = side.side === 'before' ? truthCase.sender : truthCase.receiver;
  if (!target) return { target: null, cls: 'no target' };
  const owns = (e) => owners[e.addr] === target || e.ids.some((i) => owners[i] === target);
  const idx = side.ranked.findIndex(owns);
  // evidence tagged [by design: ...] names the payee of an address payment or a bound claim: reported apart, not a link
  const leak = (e) => (e.evidence?.structural ?? []).some((x) => !x.includes('[by design'));
  const structural = side.ranked.filter((e) => e.structural && owns(e) && leak(e));
  const byDesign = side.ranked.some((e) => e.structural && owns(e) && !leak(e));
  const wrongStructural = side.ranked.filter((e) => e.structural && !owns(e)).length;
  let cls;
  if (idx < 0) cls = 'absent';
  else if (byDesign && !structural.length) cls = 'payee public by design';
  else if (structural.length && idx === 0) cls = 'named';
  else if (idx < 3 && (structural.length || side.combined <= 3)) cls = 'top3';
  else cls = 'not separable';
  return {
    target, cls, rank: idx < 0 ? null : idx + 1, structuralLink: structural.length > 0, byDesign,
    structuralEvidence: structural.flatMap((e) => e.evidence?.structural ?? []).slice(0, 6), wrongStructural,
    universe: side.universe, statisticalSet: side.statisticalSet, combined: side.combined, bitsLost: Number(side.bitsLost.toFixed(2)),
    perMethod: Object.fromEntries(Object.entries(side.perMethod).map(([k, v]) => [k, v.set])),
  };
}

export function score(results, truth) {
  const rows = [];
  for (const r of results) {
    const tc = truth.cases[r.case];
    if (!tc) throw new Error(`no ground truth for case ${r.case}`);
    for (const s of Object.values(r.sides)) rows.push({ case: r.case, viewpoint: r.viewpoint, side: s.side, control: tc.control ?? null, ...scoreSide(s, tc, truth.owners) });
  }
  return rows;
}
