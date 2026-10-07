/**
 * Founder point 56, TRUTH BUILDER for the fourth viewpoint (RPC provider and operator): the WP10d network capture
 * (browser-<actor>.jsonl of each person, server-vercel.jsonl, server-worker.jsonl) -> what each party RECEIVES, one
 * row per request, with each browser replaced by an IP pseudonym (each person browsed from one IP), plus the ground
 * truth kept apart (pseudonym -> person, the flows).
 *   npx tsx verify/forensics/net/netprep.mts --net <dir> --truth <live/truth.json> --pool-core <packages/pool-core/src>
 *        --view <operator-view dir> --gt <net-truth.json>
 * Parties: 'rpc' (the RPC provider: every request to *.helius-rpc.com, from a browser IP, the Vercel server or the
 * worker), 'vercel' (every browser request to the app's /api), 'worker' (what Vercel forwards to the worker: no client
 * address is forwarded, so its IP is Vercel's). Payload ids: base58 strings, 32-byte hex, a submission's statement
 * fields (decoded as the operator can), the job id of a status request.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const PC = arg('pool-core')!;
const { decodeSubmission } = await import(pathToFileURL(join(PC, 'relayer/submission.ts')).href);
const { decodeStatement } = await import(pathToFileURL(join(PC, 'vjs.ts')).href);
const { b58encode } = await import('../model.mjs');

interface Row { t: number; actor?: string; tag?: string; kind: string; method?: string; url: string; body?: string; bodyHex?: string; bodyLen?: number }
const B58 = /[1-9A-HJ-NP-Za-km-z]{32,88}/g;
const HEX = /\b[0-9a-f]{64}\b/g;
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

export function idsOf(r: Row): string[] {
  const out = new Set<string>();
  const text = `${r.url.replace(/api-key=[^&\s"]*/g, '')} ${r.body ?? ''}`;
  for (const m of text.match(B58) ?? []) out.add(m);
  for (const m of text.match(HEX) ?? []) out.add(m);
  if (r.bodyHex && r.bodyLen) {
    try {
      const sub = decodeSubmission(Uint8Array.from(Buffer.from(r.bodyHex, 'hex')));
      const st = decodeStatement(sub.statement);
      for (const x of [st.root, st.nf1, st.nf2, st.cm1, st.cm2]) out.add(hex(x));
      out.add(createHash('sha256').update(sub.statement).digest('hex').slice(0, 32));
      if (sub.recipient && sub.recipient.some((b: number) => b !== 0)) out.add(hex(sub.recipient));
    } catch { out.add(`<binary ${r.bodyLen} B>`); }
  }
  const q = /[?&]id=([0-9a-f]{32})/.exec(r.url); if (q) out.add(q[1]);
  // a transaction the browser sends through the RPC (a deposit): the provider reads its signers and accounts
  try { const j = JSON.parse(r.body ?? ''); if (j.method === 'sendTransaction') for (const k of txAccounts(Buffer.from(j.params[0], j.params[1]?.encoding === 'base58' ? 'hex' : 'base64'))) out.add(k); } catch { /* not a transaction */ }
  return [...out];
}

/** the account keys of a serialized legacy or v0 transaction (signatures, header, keys) */
export function txAccounts(b: Buffer): string[] {
  let o = 0;
  const cu16 = () => { let v = 0, s = 0; for (;;) { const x = b[o++]; v |= (x & 0x7f) << s; if (!(x & 0x80)) return v; s += 7; } };
  const nSig = cu16(); o += 64 * nSig;
  if (b[o] & 0x80) o++; // v0 prefix
  o += 3;
  const n = cu16(); const keys: string[] = [];
  for (let i = 0; i < n; i++) { keys.push(b58encode(b.subarray(o, o + 32))); o += 32; }
  return keys;
}

function partyOf(r: Row): string | null {
  if (r.actor) {
    if (/helius-rpc\.com/.test(r.url)) return 'rpc';
    if (/^https?:\/\/localhost:3010\/api\//.test(r.url)) return 'vercel';
    return null; // page assets and the dev server's reload socket
  }
  if (r.tag === 'vercel' && /127\.0\.0\.1:8790/.test(r.url)) return 'worker';
  if ((r.tag === 'vercel' || r.tag === 'worker') && /helius-rpc\.com/.test(r.url)) return 'rpc';
  return null;
}
function what(r: Row): string {
  try { const j = JSON.parse(r.body ?? ''); const m = Array.isArray(j) ? j.map((x) => x.method).join('+') : j.method; if (m) return m; } catch { /* not json */ }
  const q = (r.url.split('?')[1] ?? '').split('&').map((x) => x.split('=')[0]).filter(Boolean).join('&');
  return `${r.method ?? r.kind} ${r.url.replace(/^\w+:\/\/[^/]+/, '').replace(/\?.*$/, '')}${q ? `?${q}` : ''}`;
}

const NET = arg('net')!; const VIEW = arg('view')!; const GT = arg('gt')!;
const truth = JSON.parse(readFileSync(arg('truth')!, 'utf8'));
const salt = createHash('sha256').update(`pass2:${Date.now()}`).digest('hex');
const ipOf = new Map<string, string>();
const pseudo = (actor: string) => { if (!ipOf.has(actor)) ipOf.set(actor, `ip-${createHash('sha256').update(salt + actor).digest('hex').slice(0, 6)}`); return ipOf.get(actor)!; };
mkdirSync(VIEW, { recursive: true });
const out: string[] = [];
let n = 0;
for (const f of readdirSync(NET).filter((x) => x.endsWith('.jsonl')).sort()) {
  for (const l of readFileSync(join(NET, f), 'utf8').split('\n')) {
    if (!l.trim()) continue;
    let r: Row; try { r = JSON.parse(l); } catch { continue; }
    if (r.kind === 'note' || r.kind === 'ws-open') continue;
    const party = partyOf(r); if (!party) continue;
    const ip = r.actor ? pseudo(r.actor) : `${r.tag}-server`;
    out.push(JSON.stringify({ t: r.t, party, ip, what: what(r), ids: idsOf(r) }));
    n++;
  }
}
writeFileSync(join(VIEW, 'requests.jsonl'), out.join('\n') + '\n');
writeFileSync(GT, JSON.stringify({ ipToActor: Object.fromEntries([...ipOf].map(([a, i]) => [i, a])), actors: truth.actors, payments: truth.payments, notLanded: truth.notLanded ?? [] }, null, 1));
console.log(`operator view: ${n} requests from ${ipOf.size} browser IPs and the servers; truth ${truth.payments.length} flows`);
