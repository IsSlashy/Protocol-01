/** Public, read-only view of the latest indexed checkpoint. No wallet, proof or signer.
 * node --import tsx scripts/bench/ops/envelope-crowd.mts --mirror <url> --rpc <url> --program <id> --era 0
 */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { Connection, PublicKey } from '@solana/web3.js';
import { paramsFromConfig } from '../../../packages/pool-core/src/chain/poolChain.ts';
import { parseConfig } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { bound, readRow, rowIndexOf } from '../../../packages/pool-core/src/relayer/precheck.ts';
import { envelopeDepositGroups } from '../../../packages/pool-core/src/relayer/envelopeCrowd.ts';
import { readU64le, u64le, utf8 } from '../../../packages/pool-core/src/felt.ts';
import { GUARD_THRESHOLD } from '../../../packages/pool-core/src/constants.ts';
import { isFixedEnvelopePool } from '../../../packages/pool-core/src/fixedEnvelope.ts';
import { NoteHashes } from '../../../packages/pool-core/src/hashes.ts';
import { loadV2WasmInline } from '../../../packages/pool-core/src/prover/inlineWasm.ts';
import { PoolReplica } from '../../../packages/pool-core/src/sync.ts';
import { httpMirror } from '../../../packages/pool-core/src/transport/http.ts';

const { values } = parseArgs({ options: { rpc: { type: 'string' }, mirror: { type: 'string' }, program: { type: 'string' }, era: { type: 'string' } } });
assert(values.rpc && values.mirror && values.program && values.era, 'rpc, mirror, program and era are required');
const era = BigInt(values.era);
const program = new PublicKey(values.program);
const pool = PublicKey.findProgramAddressSync([utf8('p01v2-config'), u64le(era)], program)[0];
const rpc = new Connection(values.rpc, 'finalized');
const genesis = await rpc.getGenesisHash();
const cfg = await rpc.getAccountInfo(pool, 'finalized');
assert(cfg && cfg.owner.equals(program));
const params = paramsFromConfig(cfg.data);
assert(params.era === era && isFixedEnvelopePool(params), 'this is not a fixed-envelope pool');
const table = await rpc.getAccountInfo(new PublicKey(parseConfig(cfg.data).cptable), 'finalized');
assert(table?.owner.equals(program));
const replica = new PoolReplica(new NoteHashes(loadV2WasmInline()));
await replica.pull(httpMirror(values.mirror, async (url, init) => {
  assert(!init?.method || init.method === 'GET');
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  return { ok: r.ok, status: r.status, arrayBuffer: () => r.arrayBuffer(), json: () => r.json() };
}));
const cp = replica.latestCheckpoint();
assert(cp, 'mirror has not indexed a checkpoint');
const ri = rowIndexOf(table.data, cp.slot);
const row = ri === null ? null : readRow(table.data, ri);
assert(row && row.tree === BigInt(cp.tree) && row.count === BigInt(cp.count) && row.ts === cp.unixTs && Buffer.from(row.root).equals(cp.root), 'checkpoint not confirmed in the chain table');
assert(Buffer.from(replica.treeAt(cp.tree, cp.count).root()).equals(row.root), 'indexed leaves disagree with the on-chain checkpoint');
const param = (i: number) => readU64le(cfg.data, 48 + 8 * i);
const limit = (delay: number) => bound(table.data, row, param(10), param(delay), row.tree, row.count);
const deposits = replica.events.filter(e => e.kind === 'deposit' && !e.log.migrated);
const st = { g: row.tree, tLo: row.slot, bDep: limit(8), bExit: limit(9) };
const groups = envelopeDepositGroups(replica.events, pool.toBytes(), st, row.ts, params.maturitySeconds);
console.log(JSON.stringify({ genesis, program: program.toBase58(), pool: pool.toBase58(), slot: String(row.slot), tree: String(row.tree),
  publicDepositsInMirror: deposits.length, attributedDepositsInMirror: deposits.filter(e => e.kind === 'deposit' && e.depositor).length,
  eligiblePublicGroups: groups, required: GUARD_THRESHOLD, publicFloorMet: groups >= GUARD_THRESHOLD }));
