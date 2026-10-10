/** perf-2026-10-10 (lane SPEED): round-trip times of the reads a relayed flow makes, from this machine (devnet). */
import { Connection, PublicKey } from '@solana/web3.js';
import { args, rpcUrl, DEVNET_GENESIS } from '../wp10/common.mts';
import { pdas, VERIFIER_V2, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { BUFFER_BYTES } from '../../../packages/pool-core/src/constants.ts';
import { RES_BYTES } from '../../../packages/pool-core/src/chain/operator.ts';

const a = args();
const conn = new Connection(rpcUrl(), 'confirmed');
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet');
const key = new PublicKey(a.key);
const n = Number(a.n ?? 7);
const probes: Record<string, () => Promise<unknown>> = {
  getSlot: () => conn.getSlot('confirmed'),
  getBalance: () => conn.getBalance(key, 'confirmed'),
  getAccountInfo_config: () => conn.getAccountInfo(pdas.config(0n), 'confirmed'),
  gpa_verifier_buffers: () => conn.getProgramAccounts(VERIFIER_V2, { commitment: 'confirmed', dataSlice: { offset: 48, length: 1 }, filters: [{ dataSize: BUFFER_BYTES }, { memcmp: { offset: 8, bytes: key.toBase58() } }] }),
  gpa_reservations: () => conn.getProgramAccounts(ZK_SHIELDED, { commitment: 'confirmed', dataSlice: { offset: 0, length: 0 }, filters: [{ dataSize: RES_BYTES }, { memcmp: { offset: 16, bytes: key.toBase58() } }] }),
  gsfa_zk_1000: () => conn.getSignaturesForAddress(ZK_SHIELDED, { limit: 1_000 }, 'confirmed'),
  gsfa_zk_100: () => conn.getSignaturesForAddress(ZK_SHIELDED, { limit: 100 }, 'confirmed'),
  getSlot_finalized: () => conn.getSlot('finalized'),
};
const out: Record<string, number[]> = {};
for (let i = 0; i < n; i++) {
  for (const [k, f] of Object.entries(probes)) {
    const t = performance.now(); await f(); (out[k] ??= []).push(Math.round(performance.now() - t));
  }
}
const med = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];
for (const [k, v] of Object.entries(out)) console.log(`${k.padEnd(24)} median ${String(med(v)).padStart(5)} ms  all ${v.join(',')}`);
process.exit(0);
