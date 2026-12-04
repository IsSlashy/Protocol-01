/**
 * Standalone relayer and mirror process, apart from the Vercel site (founder
 * decision 2026-10-04 point 10 (e)): node --import tsx src/server/main.ts.
 * Environment: P01_V2_RELAYER_KEYPAIR_FILE (the relayer's own fee key only, a
 * Solana CLI keypair file, read once, never printed), P01_V2_RPC_URLS
 * (comma-separated fan-out list; each provider's terms of service are an open
 * item), P01_V2_ERA, P01_V2_FIRST_SLOT, P01_V2_EPOCH_SLOTS, P01_V2_ALT,
 * P01_V2_OHTTP_SECRET_KEY and P01_V2_OHTTP_KEY_ID (the gateway; during a key rotation the previous key stays open
 * with P01_V2_OHTTP_PREV_SECRET_KEY and P01_V2_OHTTP_PREV_KEY_ID, ohttp/index.ts gatewayKeysFromEnv), P01_V2_LISTEN
 * (host:port, default 127.0.0.1:8787, so a Tor onion service or a reverse proxy
 * sits in front), P01_V2_IP_MODE ('none' by default: the socket address is never
 * read), and the abuse limits P01_V2_MAX_RUNNING, P01_V2_MAX_QUEUED,
 * P01_V2_FLOWS_PER_HOUR, P01_V2_FLOAT_LAMPORTS_PER_HOUR, P01_V2_FLOW_COST_LAMPORTS; P01_V2_SPARE_BUFFER=1 keeps
 * one per-flow buffer made ahead (WP10b); the fixed budget P01_V2_BUDGET_LAMPORTS (default 16 SOL),
 * P01_V2_MAX_LOSS_LAMPORTS (default 1 SOL; the stop-loss is their difference, on by default, read from the chain),
 * P01_V2_STOP_LOSS_LAMPORTS (overrides it), P01_V2_FLOOR_LAMPORTS, P01_V2_LOSS_LAMPORTS_PER_DAY, P01_V2_BUDGET_WAIT_MS.
 * A configured common fee reserve is checked outside payments every P01_V2_FEE_RESERVE_EVERY_MS (300000 by
 * default, 0 disables it). A refill below 80% of the pinned relayer target is journaled in P01_V2_STATE_DIR.
 * WP10c: P01_V2_POW_SECRET (64 hex, shared with the Vercel routes) turns the proof of work on (P01_V2_POW_BASE_BITS 16,
 * P01_V2_POW_MAX_BITS 20, P01_V2_POW_RATE_PER_MINUTE 120). P01_V2_STAGE_LOG=1 logs each flow stage's duration (a latency run).
 * crank-2026-10-15: the crank aims its rows at the mirror grid, P01_V2_CRANK_AIM_SLOTS (60; 0 = off), _LATE_SLOTS (20),
 * _SNAP_SLOTS (375), _NEAR_SLOTS (30); see server/crank.ts. ops-2026-11-03: the liveness watchdog (server/watchdog.ts),
 * P01_V2_WATCHDOG_EVERY_MS (30,000; 0 = off), P01_V2_ALERT_WEBHOOK (https, optional, never logged), _MARGIN_SLOTS,
 * _QUEUE_SLOTS, _EXIT_PCT (50).
 * Point 86: with the OHTTP gateway on, the worker also answers the app's chain reads sealed to it (OHTTP_READ_PATH),
 * from the first P01_V2_RPC_URLS entry, only through the site's relay when P01_V2_POW_SECRET is set (its derived relay
 * token), under P01_V2_READ_PER_HOUR (default 60,000, one count per request or batch) and P01_V2_READ_MAX_IN_FLIGHT (32).
 * It logs no IP and no submission content.
 * Short links (founder 2026-10-16, server/links.ts): with P01_V2_STATE_DIR and the gateway, the sealed blobs live in
 * <state dir>/links, at most P01_V2_LINKS_MAX (50,000) live links and P01_V2_LINK_WRITES_PER_HOUR (2,000) puts and
 * deletes per hour; the expired ones are removed every hour. No id is logged.
 * w1fix-2026-10-17: the replica catches up out of any request, P01_V2_CATCHUP_CONCURRENCY (6) windows built at once,
 * then a pass every P01_V2_CATCHUP_EVERY_MS (30,000); while it is behind, payments are answered "not ready".
 * The X lock (founder 2026-10-17, server/xlock.ts): with P01_V2_STATE_DIR and the gateway, lock records live in
 * <state dir>/xlocks; each integrator's own X app comes from P01_V2_X_APPS (ids) and P01_V2_X_<ID>_CLIENT_ID,
 * _CLIENT_SECRET, _BEARER (secrets, never logged); P01_V2_X_REDIRECT_URI (https://styx.cash/x/callback, the URL each
 * integrator adds to its app), P01_V2_X_API_BASE and P01_V2_X_AUTHORIZE_URL (X's by default; a local run's mock),
 * P01_V2_XLOCK_MAX (20,000), P01_V2_XLOCK_OPS_PER_HOUR (600), P01_V2_X_CALLS_PER_DAY (1,000 per integrator).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { createService, PER_FLOW_BUFFER_RENT } from '../relayer/service';
import { createGateway, gatewayKeysFromEnv } from '../ohttp/index';
import { SUBMISSION_BYTES } from '../relayer/submission';
import { createRelayerHttpServer } from './node';
import { budgetFromEnv, DEFAULT_ABUSE, type AbuseConfig } from '../relayer/guards';
import { createPowGate, powSecretFromHex } from '../pow';
import { createReadGuard, readRelayToken } from './read';
import { FileStore } from './fileStore';
import { createFeeReserveWorker, reserveInterval } from './feeReserve';
import { crankGridFromEnv, createCrank } from './crank';
import { createWatchdog, watchdogFromEnv } from './watchdog';
import { createLinkStore } from './links';
import { createXClient, createXLockStore, xAppsFromEnv } from './xlock';
import { Connection, Transaction, type TransactionInstruction } from '@solana/web3.js';

/** one legacy transaction, signed by `signers` (the first pays), confirmed */
async function sendLegacy(conn: Connection, ixs: TransactionInstruction[], signers: Keypair[]): Promise<string> {
  const lt = await conn.getLatestBlockhash('confirmed');
  const tx = new Transaction({ feePayer: signers[0].publicKey, blockhash: lt.blockhash, lastValidBlockHeight: lt.lastValidBlockHeight }).add(...ixs);
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  const r = await conn.confirmTransaction({ signature: sig, blockhash: lt.blockhash, lastValidBlockHeight: lt.lastValidBlockHeight }, 'confirmed');
  if (r.value.err) throw new Error(`tx ${sig}: ${JSON.stringify(r.value.err)}`);
  return sig;
}

function num(name: string): number | undefined {
  const v = process.env[name]?.trim();
  return v ? Number(v) : undefined;
}

export async function main(): Promise<void> {
  const file = process.env.P01_V2_RELAYER_KEYPAIR_FILE?.trim();
  const urls = (process.env.P01_V2_RPC_URLS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!file || urls.length === 0) throw new Error('P01_V2_RELAYER_KEYPAIR_FILE and P01_V2_RPC_URLS are required');
  const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(file, 'utf8')) as number[]));
  const abuse: Partial<AbuseConfig> = {};
  if (num('P01_V2_MAX_RUNNING') !== undefined) abuse.maxRunning = num('P01_V2_MAX_RUNNING');
  if (num('P01_V2_MAX_QUEUED') !== undefined) abuse.maxQueued = num('P01_V2_MAX_QUEUED');
  if (num('P01_V2_FLOWS_PER_HOUR') !== undefined) abuse.flowsPerHour = num('P01_V2_FLOWS_PER_HOUR');
  if (process.env.P01_V2_FLOAT_LAMPORTS_PER_HOUR) abuse.floatLamportsPerHour = BigInt(process.env.P01_V2_FLOAT_LAMPORTS_PER_HOUR.trim());
  if (process.env.P01_V2_FLOW_COST_LAMPORTS) abuse.flowCostLamports = BigInt(process.env.P01_V2_FLOW_COST_LAMPORTS.trim());
  if (process.env.P01_V2_LOSS_LAMPORTS_PER_DAY) abuse.lossLamportsPerDay = BigInt(process.env.P01_V2_LOSS_LAMPORTS_PER_DAY.trim());
  // run2 relayer review (2026-11-09): the ceiling on one flow's pool-transaction priority fee (guards.ts
  // MAX_POOL_PRIORITY_FEE_LAMPORTS by default; 0 refuses every flow while the config's P_CUPRICE is above 0)
  if (process.env.P01_V2_MAX_PRIORITY_FEE_LAMPORTS) abuse.maxPriorityFeeLamports = BigInt(process.env.P01_V2_MAX_PRIORITY_FEE_LAMPORTS.trim());
  // WP10c durable worker: the accepted jobs and discreet sends persist here (a Railway volume), the operator buffers
  // of this key, the precheck headroom, and the crank with its refill
  const stateDir = process.env.P01_V2_STATE_DIR?.trim();
  const operatorBuffers = (process.env.P01_V2_OPERATOR_BUFFERS ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => new PublicKey(x));
  const budget = budgetFromEnv(process.env);
  const envelopeProfile = process.env.P01_V2_REQUIRE_ENVELOPE_PROFILE?.trim();
  if (envelopeProfile !== undefined && envelopeProfile !== '0' && envelopeProfile !== '1') {
    throw new Error('P01_V2_REQUIRE_ENVELOPE_PROFILE must be 0 or 1');
  }
  const svc = createService({
    requireEnvelopeProfile: envelopeProfile === '1',
    store: stateDir ? new FileStore(stateDir) : undefined, operatorBuffers, headroomSlots: num('P01_V2_HEADROOM_SLOTS'),
    rpcUrls: urls, signer, era: BigInt(process.env.P01_V2_ERA ?? '0'), firstSlot: num('P01_V2_FIRST_SLOT') ?? 0,
    epochSlots: num('P01_V2_EPOCH_SLOTS') ?? 750, bufferRentLamports: PER_FLOW_BUFFER_RENT,
    altAddress: process.env.P01_V2_ALT ? new PublicKey(process.env.P01_V2_ALT.trim()) : undefined, abuse,
    spareBuffer: process.env.P01_V2_SPARE_BUFFER === '1', // WP10b: one buffer made ahead (long-running relayer only)
    stageCommitment: process.env.P01_V2_STAGE_COMMITMENT === 'processed' ? 'processed' : undefined,
    // perf-2026-10-10 (opt-in, off by default): each flow stage's duration, for a latency run; no submission data
    onStage: process.env.P01_V2_STAGE_LOG === '1' ? (s, ms) => console.log(`stage: ${s} ${Math.round(ms)} ms${s === 'pool' ? ` (HTTP 429 so far ${svc.meter.count429})` : ''}`) : undefined,
    log: (l) => console.log(l),
    // one fixed budget (founder 2026-10-05): the floor kept free, the stop-loss (on by default), the longest wait
    budget: { ...budget, maxWaitMs: budget.maxWaitMs ?? 600_000 },
    // w1fix-2026-10-17: the replica follows the mirror from the start (a fresh volume pulls every window, with progress
    // lines); until it is caught up, payments are answered "not ready" instead of an ack
    catchUp: { concurrency: num('P01_V2_CATCHUP_CONCURRENCY') ?? 6, everyMs: num('P01_V2_CATCHUP_EVERY_MS') ?? 30_000 },
  });
  if (!stateDir) console.log('v2 worker: no P01_V2_STATE_DIR, jobs are kept in memory only');
  let reserveEvery = 0;
  try { reserveEvery = reserveInterval(process.env.P01_V2_FEE_RESERVE_EVERY_MS); }
  catch { console.log('fee reserve: state=invalid-check-interval'); }
  if (reserveEvery) {
    const reserve = createFeeReserveWorker({
      conn: new Connection(urls[0], 'confirmed'), era: BigInt(process.env.P01_V2_ERA ?? '0'), signer,
      store: stateDir ? new FileStore(join(stateDir, 'fee-reserve'), true) : undefined, log: line => console.log(line),
    });
    void reserve.tick();
    const timer = setInterval(() => { void reserve.tick(); }, reserveEvery).unref();
    process.once('SIGTERM', () => clearInterval(timer));
  }
  const rec = await svc.recover();
  console.log(`v2 worker: recovered ${rec.released} lease(s), kept ${rec.kept} for their jobs (D25), resumed ${rec.resumed} job(s)`);
  const crankFile = process.env.P01_V2_CRANK_KEYPAIR_FILE?.trim();
  if (crankFile) {
    const crankKey = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(crankFile, 'utf8')) as number[]));
    const conn = new Connection(urls[0], 'confirmed');
    const big = (k: string, d: bigint) => { const v = process.env[k]?.trim(); return v ? BigInt(v) : d; };
    // crank-2026-10-15: rows aimed at the end of the windows this worker's mirror serves (same first slot and length);
    // P01_V2_CRANK_AIM_SLOTS=0 brings back the rule before (a row at the first slot the program allows); so does a value
    // that is not a whole number, named in the log, instead of stopping the worker (verify5-2026-10-17)
    const cg = crankGridFromEnv(process.env);
    for (const k of cg.bad) console.log(`crank: ${k} is not a whole number, ignored`);
    if (!cg.grid) console.log('crank: rows at the first slot the program allows (no grid aim)');
    const crank = createCrank({
      conn, crank: crankKey, era: BigInt(process.env.P01_V2_ERA ?? '0'), send: (ixs, signers) => sendLegacy(conn, ixs, signers),
      keepAliveSlots: big('P01_V2_CRANK_KEEPALIVE_SLOTS', 1_050n), log: (l) => console.log(l),
      grid: cg.grid, nearSlots: cg.nearSlots,
      // audit 2026-12-04 (R-13): the day's refill total survives a restart (beside the jobs, on the same volume)
      store: stateDir ? new FileStore(join(stateDir, 'crank')) : undefined,
      refill: {
        from: signer, minLamports: big('P01_V2_CRANK_MIN_LAMPORTS', 20_000_000n), targetLamports: big('P01_V2_CRANK_TARGET_LAMPORTS', 50_000_000n),
        maxPerDayLamports: big('P01_V2_CRANK_MAX_PER_DAY_LAMPORTS', 50_000_000n), fund: (a) => svc.canSpend(a),
      },
    });
    let busy = false;
    const t = setInterval(() => {
      if (busy) return;
      busy = true;
      void crank.tick().catch((e) => console.log(`crank: ${(e as Error).message.slice(0, 160)}`)).finally(() => { busy = false; });
    }, num('P01_V2_CRANK_EVERY_MS') ?? 4_000);
    process.once('SIGTERM', () => clearInterval(t));
  }
  // ops-2026-11-03 (C6): the liveness watchdog reads the chain whoever cranks; P01_V2_ALERT_WEBHOOK, server/watchdog.ts
  const wd = watchdogFromEnv(process.env);
  for (const k of wd.bad) console.log(`watchdog: ${k} ignored (not a whole number, or not an https URL)`);
  if (wd.everyMs > 0) {
    const dog = createWatchdog({ conn: new Connection(urls[0], 'confirmed'), era: BigInt(process.env.P01_V2_ERA ?? '0'), config: wd.config, webhook: wd.webhook, log: (l) => console.log(l) });
    let watching = false;
    setInterval(() => { if (watching) return; watching = true; void dog.sample().catch(() => {}).finally(() => { watching = false; }); }, wd.everyMs).unref();
  } else console.log('watchdog: off (P01_V2_WATCHDOG_EVERY_MS=0)');
  // a stop (redeploy, scale-down) gives the spare buffer's rent back; the reaper of the next start covers a kill
  process.once('SIGTERM', () => { svc.stop(); void svc.closeSpare().catch(() => {}).finally(() => process.exit(0)); });
  // I2 2026-10-19: a previous key (P01_V2_OHTTP_PREV_SECRET_KEY, P01_V2_OHTTP_PREV_KEY_ID) stays open during a rotation
  const gk = gatewayKeysFromEnv(process.env);
  for (const n of gk.notes) console.log(`v2 worker: ${n}`);
  const gateway = gk.current
    ? await createGateway({ ...gk.current, previous: gk.previous, randomBytes: (n) => new Uint8Array(randomBytes(n)) })
    : undefined;
  // WP10c (point 47b): the anonymous proof of work on every POST; its difficulty follows the queue and the request rate
  const powSecret = powSecretFromHex(process.env.P01_V2_POW_SECRET);
  const maxQueued = abuse.maxQueued ?? DEFAULT_ABUSE.maxQueued;
  const pow = powSecret ? createPowGate({
    secret: powSecret, baseBits: num('P01_V2_POW_BASE_BITS') ?? 16, maxBits: num('P01_V2_POW_MAX_BITS') ?? 20, ratePerMinute: num('P01_V2_POW_RATE_PER_MINUTE') ?? 120,
    load: () => { const c = svc.relayer.counters(); return (c.queued + c.running) / (maxQueued + (abuse.maxRunning ?? DEFAULT_ABUSE.maxRunning)); },
  }) : undefined;
  if (!pow) console.log('v2 worker: no P01_V2_POW_SECRET, the proof of work is OFF');
  // point 86: the app's chain reads, sealed to the gateway by the browser and relayed by the site; the RPC URL and its
  // key stay here (never in a reply: handleRead answers 'upstream' on any error)
  const read = gateway ? {
    upstream: async (text: string) => {
      const res = await fetch(urls[0], { method: 'POST', headers: { 'content-type': 'application/json' }, body: text, signal: AbortSignal.timeout(20_000) });
      return { status: res.status, body: await res.text() };
    },
    // audit 2026-12-04 (W-5): the cap counts weighted calls (read.ts readWeight); 600,000 is the 60,000 requests it was, times 10
    guard: createReadGuard({ perHour: num('P01_V2_READ_PER_HOUR') ?? 600_000, maxInFlight: num('P01_V2_READ_MAX_IN_FLIGHT') ?? 32 }),
    relayToken: powSecret ? readRelayToken(powSecret) : null,
  } : undefined;
  if (gateway && !powSecret) console.log('v2 worker: the OHTTP read path takes reads from any caller (no P01_V2_POW_SECRET, no relay token)');
  // founder 2026-10-16: short links on the volume, behind the gateway only (a put is a sealed POST, a read a sealed read)
  const links = gateway && stateDir ? createLinkStore({
    store: new FileStore(join(stateDir, 'links')), maxLinks: num('P01_V2_LINKS_MAX') ?? 50_000, writesPerHour: num('P01_V2_LINK_WRITES_PER_HOUR') ?? 2_000,
  }) : undefined;
  if (links) {
    console.log(`v2 worker: ${await links.load()} short link(s) kept`);
    setInterval(() => void links.sweep().catch(() => {}), 3_600_000).unref();
  } else console.log('v2 worker: short links are off (they need P01_V2_STATE_DIR and the OHTTP gateway)');
  // founder 2026-10-17: the X lock, behind the gateway only, as the short links; each integrator's own X app
  const xApps = xAppsFromEnv(process.env);
  for (const id of xApps.bad) console.log(`x lock: integrator ${id.slice(0, 32)} left out (an id or a value is missing)`);
  const xlock = gateway && stateDir ? createXLockStore({
    store: new FileStore(join(stateDir, 'xlocks')), apps: xApps.apps,
    x: createXClient({ apiBase: process.env.P01_V2_X_API_BASE?.trim() || undefined }),
    redirectUri: process.env.P01_V2_X_REDIRECT_URI?.trim() || 'https://styx.cash/x/callback',
    authorizeUrl: process.env.P01_V2_X_AUTHORIZE_URL?.trim() || undefined,
    maxLocks: num('P01_V2_XLOCK_MAX'), opsPerHour: num('P01_V2_XLOCK_OPS_PER_HOUR'), xCallsPerDay: num('P01_V2_X_CALLS_PER_DAY'),
  }) : undefined;
  if (xlock) {
    console.log(`v2 worker: ${await xlock.load()} x lock(s) kept, ${xApps.apps.size} integrator X app(s)`);
    setInterval(() => void xlock.sweep().catch(() => {}), 3_600_000).unref();
  } else console.log('v2 worker: the x lock is off (it needs P01_V2_STATE_DIR and the OHTTP gateway)');
  const [host, port] = (process.env.P01_V2_LISTEN ?? '127.0.0.1:8787').split(':');
  const server = createRelayerHttpServer({
    relayer: svc.relayer, mirror: svc.mirror, gateway, submitterKey: svc.submitter,
    ipMode: process.env.P01_V2_IP_MODE === 'socket' ? 'socket' : 'none',
    maxBodyBytes: SUBMISSION_BYTES + 4_096, requestTimeoutMs: 10_000, headersTimeoutMs: 5_000, maxConnections: 1_024, pow, read, links, xlock,
  });
  server.listen(Number(port), host, () => console.log(`v2 relayer listening on ${host}:${port}`));
}

if (process.argv[1] && /main\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => { console.error(`v2 relayer: ${(e as Error).message}`); process.exit(1); });
}
