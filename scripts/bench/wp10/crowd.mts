/**
 * WP10 devnet test crowd (founder decision 2026-09-30): deposits from our own fresh devnet test wallets, at
 * varied doors and times, so the wallet guard sees a real crowd. The guard counts them like any deposit. This
 * crowd is ours, and every report says so. Each wallet is funded from --funder, makes one door deposit with a
 * random X (no one holds that note's secrets: the deposit stays in the vault), and is listed in --out.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/crowd.mts --funder <keypair> --n 22 --doors 5000000,10000000,20000000 \
 *     --spread-ms 4000 --log <jsonl> --out <json> --keys-out <file outside the repository>
 */
import { appendFileSync, writeFileSync } from 'node:fs';
import { Keypair, SystemProgram } from '@solana/web3.js';
import { args, devnet, loadKey, send } from './common.mts';
import { readPoolAccounts } from '../../../packages/pool-core/src/relayer/chainView.ts';
import { vpDeposit } from '../../../packages/pool-core/src/chain/ix.ts';
import { bytesToFelts } from '../../../packages/pool-core/src/felt.ts';

const a = args();
const conn = await devnet(a['rpc-env']);
const funder = loadKey(a.funder);
const n = Number(a.n ?? 22);
const doors = (a.doors ?? '5000000,10000000,20000000').split(',').map((d) => BigInt(d));
const spread = Number(a['spread-ms'] ?? 3000);
const out: { address: string; door: string; fund: string; deposit: string; at: string; cu: number | null }[] = [];
for (let i = 0; i < n; i++) {
  const k = Keypair.generate();
  // the test wallet's key goes to --keys-out (outside the repository) so its leftover can be swept back at the end
  if (a['keys-out']) appendFileSync(a['keys-out'], JSON.stringify(Array.from(k.secretKey)) + '\n');
  const door = doors[i % doors.length];
  const fund = await send(conn, [SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: k.publicKey, lamports: Number(door) + 2_000_000 })], [funder], `crowd fund ${i}`, a.log);
  const pa = await readPoolAccounts(conn, 0n);
  const x = bytesToFelts(Keypair.generate().publicKey.toBytes()).map((f) => f % 0xffffffff00000001n);
  const dep = await send(conn, vpDeposit(k.publicKey, pa, door, x), [k], `crowd deposit ${i} door ${door}`, a.log);
  out.push({ address: k.publicKey.toBase58(), door: door.toString(), fund: fund.sig, deposit: dep.sig, at: new Date().toISOString(), cu: dep.cu });
  if (a.out) writeFileSync(a.out, JSON.stringify({ note: 'devnet test crowd: our own wallets (founder 2026-09-30)', deposits: out }, null, 1));
  await new Promise((r) => setTimeout(r, spread * (0.5 + Math.random())));
}
console.log(JSON.stringify({ deposits: out.length, wallets: new Set(out.map((o) => o.address)).size, first: out[0]?.at, last: out.at(-1)?.at }));
process.exit(0);
