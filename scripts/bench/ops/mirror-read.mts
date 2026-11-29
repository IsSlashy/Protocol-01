/** Read finalized historical windows once per fresh process. Alternate --concurrency 1 and 4.
 * STYX_BENCH_RPC_URL is optional (defaults to Solana devnet). Use the same --before signature
 * after the last target epoch in all runs to keep the history page immutable.
 * node --import tsx scripts/bench/ops/mirror-read.mts --first-slot N --epoch-slots N
 *   --slots DEPOSIT_SLOT,PAYMENT_SLOT --before SIGNATURE [--deployment-root PATH] --concurrency 4
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parsePoolLog } from '../../../packages/pool-core/src/chain/logs.ts';
import { encodeWindow } from '../../../packages/pool-core/src/mirror/index.ts';
import { memoryRecordStore, rawRpcOf, rpcEpochSource } from '../../../packages/pool-core/src/mirror/rpcSource.ts';
import type { connectionMirrorRpc } from '../../../packages/pool-core/src/mirror/rpcSource.ts';
import { decodeTxMeta } from '../../../packages/pool-core/src/sync.ts';

const { values } = parseArgs({ options: Object.fromEntries(
  ['first-slot', 'epoch-slots', 'slots', 'before', 'deployment-root', 'concurrency'].map(k => [k, { type: 'string' as const }]),
) });
const firstSlot = Number(values['first-slot']), epochSlots = Number(values['epoch-slots']), concurrency = Number(values.concurrency);
const slots = String(values.slots).split(',').map(Number);
assert(Number.isSafeInteger(firstSlot) && firstSlot > 0 && Number.isSafeInteger(epochSlots) && epochSlots > 0);
assert(slots.length > 0 && slots.length <= 8 && slots.every(s => Number.isSafeInteger(s) && s >= firstSlot));
const before = String(values.before);
assert(/^[1-9A-HJ-NP-Za-km-z]{85,89}$/.test(before), 'provide the fixed history anchor');
const epochs = [...new Set(slots.map(s => Math.floor((s - firstSlot) / epochSlots)))].sort((a, b) => a - b);
const deployment = resolve(String(values['deployment-root'] ?? '.'));
const moduleAt = (file: string) => pathToFileURL(resolve(deployment, 'packages/pool-core/src', file)).href;
const { connectionMirrorRpc: adapter } = await import(moduleAt('mirror/rpcSource.ts')) as { connectionMirrorRpc: typeof connectionMirrorRpc };
const { ZK_SHIELDED: program } = await import(moduleAt('chain/ix.ts'));
const endpoint = process.env.STYX_BENCH_RPC_URL ?? 'https://api.devnet.solana.com';
const counts: Record<string, number> = {}, cacheHeaders: Record<string, number> = {};
let responseBytes = 0, active = 0, peak = 0;
const raw = rawRpcOf(endpoint, { fetch: async (url, options) => {
  const { method } = JSON.parse(String(options?.body));
  assert(['getSlot', 'getSignaturesForAddress', 'getTransaction'].includes(method));
  counts[method] = (counts[method] ?? 0) + 1;
  peak = Math.max(peak, ++active);
  try {
    const r = await fetch(url, options);
    const status = r.headers.get('cf-cache-status') ?? r.headers.get('x-cache') ?? 'not disclosed';
    cacheHeaders[status] = (cacheHeaders[status] ?? 0) + 1;
    const bytes = await r.arrayBuffer();
    responseBytes += bytes.byteLength;
    return new Response(bytes, { status: r.status });
  } finally { active--; }
} });
const rpc = adapter({ rpcEndpoint: endpoint }, raw);
const src = rpcEpochSource({ ...rpc, signatures: (p, opts) => rpc.signatures(p, { ...opts, before: opts.before ?? before }) },
  { firstSlot, epochSlots, records: memoryRecordStore(), program, readConcurrency: concurrency });
const started = performance.now();
assert(BigInt(epochs.at(-1)!) <= await src.lastCompletedEpoch(), 'historical window is not finalized');
const windows = [];
const targetEvents: Array<{ slot: number; kind: string }> = [];
for (const epoch of epochs) {
  const fields = await src.events(BigInt(epoch));
  let meta: ReturnType<typeof decodeTxMeta> = null;
  for (const field of fields) {
    const decoded = decodeTxMeta(field);
    if (decoded) { meta = decoded; continue; }
    const log = parsePoolLog(field);
    if (!log || !meta) continue;
    if (slots.includes(Number(meta.slot))) targetEvents.push({ slot: Number(meta.slot), kind: log.kind });
    if (log.kind === 'vjs') assert(createHash('sha256').update(meta.records[0]).update(meta.records[1]).digest().equals(log.recordsHash), 'record recovery did not match the ledger');
  }
  const bytes = encodeWindow(BigInt(epoch), fields);
  windows.push({ epoch, fields: fields.length, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
}
assert(slots.every(s => targetEvents.some(e => e.slot === s)), 'a target transaction was not included');
const elapsedMs = Math.round(performance.now() - started);
// Validate the fixed cursor *after* the timed reads so a preliminary request cannot warm the HTTP
// connection. This one extra read belongs only to the benchmark, outside the mirror metrics.
const anchor = await adapter({ rpcEndpoint: endpoint }).transaction(before);
assert(anchor && !anchor.err && anchor.accountKeys.includes(program.toBase58()) &&
  anchor.slot >= firstSlot + (epochs.at(-1)! + 1) * epochSlots, 'anchor must follow all target windows on this program');
console.log(JSON.stringify({ concurrency, elapsedMs, peak, counts, validationReads: 1, anchorSlot: anchor.slot,
  decodedRpcBytes: responseBytes, cacheHeaders, windows, targetEvents }));
