/**
 * WP10 devnet crank: flushes the deposit queue (vp_flush, one batch per transaction) and writes a checkpoint
 * once E slots have passed since the last one (vp_checkpoint). Permissionless; signed by the --payer key.
 * Every transaction lands in the JSONL log with its CU (point 32: vp_flush is measured against 1,399,850).
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/crank.mts --payer <keypair> --log <jsonl> [--minutes 60] [--once 1]
 */
import { existsSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { args, devnet, loadKey, send } from './common.mts';
import { headTree, queueState, treesOf, vpCheckpoint, vpFlush } from '../../../packages/pool-core/src/chain/admin.ts';
import { pdas } from '../../../packages/pool-core/src/chain/ix.ts';
import { readU64le } from '../../../packages/pool-core/src/felt.ts';

const a = args();
const conn = await devnet(a['rpc-env']);
const payer = loadKey(a.payer);
const ERA = 0n;
const until = Date.now() + Number(a.minutes ?? 60) * 60_000;
const stop = a['stop-file'];
let flushes = 0; let checkpoints = 0;

async function tick(): Promise<void> {
  for (;;) {
    const cfg = (await conn.getAccountInfo(pdas.config(ERA), 'confirmed'))!.data;
    const qk = new PublicKey(cfg.subarray(760, 792));
    const q = queueState((await conn.getAccountInfo(qk, 'confirmed'))!.data);
    if (q.head === q.tail) break;
    const s = await send(conn, vpFlush(payer.publicKey, ERA, qk, headTree(q, treesOf(cfg).current)), [payer], `vp_flush head=${q.head} tail=${q.tail}`, a.log);
    flushes++;
    if (s.cu !== null && s.cu > 1_399_850) throw new Error(`vp_flush CU ${s.cu} above 1,399,850: stop (founder point 32)`);
  }
  const cfg = (await conn.getAccountInfo(pdas.config(ERA), 'confirmed'))!.data;
  const E = readU64le(cfg, 48 + 8 * 11);
  const last = readU64le(cfg, 680);
  const slot = BigInt(await conn.getSlot('confirmed'));
  if (slot >= last + E) {
    try {
      await send(conn, vpCheckpoint(payer.publicKey, ERA, new PublicKey(cfg.subarray(792, 824)), treesOf(cfg).current, new PublicKey(cfg.subarray(760, 792))), [payer], `vp_checkpoint slot=${slot}`, a.log);
      checkpoints++;
    } catch (e) {
      console.error(`checkpoint: ${(e as Error).message.split('\n')[0]}`);
    }
  }
}

do {
  try { await tick(); } catch (e) { console.error((e as Error).message.split('\n').slice(0, 3).join(' | ')); if ((e as Error).message.includes('founder point 32')) process.exit(2); }
  if (a.once) break;
  await new Promise((r) => setTimeout(r, Number(a['every-ms'] ?? 4000)));
} while (Date.now() < until && !(stop && existsSync(stop)));
console.log(JSON.stringify({ flushes, checkpoints }));
process.exit(0);
