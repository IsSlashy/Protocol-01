/** perf-2026-10-10 (lane SPEED): warm a fresh worker (its first view loads the replica) with an old held body; it is
 * refused (stale) and spends nothing. Usage: warm.mts --base <worker> --body <file.bin> */
import { readFileSync } from 'node:fs';
import { args } from '../wp10/common.mts';
import { powFetch } from '../../../packages/pool-core/src/transport/pow.ts';
import { solvePow } from '../../../packages/pool-core/src/pow.ts';
import type { FetchLike } from '../../../packages/pool-core/src/transport/http.ts';
const a = args();
const raw: FetchLike = async (url, init) => { const r = await fetch(url, { method: init?.method, body: init?.body ? init.body.slice().buffer : undefined, headers: init?.headers }); return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() }; };
const f = powFetch(raw, async (ch, body) => solvePow(ch, body).header);
const t = Date.now();
const r = await f(`${a.base}/api/v2/relay`, { method: 'POST', body: new Uint8Array(readFileSync(a.body)), headers: { 'content-type': 'application/octet-stream' } });
console.log(`warm POST ${r.status} in ${Date.now() - t} ms`);
process.exit(0);
