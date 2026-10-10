/** perf-2026-10-10: devnet balances of the named key files and the lease state of operator buffers (read only). */
import { args, devnet, loadKey, pk } from '../wp10/common.mts';
import { pdas } from '../../../packages/pool-core/src/chain/ix.ts';
import { decodeLease } from '../../../packages/pool-core/src/chain/operator.ts';

const a = args();
const conn = await devnet();
for (const f of (a.keys ?? '').split(',').filter(Boolean)) {
  const k = loadKey(f);
  console.log(`${f.split(/[\/]/).pop()} ${k.publicKey.toBase58().slice(0, 8)} ${(await conn.getBalance(k.publicKey, 'confirmed')) / 1e9} SOL`);
}
for (const b of (a.buffers ?? '').split(',').filter(Boolean)) {
  const acc = await conn.getAccountInfo(pk(b), 'confirmed');
  const l = await conn.getAccountInfo(pdas.lease(pk(b)), 'confirmed');
  const d = l ? decodeLease(new Uint8Array(l.data)) : null;
  console.log(`buffer ${b.slice(0, 8)} exists=${!!acc} lease=${d ? JSON.stringify({ leased: d.leased, nonce: d.nonce.toString(), lessee: d.lessee.toBase58().slice(0, 8) }) : 'none'}`);
}
for (const p of (a.pubkeys ?? '').split(',').filter(Boolean)) console.log(`${p.slice(0, 8)} ${(await conn.getBalance(pk(p), 'confirmed')) / 1e9} SOL`);
process.exit(0);
