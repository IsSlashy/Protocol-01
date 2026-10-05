/**
 * WP10 fallback runbook step: toggle the v2 pool pause (vp_pause) by revealing the next preimage of the pause hash
 * chain kept outside the repository (--chain, a JSON file {links: hex[], used: n}; head = links[links.length - 1]).
 * The pause blocks deposits, migrate_v1 and sweep_migrate; payments and exits (vp_vjs) keep working.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/pause.mts --payer <keypair> --chain <file> --log <jsonl>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { TransactionInstruction } from '@solana/web3.js';
import { args, devnet, loadKey, send } from './common.mts';
import { disc, pdas, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { readU64le } from '../../../packages/pool-core/src/felt.ts';

const a = args();
const conn = await devnet(a['rpc-env']);
const payer = loadKey(a.payer);
const chain = JSON.parse(readFileSync(a.chain, 'utf8')) as { links: string[]; used: number };
const idx = chain.links.length - 2 - chain.used;
if (idx < 0) throw new Error('pause chain exhausted');
const pre = Buffer.from(chain.links[idx], 'hex');
const before = readU64le(new Uint8Array((await conn.getAccountInfo(pdas.config(0n)))!.data), 600);
const ix = new TransactionInstruction({
  programId: ZK_SHIELDED,
  keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: true }, { pubkey: pdas.config(0n), isSigner: false, isWritable: true }],
  data: Buffer.concat([Buffer.from(disc('vp_pause')), pre]),
});
const s = await send(conn, [ix], [payer], `vp_pause (paused ${before} -> ${before ^ 1n})`, a.log);
chain.used += 1;
writeFileSync(a.chain, JSON.stringify(chain));
const after = readU64le(new Uint8Array((await conn.getAccountInfo(pdas.config(0n)))!.data), 600);
console.log(JSON.stringify({ sig: s.sig, cu: s.cu, slot: s.slot, pausedBefore: before.toString(), pausedAfter: after.toString(), at: new Date().toISOString() }));
