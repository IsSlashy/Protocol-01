/**
 * WP10 devnet: give back the per-flow buffers an abandoned flow left open before the runner closed them itself
 * (run-live-2c, 2026-10-04). Lists the verifier v2 accounts of the buffer size, keeps those whose header names
 * --authority as their authority (never a leased, protocol-owned one: the program refuses those), and sends
 * close_per_flow for each, signed by that key. Devnet only.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/reclaim.mts --authority <keypair> --log <jsonl>
 */
import { args, devnet, loadKey, send } from './common.mts';
import { aggregateOf, closePerFlow, VERIFIER_V2 } from '../../../packages/pool-core/src/chain/ix.ts';
import { BUFFER_BYTES } from '../../../packages/pool-core/src/constants.ts';

const a = args();
const conn = await devnet(a['rpc-env']);
const auth = loadKey(a.authority);
const accs = await conn.getProgramAccounts(VERIFIER_V2, { commitment: 'confirmed', filters: [{ dataSize: BUFFER_BYTES }] });
let back = 0;
for (const { pubkey, account } of accs) {
  // the authority sits somewhere in the header; match it as bytes so no layout constant is copied here
  const head = Buffer.from(account.data.subarray(0, 256));
  if (head.indexOf(Buffer.from(auth.publicKey.toBytes())) < 0) continue;
  try {
    // D12: a flow stopped after its aggregation holds its aggregate, not its 20 receipts
    const agg = await conn.getAccountInfo(aggregateOf(pubkey), 'confirmed');
    const s = await send(conn, [closePerFlow(auth.publicKey, pubkey, !!agg && agg.lamports > 0)], [auth], `close_per_flow ${pubkey.toBase58()}`, a.log);
    back += account.lamports;
    console.log(`closed ${pubkey.toBase58()} ${account.lamports} lamports (buffer alone) ${s.sig}`);
  } catch (e) {
    console.log(`not closed ${pubkey.toBase58()}: ${(e as Error).message.split('\n')[0].slice(0, 200)}`);
  }
}
console.log(`buffers of the size ${accs.length}, closed back ${back} lamports (buffers alone, receipts or aggregate on top)`);
