/** prints {slot, last checkpoint slot, E, W, finalized} of the devnet v2 config (WP10c flood timing) */
import { devnet } from './common.mts';
import { pdas } from '../../../packages/pool-core/src/chain/ix.ts';
import { readU64le } from '../../../packages/pool-core/src/felt.ts';
const conn = await devnet();
const c = new Uint8Array((await conn.getAccountInfo(pdas.config(0n), 'confirmed'))!.data);
console.log(JSON.stringify({ slot: await conn.getSlot('confirmed'), fin: await conn.getSlot('finalized'), last: readU64le(c, 680).toString(), E: readU64le(c, 48 + 88).toString(), W: readU64le(c, 48 + 96).toString() }));
