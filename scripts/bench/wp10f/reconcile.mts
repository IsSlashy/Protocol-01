/**
 * Test tooling (not product code). WP10f item 5: after the crowd run, attribute every pool transaction of the run window to its actor from the wallets'
 * own notes (a VJS output that a wallet owns: its change, or a payment it received), so that flows the driver could not
 * record (a send interrupted by a restart, an exit whose wallet gave up waiting while the relayer still released it)
 * are in the ground truth too. Reads the run's vaults; never prints a key. Devnet only.
 *
 *   reconcile.mts --dir <run dir> --truth <ground truth dir> --since <ISO time> [--base http://127.0.0.1:8790]
 */
import { writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Connection } from '@solana/web3.js';
import { args, rpcUrl, DEVNET_GENESIS } from '../wp10/common.mts';
import { pdas } from '../../../packages/pool-core/src/chain/ix.ts';
import { big, openWallet, transport } from './crowd-lib.mts';

const a = args();
const conn = new Connection(rpcUrl(a['rpc-env']), { commitment: 'confirmed' });
if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error('not devnet: refusing');
const base = a.base ?? 'http://127.0.0.1:8790';
const f = transport(base, join(a.dir, 'mirror-cache'));
const since = Date.parse(a.since) / 1000;

// every pool transaction since the run start, with its VJS events (nf1, cm1, cm2), recipient and v_out
const txs: { sig: string; time: number; slot: number; cms: string[]; nf1: string; vOut: number; recipient: string | null; cu: number | null }[] = [];
let before: string | undefined;
let done = false;
while (!done) {
  const page = await conn.getSignaturesForAddress(pdas.acc(0n), { limit: 500, before }, 'confirmed');
  if (!page.length) break;
  for (const it of page) {
    if ((it.blockTime ?? 0) < since) { done = true; break; }
    const t = await conn.getTransaction(it.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    const ev = (t?.meta?.logMessages ?? []).filter((l) => l.startsWith('Program data: ')).map((l) => Buffer.from(l.slice(14).split(' ')[0], 'base64')).filter((e) => e.subarray(0, 7).toString() === 'P1V2VJS');
    if (!ev.length) continue;
    const e = ev[0];
    const keys = t!.transaction.message.getAccountKeys({ accountKeysFromLookups: t!.meta!.loadedAddresses });
    const deltas = t!.meta!.postBalances.map((p, i) => p - t!.meta!.preBalances[i]);
    const recIdx = deltas.findIndex((d, i) => i > 0 && d >= 1_600_000);
    txs.push({ sig: it.signature, time: it.blockTime ?? 0, slot: t!.slot, nf1: e.subarray(11, 43).toString('hex'), cms: [e.subarray(75, 107).toString('hex'), e.subarray(107, 139).toString('hex')], vOut: recIdx >= 0 ? deltas[recIdx] : 0, recipient: recIdx >= 0 ? keys.get(recIdx)?.toBase58() ?? null : null, cu: t!.meta!.computeUnitsConsumed ?? null });
  }
  before = page[page.length - 1].signature;
}
console.log(`pool transactions since ${a.since}: ${txs.length}`);

// each wallet of the run: the commitments of the notes it owns (change or received)
const owners = new Map<string, { actor: string; role: string }>();
const names = readdirSync(join(a.dir, 'vaults')).filter((n) => n.endsWith('.backup.bin')).map((n) => n.replace('.backup.bin', ''));
for (const name of names) {
  const w = await openWallet(name, join(a.dir, 'vaults'), conn, f, base);
  await w.sync();
  for (const n of w.notes()) {
    if (!n.cm || n.kind === 1) continue;
    const received = (w.vault().get(n.id)?.data as Record<string, string> | undefined)?.received === '1';
    owners.set(Buffer.from(n.cm).toString('hex'), { actor: name, role: received ? 'received' : 'change' });
  }
}
const rows = txs.map((t) => {
  const hits = t.cms.map((c) => owners.get(c)).filter(Boolean) as { actor: string; role: string }[];
  const spender = hits.find((h) => h.role === 'change')?.actor ?? null;
  const payee = hits.find((h) => h.role === 'received')?.actor ?? null;
  return { ...t, spender, payee, kind: t.vOut > 0 ? 'exit' : payee ? 'payment' : spender ? 'internal (link, redemption or merge)' : 'not ours' };
});
writeFileSync(join(a.truth, 'reconciled-pool-txs.json'), JSON.stringify({ since: a.since, note: 'attributed from the run wallets own notes (change = spender, received = payee); not ours = other devnet users or flows whose outputs no run wallet owns', rows }, big, 1));
const by: Record<string, number> = {};
for (const r of rows) by[r.kind] = (by[r.kind] ?? 0) + 1;
console.log(JSON.stringify(by));
process.exit(0);
