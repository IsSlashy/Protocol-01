/** Read-only devnet A/B. Run in the checkout built for the program served by the mirror. */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { Connection } from '@solana/web3.js';
import { connectionPoolChain } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { pdas, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { NoteHashes } from '../../../packages/pool-core/src/hashes.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import { PoolReplica } from '../../../packages/pool-core/src/sync.ts';
import { httpMirror } from '../../../packages/pool-core/src/transport/http.ts';

const { values } = parseArgs({ options: { rpc: { type: 'string' }, mirror: { type: 'string' }, era: { type: 'string', default: '0' } } });
const endpoint = values.rpc ?? process.env.STYX_BENCH_RPC;
assert(endpoint && values.mirror, 'Provide --mirror and either --rpc or STYX_BENCH_RPC');
const era = BigInt(values.era);
const rpc = new Connection(endpoint, 'finalized');
assert.equal(await rpc.getGenesisHash(), 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
assert((await rpc.getAccountInfo(pdas.config(era)))?.owner.equals(ZK_SHIELDED));
const replica = new PoolReplica(new NoteHashes(loadV2WasmInline()));
await replica.pull(httpMirror(values.mirror, async (url, init) => {
  assert(!init?.method || init.method === 'GET');
  return fetch(url, { signal: AbortSignal.timeout(30_000) });
}));
const cp = replica.latestCheckpoint();
assert(cp && cp.count > 0);
const chain = connectionPoolChain(rpc, era);
await chain.params(); // the normal sync reads the current config before pulling the mirror
const legacy = async () => ({ row: await chain.checkpointRow!(cp.number), accumulator: await chain.accumulator() });
const batched = () => chain.finalizedState!(cp.number);
async function timed<T>(fn: () => Promise<T>) {
  const start = performance.now();
  const result = await fn();
  return { result, ms: performance.now() - start };
}
const median = (xs: number[]) => {
  const sorted = [...xs].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return +(sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2).toFixed(3);
};
const oldMs: number[] = [], newMs: number[] = [];
// Warm both RPC methods, alternate AB/BA, and discard pairs spanning an accumulator update.
await legacy();
await batched();
for (let pair = 0; pair < 10; pair++) {
  const first = pair % 2 === 0 ? legacy : batched;
  const second = pair % 2 === 0 ? batched : legacy;
  const a = await timed(first);
  const b = await timed(second);
  assert.deepEqual(a.result.row, b.result.row);
  assert.deepEqual(a.result.row?.root, cp.root);
  if (a.result.accumulator.index !== b.result.accumulator.index) continue;
  assert.deepEqual(a.result.accumulator.acc, b.result.accumulator.acc);
  oldMs.push(pair % 2 === 0 ? a.ms : b.ms);
  newMs.push(pair % 2 === 0 ? b.ms : a.ms);
}
assert(oldMs.length >= 5);
const ref = () => replica.treeAt(cp.tree, cp.count);
const fast = () => replica.checkpointView(cp.tree, cp.count);
assert.deepEqual(ref().root(), fast().root());
for (const index of [0, cp.count - 1]) assert.deepEqual(ref().siblings(index), fast().siblings(index));
function proofInputsMs(build: typeof fast) {
  const start = performance.now();
  for (let i = 0; i < 10; i++) {
    const t = build();
    t.root(); t.siblings(cp.count - 1);
  }
  return (performance.now() - start) / 10;
}
const oldTree: number[] = [], newTree: number[] = [];
for (let i = 0; i < 6; i++) {
  if (i % 2 === 0) { oldTree.push(proofInputsMs(ref)); newTree.push(proofInputsMs(fast)); }
  else { newTree.push(proofInputsMs(fast)); oldTree.push(proofInputsMs(ref)); }
}
console.log(JSON.stringify({
  program: ZK_SHIELDED.toBase58(), checkpointSlot: String(cp.slot), leaves: cp.count, comparablePairs: oldMs.length,
  finalizedReadMs: { before: median(oldMs), after: median(newMs) }, finalizedRequests: { before: 3, after: 1 },
  rootAndOneWitnessMs: { before: median(oldTree), after: median(newTree) },
}));
