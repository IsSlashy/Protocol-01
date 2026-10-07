/**
 * WP10d point 56: what each party receives, from the captured requests (driver.cjs browser-<actor>.jsonl and
 * netlog.cjs server-<tag>.jsonl), and whether one party alone can join a payer datum and a payee datum.
 *
 *   npx tsx scripts/bench/wp10d/netparty.mts --net <network dir> --truth <truth.json> --out <report.json>
 *
 * truth.json: { actors: { <name>: { wallets: [...] } }, payments: [{ id, kind, payer, payee, landedAt (ms),
 *   payer_ids: [...], payee_ids: [...], ids: [payment-specific: tx signatures, nullifiers, commitments, job id] }] }
 * Parties: 'rpc' (Helius: every browser request to *.helius-rpc.com, HTTP and WebSocket), 'vercel' (every browser
 * request to the app origin's /api), 'worker' (what the Vercel role forwards to the worker, from server-vercel.jsonl,
 * plus nothing else reaches it), 'relayer-key' (on chain, public). Each browser actor stands for one IP.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeSubmission } from '../../../packages/pool-core/src/relayer/submission.ts';
import { decodeStatement } from '../../../packages/pool-core/src/vjs.ts';
import { toHex } from '../../../packages/pool-core/src/felt.ts';
import { createHash } from 'node:crypto';

const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const NET = arg('net')!; const TRUTH = arg('truth')!; const OUT = arg('out')!;

interface Row { t: number; actor?: string; tag?: string; kind: string; method?: string; url: string; body?: string; bodyHex?: string; bodyLen?: number }
const rows: Row[] = [];
for (const f of readdirSync(NET).filter((x) => x.endsWith('.jsonl'))) {
  for (const l of readFileSync(join(NET, f), 'utf8').split('\n')) { if (!l.trim()) continue; try { rows.push(JSON.parse(l)); } catch { /* skip */ } }
}
const truth = JSON.parse(readFileSync(TRUTH, 'utf8')) as {
  actors: Record<string, { wallets: string[] }>;
  payments: { id: string; kind: string; payer: string; payee: string; sentFrom?: number; landedAt: number; payer_ids: string[]; payee_ids: string[]; ids: string[] }[];
};

const B58 = /[1-9A-HJ-NP-Za-km-z]{32,88}/g;
const HEX = /\b[0-9a-f]{64}\b/g;
/** identifiers a request carries: base58 (addresses, signatures), 32-byte hex, and for a binary submission its statement */
function idsOf(r: Row): string[] {
  const out = new Set<string>();
  const text = `${r.url.replace(/api-key=<redacted>/, '')} ${r.body ?? ''}`;
  for (const m of text.match(B58) ?? []) out.add(m);
  for (const m of text.match(HEX) ?? []) out.add(m);
  if (r.bodyHex && r.bodyLen) {
    try {
      const sub = decodeSubmission(Uint8Array.from(Buffer.from(r.bodyHex, 'hex')));
      const st = decodeStatement(sub.statement);
      for (const x of [st.nf1, st.nf2, st.cm1, st.cm2]) out.add(toHex(x));
      out.add(createHash('sha256').update(sub.statement).digest('hex').slice(0, 32));
      if (sub.recipient && sub.recipient.some((b: number) => b !== 0)) out.add(Buffer.from(sub.recipient).toString('hex'));
    } catch { out.add(`<binary ${r.bodyLen} B>`); }
  }
  const q = /[?&]id=([0-9a-f]{32})/.exec(r.url); if (q) out.add(q[1]);
  return [...out];
}
function rpcMethod(r: Row): string | null {
  try { const j = JSON.parse(r.body ?? ''); return Array.isArray(j) ? j.map((x) => x.method).join('+') : j.method ?? null; } catch { return null; }
}

function partyOf(r: Row): string | null {
  if (r.actor) {
    if (/helius-rpc\.com/.test(r.url)) return 'rpc';
    if (/^https?:\/\/localhost:3010\/api\//.test(r.url)) return 'vercel';
    if (/^wss?:\/\/localhost:3010\//.test(r.url) || /\/_next\//.test(r.url) || !/^https?:\/\/localhost:3010\/api/.test(r.url)) return null; // page assets, dev reload
    return null;
  }
  if (r.tag === 'vercel' && /127\.0\.0\.1:8790/.test(r.url)) return 'worker';
  if ((r.tag === 'vercel' || r.tag === 'worker') && /helius-rpc\.com/.test(r.url)) return `rpc-from-${r.tag}`;
  return null;
}

const report: Record<string, unknown> = { generated: new Date().toISOString(), parties: {} as Record<string, unknown>, joins: [] as unknown[] };
const byParty = new Map<string, { actor: string; t: number; ids: string[]; what: string }[]>();
for (const r of rows) {
  const p = partyOf(r);
  if (!p || r.kind === 'ws-open' || r.kind === 'note') continue;
  const what = rpcMethod(r) ?? `${r.method ?? r.kind} ${r.url.replace(/^https?:\/\/[^/]+/, '').replace(/\?.*$/, '')}`;
  const list = byParty.get(p) ?? [];
  list.push({ actor: r.actor ?? r.tag ?? '?', t: r.t, ids: idsOf(r), what });
  byParty.set(p, list);
}

for (const [p, list] of byParty) {
  const perActor: Record<string, { requests: number; what: Record<string, number>; firstT: number; lastT: number }> = {};
  for (const e of list) {
    const a = (perActor[e.actor] ??= { requests: 0, what: {}, firstT: e.t, lastT: e.t });
    a.requests++; a.what[e.what] = (a.what[e.what] ?? 0) + 1; a.lastT = Math.max(a.lastT, e.t);
  }
  (report.parties as Record<string, unknown>)[p] = perActor;
}

// the payment-specific data of each payment also include what its payer's relay POSTs carried (nullifiers,
// commitments, job id, recipient) between sentFrom and the landing
for (const pay of truth.payments) {
  if (!pay.sentFrom) continue;
  for (const r of rows) {
    if (r.actor !== pay.payer || r.method !== 'POST' || !/\/api\/v2\/relay/.test(r.url) || r.t < pay.sentFrom || r.t > pay.landedAt) continue;
    for (const x of idsOf(r)) if (!x.startsWith('<')) pay.ids.push(x);
  }
  pay.ids = [...new Set(pay.ids)];
}

// joins: for each payment and party, a payment-specific datum the party got from BOTH the payer's and the payee's
// browser, or a payer datum and a payee datum in requests of the same browser (the same IP)
for (const pay of truth.payments) {
  for (const [p, list] of byParty) {
    const fromPayer = list.filter((e) => e.actor === pay.payer);
    const fromPayee = list.filter((e) => e.actor === pay.payee);
    const set = (es: typeof list) => new Set(es.flatMap((e) => e.ids));
    const payerIds = set(fromPayer); const payeeIds = set(fromPayee);
    const shared = pay.ids.filter((x) => payerIds.has(x) && payeeIds.has(x));
    const payeeDataFromPayer = pay.payee_ids.filter((x) => payerIds.has(x));
    const payerDataFromPayee = pay.payer_ids.filter((x) => payeeIds.has(x));
    // timing: payee requests in the 120 s after the landing that carry a payment-specific datum
    const payeeAfter = fromPayee.filter((e) => e.t >= pay.landedAt && e.t <= pay.landedAt + 120_000 && e.ids.some((x) => pay.ids.includes(x)));
    (report.joins as unknown[]).push({
      payment: pay.id, party: p, payerRequests: fromPayer.length, payeeRequests: fromPayee.length,
      sharedPaymentIds: shared, payeeDataInPayerRequests: payeeDataFromPayer, payerDataInPayeeRequests: payerDataFromPayee,
      payeeRequestsOnThisPaymentWithin120s: payeeAfter.length,
      join: shared.length > 0 || payeeDataFromPayer.length > 0 || payerDataFromPayee.length > 0,
    });
  }
}
writeFileSync(OUT, JSON.stringify(report, null, 1));
const joins = (report.joins as { join: boolean; payment: string; party: string }[]).filter((j) => j.join);
console.log(`parties ${[...byParty.keys()].join(', ')}; payments ${truth.payments.length}; joins ${joins.length}${joins.length ? ': ' + joins.map((j) => `${j.payment}@${j.party}`).join(' ') : ''}`);
