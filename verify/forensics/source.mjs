/**
 * The chain a forensic run reads, behind one interface:
 *   tx(sig)            -> normalized transaction (model.mjs) or null
 *   history(addr)      -> [{ sig, slot, time, ok }] OLDEST FIRST, paginated to the end (or cap)
 *   all()              -> every transaction (local only; null over RPC)
 *   stats()            -> request counters
 * rpcSource caches every answer on disk (one file per request) so a rerun spends
 * no credits; the URL never reaches a file name, a log or an error.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRpc } from '../lib/rpc.mjs';
import { fromLocal, fromRpc, namesOf } from './model.mjs';

// answers that change as the chain grows (the newest history page, an account today) carry the snapshot tag in their
// cache key: a run with a new tag reads them again, a rerun with the same tag reads the disk
const MOVING = new Set(['getSignaturesForAddress', 'getAccountInfo']);

export function cached(cacheDir, rpc, { snapshot = null } = {}) {
  mkdirSync(cacheDir, { recursive: true });
  let hits = 0;
  const call = async (method, params) => {
    const key = snapshot && MOVING.has(method) ? [method, params, snapshot] : [method, params];
    const f = join(cacheDir, `${createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 40)}.json`);
    const raise = (rpcError) => { const e = new Error(`${method}: ${JSON.stringify(rpcError)}`); e.rpcError = rpcError; throw e; };
    if (existsSync(f)) { hits++; const c = JSON.parse(readFileSync(f, 'utf8')); return c?.__rpcError ? raise(c.__rpcError) : c; }
    let r;
    // a JSON-RPC error answer (not a rate limit: makeRpc retries those) is cached too, so a rerun spends nothing
    try { r = await rpc(method, params); } catch (e) { if (e.rpcError) { writeFileSync(f, JSON.stringify({ __rpcError: e.rpcError })); } throw e; }
    if (r !== null && r !== undefined) writeFileSync(f, JSON.stringify(r));
    return r;
  };
  call.hits = () => hits;
  return call;
}

export function rpcSource({ url, cacheDir, minIntervalMs = 40, historyCap = 20_000, rpcImpl, snapshot = null }) {
  const rpc = rpcImpl ?? makeRpc(url, { minIntervalMs });
  const call = cached(cacheDir, rpc, { snapshot });
  const txs = new Map();
  const hist = new Map();
  const unread = [];
  const src = {
    kind: 'rpc',
    /** reads many transactions with `concurrency` requests in flight (each still paced and cached): the RPC's
     * latency, not its rate limit, bounds a sequential walk */
    async prefetch(sigs, concurrency = 16) {
      const todo = [...new Set(sigs)].filter((s) => !txs.has(s));
      let i = 0;
      await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, async () => { while (i < todo.length) await src.tx(todo[i++]); }));
    },
    async tx(sig) {
      if (!txs.has(sig)) {
        let t = null;
        try {
          t = fromRpc(sig, await call('getTransaction', [sig, { encoding: 'json', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]));
        } catch (e) {
          // devnet carries version 1 transactions (verify/records/txv1-chunk-2026-09-23): ask again for version 1
          if (e.rpcError?.code !== -32015) throw e;
          try { t = fromRpc(sig, await call('getTransaction', [sig, { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }])); } catch { t = null; }
          if (!t) unread.push(sig);
        }
        txs.set(sig, t);
      }
      return txs.get(sig);
    },
    async history(addr, { cap = historyCap } = {}) {
      const key = `${addr}:${cap}`;
      if (hist.has(key)) return hist.get(key);
      const out = []; let before;
      // NEWEST FIRST from the endpoint: paginate to the end, then reverse (deposit-walk.mjs trap)
      for (;;) {
        const page = await call('getSignaturesForAddress', [addr, { limit: 1000, ...(before ? { before } : {}), commitment: 'confirmed' }]) ?? [];
        out.push(...page.map((s) => ({ sig: s.signature, slot: s.slot, time: s.blockTime ?? null, ok: !s.err })));
        if (page.length < 1000 || out.length >= cap) break;
        before = page[page.length - 1].signature;
      }
      const r = out.reverse(); r.truncated = out.length >= cap;
      hist.set(key, r);
      return r;
    },
    /** owner and data size of an account today (public): { owner, space } or null when it does not exist */
    async account(addr) {
      const r = await call('getAccountInfo', [addr, { encoding: 'base64', dataSlice: { offset: 0, length: 0 }, commitment: 'confirmed' }]);
      const v = r?.value;
      return v ? { owner: v.owner, space: v.space ?? null } : null;
    },
    all: () => null,
    stats: () => ({ requests: rpc.calls?.() ?? null, cacheHits: call.hits(), unread: unread.length, perMethod: rpc.stats?.() ?? null }),
  };
  return src;
}

/** records: what a local run wrote: the litesvm landed transactions (an array), or { landed, accounts } where
 * accounts maps an address to its owner and data size at the end of the run (null: it does not exist). */
export function localSource(records) {
  const landed = Array.isArray(records) ? records : records.landed;
  const accounts = Array.isArray(records) ? null : records.accounts;
  const txs = landed.map(fromLocal).sort((a, b) => a.slot - b.slot);
  const bySig = new Map(txs.map((t) => [t.sig, t]));
  const byAddr = new Map();
  for (const t of txs) for (const a of namesOf(t)) { if (!byAddr.has(a)) byAddr.set(a, []); byAddr.get(a).push(t); }
  let reads = 0;
  return {
    kind: 'local',
    async prefetch() {},
    async tx(sig) { reads++; return bySig.get(sig) ?? null; },
    async history(addr) { reads++; return (byAddr.get(addr) ?? []).map((t) => ({ sig: t.sig, slot: t.slot, time: t.time, ok: t.ok })); },
    async account(addr) { reads++; return accounts ? (accounts[addr] ?? null) : undefined; },
    all: () => txs,
    stats: () => ({ reads }),
  };
}
