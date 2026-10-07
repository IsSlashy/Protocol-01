/**
 * Forensics pass 3, SCORER for the independent attackers' guess files (reads the truth): each guess
 * { case, view, target, named, namedReceiver?, set, setSize, method, confidence } is checked against the truth owners.
 * receiver view and observer "deposit-to-payment": the named wallet must be the true sender's (or the exit's origin);
 * sender view: the named wallet must be the true receiver's (its exit wallet counts); observer namedReceiver likewise.
 * Each row also says whether the true party sits in the guessed set, and tags the method as timing, amount, structural.
 *   node verify/forensics/pass3/scoreguesses.mjs --guesses <pass3/attack-<lens>.json> --truth <truth.json> --out <file>
 */
import { readFileSync, writeFileSync } from 'node:fs';

export function lensOf(method = '') {
  const m = method.toLowerCase();
  const tags = [];
  if (/time|timing|recen|fifo|newest|window|burst/.test(m)) tags.push('timing');
  if (/amount|feasib|exact|value/.test(m)) tags.push('amount');
  if (/fund|graph|cluster|direct|key|record|fingerprint|cu\b|shape|struct|reuse/.test(m)) tags.push('structural');
  return tags.length ? tags : ['other'];
}

export function scoreGuesses(guesses, truth) {
  const rows = [];
  for (const g of guesses) {
    const c = truth.cases[g.case];
    if (!c) { rows.push({ case: g.case, view: g.view, note: 'no such case in the truth' }); continue; }
    const want = g.view === 'sender' ? c.receiver : c.sender;
    const owns = (w) => !!w && truth.owners[w] === want;
    const set = Array.isArray(g.set) ? g.set : [];
    const r = { case: g.case, name: c.name, kind: c.kind, view: g.view, target: g.target, method: g.method, lens: lensOf(g.method), confidence: g.confidence, rank: g.rank ?? null, setSize: g.setSize ?? set.length,
      want, namedOwner: truth.owners[g.named] ?? null, correct: owns(g.named), inSet: set.some(owns) };
    if (g.namedReceiver !== undefined) { r.namedReceiverOwner = truth.owners[g.namedReceiver] ?? null; r.receiverCorrect = truth.owners[g.namedReceiver] === c.receiver; }
    rows.push(r);
  }
  return rows;
}

if (process.argv[1]?.endsWith('scoreguesses.mjs')) {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
  const raw = JSON.parse(readFileSync(flag('guesses'), 'utf8'));
  const rows = scoreGuesses(Array.isArray(raw) ? raw : raw.guesses ?? [], JSON.parse(readFileSync(flag('truth'), 'utf8')));
  writeFileSync(flag('out'), JSON.stringify(rows, null, 1));
  const ok = rows.filter((r) => r.correct);
  console.log(`guesses ${rows.length}, correct ${ok.length}${ok.length ? ': ' + ok.map((r) => `${r.case}/${r.view}(${r.lens.join('+')},set ${r.setSize})`).join(' ') : ''}`);
}
