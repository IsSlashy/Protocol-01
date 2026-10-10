import { NextResponse } from 'next/server';
import { createClient, type VercelKV } from '@vercel/kv';
import { Connection } from '@solana/web3.js';
import { rpcUrl } from '@/lib/metrics/onchain';
import { readV2Metrics, type DoorTally, type V2Metrics } from '@/lib/metrics/v2';

/**
 * The v2 counter of /explorer (founder point 52): aggregates of the v2 value pool, read here with the server's RPC
 * (v2MetricsRpc below), so no visitor's browser reads the pool.
 *
 * The same 60 s snapshot as /api/metrics: a counter that ticked per transaction would invite matching a deposit to
 * its increment. A snapshot is cached only when every figure was read; a partial one is served, not pinned.
 *
 * The running count of deposits per size (lib/metrics/v2.ts, advanceDoorTally) is kept in KV (memory without KV)
 * and never returned: it holds a signature cursor, which is no business of the page.
 */
export const dynamic = 'force-dynamic';
export const revalidate = 0;

const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
const kv: VercelKV | null = url && token ? createClient({ url, token }) : null;

/**
 * The RPC of this counter (founder 2026-10-10): an explicit EXPLORER_RPC_URL, else the site's own server-side v2 RPC
 * (the first entry of P01_V2_RPC_URLS, the key /api/v2/read uses; a server variable, never a public one), else the
 * /api/metrics rule. On the keyless public endpoint the first deposit count took about 105 minutes.
 */
function v2MetricsRpc(): string {
  const v2 = (process.env.P01_V2_RPC_URLS ?? '').split(',').map((s) => s.trim()).find(Boolean);
  return process.env.EXPLORER_RPC_URL || v2 || rpcUrl();
}

/**
 * The pool era, read as lib/v2/service.ts reads it (P01_V2_ERA, 0 when unset: era 0 is the one live on devnet since
 * 2026-10-04). Not the browser's variable: the metrics sources name no public variable (lib/metrics/onchain.test.ts).
 */
const ERA = BigInt(process.env.P01_V2_ERA || '0');
const CACHE_KEY = `metrics:v2:era${ERA}`;
const TALLY_KEY = `metrics:v2:doors:era${ERA}`;
const TTL_SEC = 60;
const TALLY_TTL_SEC = 30 * 24 * 3600;
/** Time the deposit count may take per request; a cold count finishes over a few requests. */
const TALLY_BUDGET_MS = 6_000;

let memSnapshot: V2Metrics | null = null;
let memTally: DoorTally | null = null;
let inflight: Promise<V2Metrics> | null = null;

const complete = (m: V2Metrics) =>
  m.live && m.notes !== null && m.poolTxs !== null && m.solHeld !== null && m.checkpointAgeSec !== null && m.deposits !== null;

async function refresh(): Promise<V2Metrics> {
  const prev = kv ? ((await kv.get<DoorTally>(TALLY_KEY).catch(() => null)) ?? memTally) : memTally;
  const { metrics, tally } = await readV2Metrics(new Connection(v2MetricsRpc(), 'confirmed'), ERA, {
    tally: prev,
    tallyBudgetMs: TALLY_BUDGET_MS,
  });
  if (tally) {
    memTally = tally;
    if (kv) await kv.set(TALLY_KEY, tally, { ex: TALLY_TTL_SEC }).catch(() => undefined);
  }
  if (complete(metrics)) {
    memSnapshot = metrics;
    if (kv) await kv.set(CACHE_KEY, metrics, { ex: TTL_SEC }).catch(() => undefined);
  }
  return metrics;
}

export async function GET() {
  const headers = { 'Cache-Control': 'public, max-age=30' };
  if (memSnapshot && Date.now() - memSnapshot.snapshotAt < TTL_SEC * 1000) return NextResponse.json(memSnapshot, { headers });
  if (kv) {
    const cached = await kv.get<V2Metrics>(CACHE_KEY).catch(() => null);
    if (cached) return NextResponse.json(cached, { headers });
  }
  inflight ??= refresh().finally(() => {
    inflight = null;
  });
  return NextResponse.json(await inflight, { headers });
}
