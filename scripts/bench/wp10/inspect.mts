/**
 * WP10: read the value pool accounts on devnet (era 0) and print their sizes, lamports, owners and the
 * configuration (parameter block, deposit fee, pause state, totals). Read only.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/inspect.mts [--buffers a,b] [--alt X] [--extra name=address,...]
 */
import { PublicKey } from '@solana/web3.js';
import { args, devnet } from './common.mts';
import { pdas, VERIFIER_V2, ZK_SHIELDED } from '../../../packages/pool-core/src/chain/ix.ts';
import { readU64le } from '../../../packages/pool-core/src/felt.ts';

const a = args();
const conn = await devnet(a['rpc-env']);
const cfg = (await conn.getAccountInfo(pdas.config(0n)))!;
const d = new Uint8Array(cfg.data);
const P = (i: number) => readU64le(d, 48 + 8 * i).toString();
const names = ['asset', 'F', 'C_note', 'V_min', 'V_exit', 'kappa', 'bond', 'lease_slots', 'D_dep', 'D_exit', 'K', 'E', 'W', 'L_out', 'L_fee', 'TVL', 'P_DELAY', 'CU_limit', 'CU_price', 'mig_cap', 'claims', 'n_doors'];
const params: Record<string, string> = {};
names.forEach((n, i) => { params[n] = P(i); });
params.doors = Array.from({ length: Number(P(21)) }, (_, k) => P(22 + k)).join(',');
const k32 = (o: number) => new PublicKey(d.slice(o, o + 32));
const rd128 = (o: number) => (readU64le(d, o) + (readU64le(d, o + 8) << 64n)).toString();
const accounts: [string, PublicKey][] = [
  ['config', pdas.config(0n)], ['vault', pdas.vault(0n)], ['fee pot', pdas.pot(0n)], ['accumulator', pdas.acc(0n)],
  ['queue', k32(760)], ['checkpoint table', k32(792)], ['tree 0', pdas.tree(0n, 0)],
];
const t0 = await conn.getAccountInfo(pdas.tree(0n, 0));
if (t0) accounts.push(['nullifier tree 0', new PublicKey(new Uint8Array(t0.data).slice(24, 56))]);
for (const b of (a.buffers ?? '').split(',').filter(Boolean)) { accounts.push([`leased buffer ${b.slice(0, 6)}`, new PublicKey(b)]); accounts.push([`lease record ${b.slice(0, 6)}`, pdas.lease(new PublicKey(b))]); }
if (a.alt) accounts.push(['lookup table', new PublicKey(a.alt)]);
for (const e of (a.extra ?? '').split(',').filter(Boolean)) { const [n, k] = e.split('='); accounts.push([n, new PublicKey(k)]); }
const rows = [];
for (const [n, k] of accounts) {
  const i = await conn.getAccountInfo(k);
  rows.push({ name: n, address: k.toBase58(), bytes: i?.data.length ?? null, lamports: i?.lamports ?? null, owner: i?.owner.toBase58() ?? null, rentExempt: i ? await conn.getMinimumBalanceForRentExemption(i.data.length) : null });
}
console.log(JSON.stringify({
  at: new Date().toISOString(), program: ZK_SHIELDED.toBase58(), verifierV2: VERIFIER_V2.toBase58(), authority: k32(16).toBase58(),
  params, depositFeeBps: readU64le(d, 904).toString(), treasuryShare: readU64le(d, 888).toString(), paused: readU64le(d, 600).toString(),
  totalIn: rd128(608), totalOut: rd128(624), currentTree: readU64le(d, 664).toString(), openTrees: readU64le(d, 672).toString(), lastCheckpointSlot: readU64le(d, 680).toString(), checkpoints: readU64le(d, 688).toString(),
  accounts: rows,
}, null, 1));
