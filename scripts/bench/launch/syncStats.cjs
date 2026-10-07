// Launch: the sync of one browser actor from its resp-<actor>.jsonl (driver.cjs): mirror windows fetched, their sizes,
// edge-cache hits, and all bytes since a time. node scripts/bench/launch/syncStats.cjs <resp.jsonl> [sinceMs]
'use strict';
const fs = require('node:fs');
const since = Number(process.argv[3] || 0);
const all = fs.readFileSync(process.argv[2], 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((x) => x.t >= since);
const win = all.filter((x) => /\/api\/v2\/mirror\?epoch=\d+$/.test(x.url));
const last = all.filter((x) => /\/api\/v2\/mirror\?last=1$/.test(x.url));
const ep = win.map((x) => Number(/epoch=(\d+)/.exec(x.url)[1]));
const sizes = win.map((x) => x.body);
const bytes = (xs) => xs.reduce((s, x) => s + Math.max(0, x.body) + Math.max(0, x.hdr), 0);
const cache = {};
for (const x of win) cache[x.cache || 'none'] = (cache[x.cache || 'none'] || 0) + 1;
const out = {
  requests: all.length, bytesAll: bytes(all), windows: win.length, windowsBytes: bytes(win), maxEpoch: ep.length ? Math.max(...ep) : null,
  distinctEpochs: new Set(ep).size, lastQueries: last.length, maxWindowBody: sizes.length ? Math.max(...sizes) : null,
  minWindowBody: sizes.length ? Math.min(...sizes) : null, non200: win.filter((x) => x.status !== 200).length, cache,
  firstWindowAt: win.length ? win[0].t : null, lastWindowAt: win.length ? win[win.length - 1].t : null,
  medianMs: win.length ? win.map((x) => x.ms).sort((a, b) => a - b)[Math.floor(win.length / 2)] : null,
};
console.log(JSON.stringify(out));
