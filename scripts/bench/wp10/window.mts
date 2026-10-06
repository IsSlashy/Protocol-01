/**
 * WP10c (founder point 51): the checkpoint window W = 3E on devnet through vp_config_propose then vp_config_apply
 * (P_DELAY slots later; 150 on devnet). Every other parameter, the treasury share and the deposit fee are kept as
 * they are on chain.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/window.mts --authority <keypair> --log <jsonl> --phase propose|apply|show [--mult 3]
 */
import { args, devnet, loadKey, send } from './common.mts';
import { readConfigParams, vpConfigApply, vpConfigPropose } from '../../../packages/pool-core/src/chain/admin.ts';
import { pdas } from '../../../packages/pool-core/src/chain/ix.ts';

const a = args();
const conn = await devnet(a['rpc-env']);
const cfg = async () => readConfigParams(new Uint8Array((await conn.getAccountInfo(pdas.config(0n), 'confirmed'))!.data));
const c = await cfg();
const show = (x: typeof c) => ({ E: x.params[11].toString(), W: x.params[12].toString(), delay: x.params[16].toString(), claims: x.params[20].toString(), pendingW: x.pending[12].toString(), pendingSlot: x.pendingSlot.toString(), treasuryShare: x.treasuryShare.toString(), depositFeeBps: x.depositFeeBps.toString() });
console.log(JSON.stringify({ before: show(c), slot: await conn.getSlot('confirmed') }));
if (a.phase === 'propose') {
  const auth = loadKey(a.authority);
  const p = c.params.slice();
  p[12] = BigInt(a.mult ?? '3') * p[11];
  await send(conn, [vpConfigPropose(auth.publicKey, 0n, p, c.treasuryShare, c.depositFeeBps)], [auth], `vp_config_propose W=${p[12]}`, a.log);
} else if (a.phase === 'apply') {
  const auth = loadKey(a.authority);
  await send(conn, [vpConfigApply(auth.publicKey, 0n)], [auth], 'vp_config_apply', a.log);
}
console.log(JSON.stringify({ after: show(await cfg()) }));
