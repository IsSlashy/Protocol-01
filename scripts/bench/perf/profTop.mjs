// perf-2026-10-10: top self-time and inclusive-time functions of a V8 .cpuprofile. Usage: node profTop.mjs <file> [n]
import { readFileSync } from 'node:fs';

const p = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const n = Number(process.argv[3] ?? 25);
const byId = new Map(p.nodes.map((x) => [x.id, x]));
const dt = new Map();
for (let i = 0; i < p.samples.length; i++) dt.set(p.samples[i], (dt.get(p.samples[i]) ?? 0) + (p.timeDeltas[i] ?? 0));
const parent = new Map();
for (const x of p.nodes) for (const c of x.children ?? []) parent.set(c, x.id);
const name = (x) => `${x.callFrame.functionName || '(anon)'} ${x.callFrame.url.split(/[\\/]/).slice(-2).join('/')}:${x.callFrame.lineNumber + 1}`;
const self = new Map();
const incl = new Map();
for (const [id, us] of dt) {
  const x = byId.get(id);
  self.set(name(x), (self.get(name(x)) ?? 0) + us);
  const seen = new Set();
  for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
    const k = name(byId.get(cur));
    if (seen.has(k)) continue;
    seen.add(k);
    incl.set(k, (incl.get(k) ?? 0) + us);
  }
}
const total = [...dt.values()].reduce((s, v) => s + v, 0);
const show = (m, title) => {
  console.log(`${title} (total ${(total / 1000).toFixed(0)} ms)`);
  for (const [k, v] of [...m].sort((a, b) => b[1] - a[1]).slice(0, n)) console.log(`${(v / 1000).toFixed(1).padStart(9)} ms  ${k}`);
};
show(self, 'SELF');
show(incl, 'INCLUSIVE');
