// Test tooling (not product code). WP10f: one wallet syncs against the worker through the shared window cache (timing only)
import { Connection } from '@solana/web3.js';
import { args, rpcUrl } from '../wp10/common.mts';
import { openWallet, transport } from './crowd-lib.mts';
const a = args();
const conn = new Connection(rpcUrl(a['rpc-env']), { commitment: 'confirmed' });
const f = transport(a.base ?? 'http://127.0.0.1:8790', a.cache);
for (const name of ['S1', 'S2', 'S3', 'S4']) {
  const t0 = Date.now();
  const w = await openWallet(name, a.dir, conn, f, a.base ?? 'http://127.0.0.1:8790');
  await w.sync();
  console.log(name, 'synced in', Date.now() - t0, 'ms; balance', String(w.balance().totalLamports), 'heapMB', Math.round(process.memoryUsage().heapUsed / 1e6), 'rssMB', Math.round(process.memoryUsage().rss / 1e6));
}
process.exit(0);
