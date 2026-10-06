/**
 * WP10c: the CU of every instruction a key signed on devnet since --since-slot (the largest consumption per
 * instruction name, the count, the fees), read from the chain. Used for the WP6 margin rule (cap / 1.46).
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/cuflow.mts --key <pubkey> --since-slot <slot> --out <json>
 */
import { writeFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { args, devnet } from './common.mts';
const a = args();
const conn = await devnet(a['rpc-env']);
const key = new PublicKey(a.key);
const since = Number(a['since-slot'] ?? 0);
const sigs: { signature: string; slot: number; err: unknown }[] = [];
let before: string | undefined;
for (;;) {
  const page = await conn.getSignaturesForAddress(key, { before, limit: 1_000 }, 'confirmed');
  if (!page.length) break;
  for (const s of page) if (s.slot > since) sigs.push(s);
  before = page[page.length - 1].signature;
  if (page[page.length - 1].slot <= since) break;
}
const by: Record<string, { n: number; maxCu: number; failed: number; delta: number; fees: number }> = {};
let first: { slot: number; pre: number } | null = null; let last: { slot: number; post: number } | null = null; let sumDelta = 0;
let fees = 0; let failed = 0; let payerTxs = 0;
for (let i = 0; i < sigs.length; i += 1) {
  // raw JSON-RPC: the relayer's v1 transactions are refused by @solana/web3.js getTransaction (version 1)
  let t: { slot: number; meta: { fee: number; err: unknown; computeUnitsConsumed?: number; logMessages?: string[]; preBalances: number[]; postBalances: number[]; loadedAddresses?: { writable: string[]; readonly: string[] } }; transaction: { message: { accountKeys: (string | { pubkey: string })[] } } } | null = null;
  for (let k = 0; k < 4 && !t; k++) {
    const r = await fetch(conn.rpcEndpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [sigs[i].signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 1 }] }) }).then((x) => x.json()).catch(() => null) as { result?: typeof t } | null;
    t = r?.result ?? null;
    if (!t) await new Promise((ok) => setTimeout(ok, 500));
  }
  if (!t?.meta) continue;
  const keys = t.transaction.message.accountKeys.map((k) => new PublicKey(typeof k === 'string' ? k : k.pubkey));
  if (keys[0].equals(key)) { fees += t.meta.fee; payerTxs++; }
  const names = (t.meta.logMessages ?? []).filter((l) => l.startsWith('Program log: Instruction: ')).map((l) => l.slice(26)).join('+') || 'system';
  const b = (by[names] ??= { n: 0, maxCu: 0, failed: 0, delta: 0, fees: 0 });
  b.n++; b.maxCu = Math.max(b.maxCu, t.meta.computeUnitsConsumed ?? 0);
  // the key's own balance change in this transaction (static keys, then the loaded ones of a v0 transaction)
  const all = [...keys.map((k) => k.toBase58()), ...((t.meta.loadedAddresses?.writable ?? []).map((k) => k.toString())), ...((t.meta.loadedAddresses?.readonly ?? []).map((k) => k.toString()))];
  const ix = all.indexOf(key.toBase58());
  if (ix >= 0) {
    const d = (t.meta.postBalances[ix] ?? 0) - (t.meta.preBalances[ix] ?? 0);
    b.delta += d; sumDelta += d; if (ix === 0) b.fees += t.meta.fee;
    if (!first || t.slot < first.slot) first = { slot: t.slot, pre: t.meta.preBalances[ix] };
    if (!last || t.slot >= last.slot) last = { slot: t.slot, post: t.meta.postBalances[ix] };
  }
  if (t.meta.err) { b.failed++; failed++; }
}
const out = { key: a.key, since, txs: sigs.length, payerTxs, fees, failed, cap: 1_399_850, marginCap: Math.floor(1_399_850 / 1.46), first, last, sumDelta, startToEnd: first && last ? last.post - first.pre : null, by };
if (a.out) writeFileSync(a.out, JSON.stringify(out, null, 1));
console.log(JSON.stringify({ txs: out.txs, failed, fees, maxByIx: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.maxCu])) }));
process.exit(0);
