/**
 * WP10c: the relayer's reusable operator buffers on devnet (init_operator_buffer; 2 on devnet, 1 in the mainnet
 * budget). Each buffer keypair signs its creation once and is then dropped (never saved). --close <pubkeys> gives a
 * FREE buffer's rent back to the operator (close_operator_buffer).
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/operator.mts --operator <keypair> --n 2 --log <jsonl> --out <json>
 */
import { writeFileSync } from 'node:fs';
import { Keypair, PublicKey } from '@solana/web3.js';
import { args, devnet, loadKey, send } from './common.mts';
import { closeOperatorBuffer, decodeLease, initOperatorBuffer } from '../../../packages/pool-core/src/chain/operator.ts';
import { pdas } from '../../../packages/pool-core/src/chain/ix.ts';
import { BUFFER_BYTES } from '../../../packages/pool-core/src/constants.ts';

const a = args();
const conn = await devnet(a['rpc-env']);
const op = loadKey(a.operator);
const b0 = await conn.getBalance(op.publicKey, 'confirmed');
const out: Record<string, unknown> = { operator: op.publicKey.toBase58(), balanceBefore: b0 };
if (a.close) {
  for (const k of a.close.split(',')) await send(conn, [closeOperatorBuffer(op.publicKey, new PublicKey(k))], [op], `close_operator_buffer ${k}`, a.log);
} else {
  const rent = await conn.getMinimumBalanceForRentExemption(BUFFER_BYTES, 'confirmed');
  const bufs: string[] = [];
  for (let i = 0; i < Number(a.n ?? '2'); i++) {
    const b = Keypair.generate();
    await send(conn, initOperatorBuffer(op.publicKey, b.publicKey, rent), [op, b], `init_operator_buffer ${b.publicKey.toBase58()}`, a.log);
    bufs.push(b.publicKey.toBase58());
  }
  out.buffers = bufs; out.bufferRent = rent;
  out.leases = await Promise.all(bufs.map(async (k) => {
    const i = await conn.getAccountInfo(pdas.lease(new PublicKey(k)), 'confirmed');
    return { lease: pdas.lease(new PublicKey(k)).toBase58(), lamports: i?.lamports, state: i ? decodeLease(new Uint8Array(i.data)) : null };
  }));
}
out.balanceAfter = await conn.getBalance(op.publicKey, 'confirmed');
if (a.out) writeFileSync(a.out, JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v instanceof PublicKey ? v.toBase58() : v), 1));
console.log(JSON.stringify({ buffers: out.buffers, before: b0, after: out.balanceAfter }));
