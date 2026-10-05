/**
 * WP10b devnet proof of the orphan-buffer reaper (founder 2026-10-05 ~21:30: one fixed budget, nothing stranded even
 * when a process dies). It plays a relayer killed right after tx A: the relayer key creates a per-flow buffer and
 * stops. A fresh service of the same key then runs one reaper pass and must close it, all rent back to the key.
 * Devnet only. Key files read by path, never printed; the RPC key never printed.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/reaper-live.mts --relayer-key <keypair> --min-age 40 --log <jsonl>
 */
import { Keypair } from '@solana/web3.js';
import { args, devnet, loadKey, rpcUrl, send, DEVNET_GENESIS } from './common.mts';
import { initPerFlowBuffer } from '../../../packages/pool-core/src/chain/ix.ts';
import { createService, PER_FLOW_BUFFER_RENT } from '../../../packages/pool-core/src/relayer/service.ts';

const a = args();
const conn = await devnet(a['rpc-env']);
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const key = loadKey(a['relayer-key']);
const minAge = Number(a['min-age'] ?? 40);
const before = await conn.getBalance(key.publicKey, 'confirmed');
if (a['reap-only'] === '1') {
  // one reaper pass with the production age rule (3,000 slots): what this key's earlier processes left open
  const svc = createService({ rpcUrls: [rpcUrl(a['rpc-env'])], signer: key, era: 0n, firstSlot: 0, epochSlots: 750, bufferRentLamports: PER_FLOW_BUFFER_RENT, reapEveryMs: 0, tickMs: 0, log: (l) => console.log(`[relayer] ${l}`) });
  const r = await svc.reap();
  svc.stop();
  console.log(JSON.stringify({ step: 'reap-only', key: key.publicKey.toBase58(), closed: r.closed, lamportsBack: r.lamports, balanceBefore: before, balanceAfter: await conn.getBalance(key.publicKey, 'confirmed'), at: new Date().toISOString() }));
  process.exit(0);
}
const buf = Keypair.generate();
const txA = await send(conn, initPerFlowBuffer(key.publicKey, buf.publicKey, PER_FLOW_BUFFER_RENT), [key, buf], 'orphan tx A', a.log);
const afterA = await conn.getBalance(key.publicKey, 'confirmed');
console.log(JSON.stringify({ step: 'orphan', buffer: buf.publicKey.toBase58(), sig: txA.sig, slot: txA.slot, lockedLamports: before - afterA, at: new Date().toISOString() }));
// the "killed" process is gone; a fresh service of the same key starts later
while ((await conn.getSlot('confirmed')) - txA.slot < minAge) await new Promise((r) => setTimeout(r, 2_000));
const svc = createService({ rpcUrls: [rpcUrl(a['rpc-env'])], signer: key, era: 0n, firstSlot: 0, epochSlots: 750, bufferRentLamports: PER_FLOW_BUFFER_RENT, reapEveryMs: 0, reapMinAgeSlots: minAge, tickMs: 0, log: (l) => console.log(`[relayer] ${l}`) });
const t0 = Date.now();
const r = await svc.reap();
svc.stop();
const after = await conn.getBalance(key.publicKey, 'confirmed');
const gone = (await conn.getAccountInfo(buf.publicKey, 'confirmed')) === null;
console.log(JSON.stringify({ step: 'reaped', closed: r.closed, lamportsBack: r.lamports, bufferGone: gone, reapMs: Date.now() - t0, balanceBefore: before, balanceAfter: after, netCost: before - after, at: new Date().toISOString() }));
if (!gone) process.exit(1);
process.exit(0);
