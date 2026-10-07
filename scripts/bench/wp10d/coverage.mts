/**
 * WP10d item 4: ground truth for the flows forensics pass 1 did not test, as flows lines in the forensics contract
 * (coord/forensics-wp10-records.md): the relayed payments after the WP10c repair (logs/v2f-wp10c-repair l01, l02) and
 * the gate repair (logs/v2f-wp10c-gate-repair1 l02-pay-railway), the WP10b Railway flows of wallet D
 * (logs/v2f-wp10b/run-remote/remote.json) and migrate_v1 4G6t8DNN. Read only: it reads the chain over the RPC and the
 * public parts of the logs; it opens no key file. Each pool transaction is found by its nullifier in the pool logs.
 *
 *   HELIUS_API_KEY=... npx tsx scripts/bench/wp10d/coverage.mts --logs <v2-run/logs> --out <flows jsonl>
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePoolLog } from '../../../packages/pool-core/src/chain/logs.ts';

const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const LOGS = arg('logs')!; const OUT = arg('out')!;
const RPC = `https://devnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`;
const BKUX = 'BKUXbR9cwNearaMFmdGimgKv56XuSMMM2hfiYREpcbpr';
const G2ZOO = 'G2zooj1BhLwJXzReA3F5BNq6D5CyKsuXd4EDncbFYECK';
const POOL = 'GbVM5yvetrSD'; // zk_shielded prefix as the pool logs name it

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  for (let k = 0; k < 6; k++) {
    const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (r.status === 429) { await new Promise((ok) => setTimeout(ok, 1000 * (k + 1))); continue; }
    const j = await r.json() as { result?: T; error?: unknown };
    if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error).slice(0, 200)}`);
    return j.result as T;
  }
  throw new Error(`${method}: rate limited`);
}

interface Tx { slot: number; blockTime: number; meta: { logMessages: string[]; err: unknown }; transaction: { message: { accountKeys: string[] } } }
const txCache = new Map<string, Tx>();
async function tx(sig: string): Promise<Tx> {
  if (!txCache.has(sig)) txCache.set(sig, await rpc<Tx>('getTransaction', [sig, { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]));
  return txCache.get(sig)!;
}
function vjsLogs(t: Tx) {
  const out: ReturnType<typeof parsePoolLog>[] = [];
  for (const l of t.meta.logMessages ?? []) {
    if (!l.startsWith('Program data: ')) continue;
    try { const p = parsePoolLog(Uint8Array.from(Buffer.from(l.slice(14), 'base64'))); if (p) out.push(p); } catch { /* not ours */ }
  }
  return out;
}

/** the relayer's signatures around a slot (paging back from the newest) */
const sigsOf = new Map<string, { signature: string; slot: number }[]>();
async function relayerSigs(relayer: string, minSlot: number): Promise<{ signature: string; slot: number }[]> {
  if (sigsOf.has(`${relayer}:${minSlot}`)) return sigsOf.get(`${relayer}:${minSlot}`)!;
  const all: { signature: string; slot: number }[] = [];
  let before: string | undefined;
  for (;;) {
    const page = await rpc<{ signature: string; slot: number }[]>('getSignaturesForAddress', [relayer, { limit: 1000, before, commitment: 'confirmed' }]);
    if (!page.length) break;
    all.push(...page);
    before = page[page.length - 1].signature;
    if (page[page.length - 1].slot < minSlot) break;
  }
  sigsOf.set(`${relayer}:${minSlot}`, all);
  return all;
}
/** the pool transaction of a flow: by its nullifier when known, else the only VJS of the relayer at that slot */
async function poolTxOf(relayer: string, slot: number, nf1: string | null): Promise<{ sig: string; nf1: string; nf2: string; cm1: string; cm2: string } | null> {
  const used = usedSigs;
  const sigs = (await relayerSigs(relayer, slot - 10)).filter((s) => Math.abs(s.slot - slot) <= 5 && !used.has(s.signature)).sort((x, y) => Math.abs(x.slot - slot) - Math.abs(y.slot - slot));
  const hits: { sig: string; nf1: string; nf2: string; cm1: string; cm2: string }[] = [];
  for (const s of sigs) {
    const t = await tx(s.signature);
    for (const p of vjsLogs(t)) {
      if (!p || p.kind !== 'vjs') continue;
      const h = (x: Uint8Array) => Buffer.from(x).toString('hex');
      if (nf1 === null || h(p.nf1) === nf1) hits.push({ sig: s.signature, nf1: h(p.nf1), nf2: h(p.nf2), cm1: h(p.cm1), cm2: h(p.cm2) });
    }
  }
  // by nullifier: the one hit; by slot: the nearest VJS (sigs are sorted by distance to the recorded slot)
  const pick = nf1 !== null ? (hits.length === 1 ? hits[0] : null) : (hits[0] ?? null);
  if (pick) used.add(pick.sig);
  return pick;
}
const usedSigs = new Set<string>();

const lines: string[] = [];
const flow = (o: Record<string, unknown>) => lines.push(JSON.stringify(o));

// 1. the WP10c repair payments and the gate repair's Railway payment (senders S_i, payees fresh in-memory wallets)
const bodies = join(LOGS, 'v2f-wp10c/live/bodies');
for (const [file, relayer, tag] of [
  ['v2f-wp10c-repair/l01-pay-57.json', BKUX, 'wp10c-repair-l01'],
  ['v2f-wp10c-repair/l02-pay-65.json', BKUX, 'wp10c-repair-l02'],
  ['v2f-wp10c-gate-repair1/l02-pay-railway.json', G2ZOO, 'wp10c-gate-railway'],
] as const) {
  const f = join(LOGS, file);
  if (!existsSync(f)) continue;
  for (const e of JSON.parse(readFileSync(f, 'utf8')) as { i: number; ok: boolean; slot?: string; at?: string }[]) {
    if (!e.ok || !e.slot) continue;
    const bf = join(bodies, `${e.i}.json`);
    const meta = existsSync(bf) ? JSON.parse(readFileSync(bf, 'utf8')) as { id: string; nf1: string; nf2: string } : null;
    const hit = await poolTxOf(relayer, Number(e.slot), meta?.nf1 ?? null);
    const sig = hit?.sig;
    flow({
      id: `${tag}-S${e.i}`, kind: 'request', txs: sig ? [sig] : [], poolTxs: sig ? [sig] : [], at: e.at, slot: e.slot, relayer, matchedBy: meta ? 'nullifier' : 'the nearest VJS of the relayer within 5 slots of the recorded landing slot',
      sender: { person: `S${e.i}`, wallets: [], vault: `logs/v2f-wp10c/live/vaults/S${e.i}.store.json`, note: 'one-time deposit address funded by the bench (test setup: bench common funder); open the vault for its address and deposit' },
      receiver: { person: `fresh in-memory payee of S${e.i}`, wallets: [] },
      statement: hit ? { nf1: hit.nf1, nf2: hit.nf2, cm1: hit.cm1, cm2: hit.cm2, jobId: meta?.id } : null,
    });
  }
}

// 2. the WP10b Railway flows of wallet D (D -> E), through the Railway relayer G2zoo
const remote = join(LOGS, 'v2f-wp10b/run-remote/remote.json');
if (existsSync(remote)) {
  const r = JSON.parse(readFileSync(remote, 'utf8')) as { sends: { mode: string; amount: string; slot: string; nf1: string; at: string }[]; held: { deposit: string; door: string; at: string }[] };
  const dep = r.held[0];
  const depTx = dep ? await tx(dep.deposit) : null;
  const D = depTx ? depTx.transaction.message.accountKeys[0] : null;
  for (const [k, s] of r.sends.entries()) {
    const sig = (await poolTxOf(G2ZOO, Number(s.slot), s.nf1))?.sig;
    flow({
      id: `wp10b-railway-D-E-${k + 1}`, kind: 'request', mode: s.mode, amount: s.amount, txs: sig ? [sig] : [], poolTxs: sig ? [sig] : [], at: s.at, slot: s.slot, relayer: G2ZOO,
      sender: { person: 'D', wallets: D ? [D] : [], txs: dep ? [dep.deposit] : [], note: 'D deposit 0.1 SOL from a bench-funded wallet (test setup: bench common funder)' },
      receiver: { person: 'E', wallets: [] }, statement: { nf1: s.nf1 },
    });
  }
}

// 3. migrate_v1 4G6t8DNN (WP10-DEPLOY 6d): the bench's own v1 note moved into its own v2 balance (sender = receiver)
{
  const sig = '4G6t8DNNoM6xY6JabPR7EdWmHZKdxpc2WXnkm5AKn3zrgTczNpQwzxXdus6VUE9XZ2GZLTcaUjnfmnBcc974TU8m';
  const t = await tx(sig);
  flow({
    id: 'wp10-migrate-v1-4G6t8DNN', kind: 'migration', txs: [sig], poolTxs: [sig], slot: t.slot, at: new Date(t.blockTime * 1000).toISOString(), relayer: t.transaction.message.accountKeys[0],
    sender: { person: 'bench', wallets: ['5ZyYaB8r29K1Mjm8nuEYy7AkNQREwyAsHpb8HSHLcoS9'], txs: ['3wekgfbFuDaZ9XfUzmgcYVaRNYRCeDyrN4dXYSrDm4KgbXcXXDfU9G5RBqBfAcciaNd7HxRMJNnozdk9nhmrRDRT'], note: 'v1 shield into the 0.1 SOL pool, leaf 82, funded by the bench through an ephemeral' },
    receiver: { person: 'bench (its own v2 balance)', wallets: [] },
  });
}

writeFileSync(OUT, lines.join('\n') + '\n');
console.log(`flows ${lines.length}; without a pool tx: ${lines.filter((l) => l.includes('"poolTxs":[]')).length}`);
void appendFileSync; void POOL;
