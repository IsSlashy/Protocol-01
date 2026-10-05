/**
 * WP10 fees: the Solana fees an account paid between two times, from the transactions themselves (meta.fee, the
 * signature count, compute units, and whether the transaction carries a v2 pool event). Read only.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10/fees.mts --address <key> --from <ISO> --to <ISO> [--out <json>]
 */
import { writeFileSync } from 'node:fs';
import { PublicKey } from '@solana/web3.js';
import { args, devnet } from './common.mts';

const a = args();
const conn = await devnet(a['rpc-env']);
const addr = new PublicKey(a.address);
const from = Date.parse(a.from) / 1000; const to = Date.parse(a.to ?? new Date().toISOString()) / 1000;
const sigs: { signature: string; blockTime?: number | null }[] = [];
let before: string | undefined;
for (;;) {
  const page = await conn.getSignaturesForAddress(addr, { limit: 1000, before }, 'confirmed');
  if (!page.length) break;
  for (const s of page) if (s.blockTime && s.blockTime >= from && s.blockTime <= to) sigs.push(s);
  const last = page[page.length - 1];
  if (!last.blockTime || last.blockTime < from) break;
  before = last.signature;
}
const rows: { sig: string; fee: number; nsig: number; cu: number | null; payer: boolean; event: string | null; err: boolean; version?: string }[] = [];
// raw JSON-RPC: the relayer also sends version-1 transactions (chain/txv1.ts), which web3.js does not decode
const url = (conn as unknown as { rpcEndpoint: string }).rpcEndpoint;
for (const s of sigs) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [s.signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 1 }] }) });
  const t = (await res.json() as { result?: { meta?: { fee?: number; computeUnitsConsumed?: number; logMessages?: string[]; err?: unknown }; transaction: { signatures: string[]; message: { accountKeys: string[] } }; version?: unknown } }).result;
  if (!t) continue;
  const ev = (t.meta?.logMessages ?? []).filter((l) => l.startsWith('Program data: ')).map((l) => Buffer.from(l.slice(14).split(' ')[0], 'base64').subarray(0, 7).toString()).find((x) => x.startsWith('P1V2')) ?? null;
  rows.push({ sig: s.signature, fee: t.meta?.fee ?? 0, nsig: t.transaction.signatures.length, cu: t.meta?.computeUnitsConsumed ?? null, payer: t.transaction.message.accountKeys[0] === addr.toBase58(), event: ev, err: !!t.meta?.err, version: String(t.version ?? 'legacy') } as never);
}
const paid = rows.filter((r) => r.payer);
const total = paid.reduce((s, r) => s + r.fee, 0);
const base = paid.reduce((s, r) => s + 5000 * r.nsig, 0);
const byEvent: Record<string, number> = {};
for (const r of paid) byEvent[r.event ?? 'none'] = (byEvent[r.event ?? 'none'] ?? 0) + 1;
const versions: Record<string, number> = {};
for (const r of paid) versions[r.version ?? '?'] = (versions[r.version ?? '?'] ?? 0) + 1;
const summary = { versions, address: addr.toBase58(), from: a.from, to: a.to, transactions: rows.length, paidByAddress: paid.length, failed: paid.filter((r) => r.err).length, feeLamports: total, baseLamports: base, priorityLamports: total - base, byEvent };
console.log(JSON.stringify(summary));
if (a.out) writeFileSync(a.out, JSON.stringify({ summary, rows }, null, 1));
