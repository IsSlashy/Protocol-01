/**
 * The post-run probes of the benchmark, out of run.mts (2026-09-23).
 *
 * For every spend a live flow landed:
 *   node verify/p01-verify.mjs --spend <sig> --wallet <measurement key>
 *        --max-root-age 0 [--since-slot <the slot the run started at>]
 *        --rpc-env <VAR> --min-interval-ms <n>
 *        --report-json raw/probe-verify-<flow>-<run>.json
 * then ONE
 *   node verify/p01-crowd.mjs --spends raw/probe-crowd-spends.txt
 *        --json raw/probe-crowd.json --rpc-env <VAR> --min-interval-ms <n>
 * (`--pool <pda>` instead of `--spends` when the run landed no spend).
 *
 * WHY IT MOVED, AND WHAT CHANGED (the morning of 2026-09-23)
 *   - every p01-verify run exited 2 on a version-1 chunk read, and probes.json
 *     said "the tool failed" and nothing else: exit 2 now reads 'UNREAD: the
 *     tool could not read', probes_status says 'tool_failed', and the summary
 *     line says UNREAD plainly;
 *   - the verdicts were only an exit code: each report JSON is now copied as
 *     verdict counts by class (proven / unread / structural / open);
 *   - p01-crowd walked the whole tree once PER SPEND (~413 calls each) with no
 *     pacing and died on the rate limit: one --spends run now covers every spend;
 *   - the RPC URL was on the children's argv: it now travels only in the
 *     environment variable named by `rpcEnvVar`, never on a command line;
 *   - a failed --since-slot gate exits 1, the same code as verdicts that name
 *     the measurement key: each report's `since_slot` is now copied into
 *     results[], a failed gate is named in `p01_verify` and leads the summary
 *     line, and a gate that was asked for but not reported makes the status
 *     'unread'.
 *
 * The verdicts are RECORDED, not claimed. The harnesses fund each ephemeral from
 * the measurement wallet directly (not through the relay), so the probes that
 * trace a funder (P6, P8, P9, P11) are expected to name the measurement key:
 * that is what this benchmark's funding path looks like on chain, not a property
 * of the relay path. Nothing here reads the network itself: the children do.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface ProbeSpend {
  flow: string;
  run: string;
  counted: boolean;
  sig: string;
}

export type RunChildFn = (
  cmd: string,
  args: string[],
  o: { log: string; env?: NodeJS.ProcessEnv },
) => Promise<{ code: number | null; out: string; ms: number }>;

export interface ProbesJson {
  tools: string[];
  since_slot: number | null;
  wallet_named: string;
  note: string;
  spends_probed: number;
  spends_total: number;
  probes_status: 'complete' | 'unread' | 'tool_failed' | 'skipped';
  results: Array<{
    flow: string;
    run: string;
    counted: boolean;
    spend: string;
    p01_verify_exit: number | null;
    p01_verify: string;
    report: string | null;
    verdicts_by_class: Record<string, Record<string, number>> | null;
    /** The report's --since-slot gate; null when not asked or not reported. */
    since_slot: SinceSlotGate | null;
    logs: string[];
  }>;
  crowd: {
    exit: number | null;
    json: string | null;
    per_spend: Array<{ sig: string; k: number | null; youngest_age_s: number | null }>;
  } | null;
  rpc: Record<string, number>;
}

export interface SinceSlotGate {
  slot: number;
  newer: number | null;
  total: number | null;
  passed: boolean | null;
}

export interface RunProbesOptions {
  spends: ProbeSpend[];
  poolPda: string | null;
  sinceSlot: number | null;
  walletPubkey: string;
  walletFingerprint: string;
  rpcEnvVar: string;
  env: NodeJS.ProcessEnv;
  rpcPlan: string | null;
  minIntervalMs?: number;
  rawDir: string;
  repoRoot: string;
  runChild: RunChildFn;
}

const COUNTER_KEYS = ['calls', 'http429', 'rpcRateLimited', 'fetchErrors', 'backoffMs', 'maxAttempt'] as const;

/** Pacing for the probe tools: 150 ms on a Helius Free plan, 250 ms when the plan is unknown. */
export function minIntervalMsForPlan(rpcPlan: string | null): number {
  if (rpcPlan && /helius/i.test(rpcPlan) && /\bfree\b/i.test(rpcPlan)) return 150;
  return 250;
}

/** What an exit code of p01-verify means, in the words probes.json records. */
function verifyMeaning(code: number | null): string {
  if (code === 0) return 'every probe passed';
  if (code === 1) return 'verdicts recorded (the funder probes are expected to name the measurement key)';
  return 'UNREAD: the tool could not read';
}

/** The report's since_slot, when it is a well-formed gate result. */
function gateOf(doc: unknown): SinceSlotGate | null {
  const g = (doc as { since_slot?: unknown } | null)?.since_slot as Record<string, unknown> | null | undefined;
  if (!g || typeof g !== 'object' || !Number.isInteger(g.slot)) return null;
  const numOrNull = (v: unknown) => (Number.isInteger(v) ? (v as number) : null);
  return {
    slot: g.slot as number,
    newer: numOrNull(g.newer),
    total: numOrNull(g.total),
    passed: typeof g.passed === 'boolean' ? g.passed : null,
  };
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Per-method counters {method: {calls, ...}} added into flat totals (maxAttempt is a maximum). */
function addCounters(total: Record<string, number>, perMethod: unknown) {
  if (!perMethod || typeof perMethod !== 'object') return;
  for (const c of Object.values(perMethod as Record<string, Record<string, unknown>>)) {
    for (const k of COUNTER_KEYS) {
      const v = Number(c?.[k] ?? 0);
      if (!Number.isFinite(v)) continue;
      total[k] = k === 'maxAttempt' ? Math.max(total[k], v) : total[k] + v;
    }
  }
}

export async function runProbes(o: RunProbesOptions): Promise<ProbesJson> {
  const minIntervalMs = o.minIntervalMs ?? minIntervalMsForPlan(o.rpcPlan);
  const verify = path.join(o.repoRoot, 'verify', 'p01-verify.mjs');
  const crowd = path.join(o.repoRoot, 'verify', 'p01-crowd.mjs');
  mkdirSync(o.rawDir, { recursive: true });
  const rel = (file: string) => `raw/${path.basename(file)}`;
  const rpc: Record<string, number> = Object.fromEntries(COUNTER_KEYS.map((k) => [k, 0]));
  const common = ['--rpc-env', o.rpcEnvVar, '--min-interval-ms', String(minIntervalMs)];

  const results: ProbesJson['results'] = [];
  const seenTags = new Map<string, number>();
  let missingOutput = false;
  let toolFailed = false;
  for (const s of o.spends) {
    let tag = `${s.flow}-${s.run}`;
    const n = (seenTags.get(tag) ?? 0) + 1;
    seenTags.set(tag, n);
    if (n > 1) tag = `${tag}-${n}`;
    const reportFile = path.join(o.rawDir, `probe-verify-${tag}.json`);
    const logFile = path.join(o.rawDir, `probe-verify-${tag}.log.txt`);
    const args = [
      verify,
      '--spend', s.sig,
      '--wallet', o.walletPubkey,
      '--max-root-age', '0',
      ...(o.sinceSlot === null ? [] : ['--since-slot', String(o.sinceSlot)]),
      ...common,
      '--report-json', reportFile,
    ];
    const v = await o.runChild(process.execPath, args, { log: logFile, env: o.env });
    const doc = existsSync(reportFile) ? (readJson(reportFile) as { results?: Array<{ verdict?: string; class?: string }>; rpc?: unknown } | null) : null;
    let byClass: Record<string, Record<string, number>> | null = null;
    if (doc && Array.isArray(doc.results)) {
      byClass = {};
      for (const r of doc.results) {
        const cls = String(r.class ?? 'unknown');
        const verdict = String(r.verdict ?? 'unknown');
        byClass[cls] ??= {};
        byClass[cls][verdict] = (byClass[cls][verdict] ?? 0) + 1;
      }
      addCounters(rpc, doc.rpc);
    }
    const gate = o.sinceSlot === null ? null : gateOf(doc);
    if (v.code !== 0 && v.code !== 1) toolFailed = true;
    else if (byClass === null) missingOutput = true;
    // Asked for, and the report does not say how it came out: not read.
    else if (o.sinceSlot !== null && (gate === null || gate.passed === null)) missingOutput = true;
    const meaning =
      gate?.passed === false && (v.code === 0 || v.code === 1)
        ? `--since-slot gate FAILED: no v4 spend after slot ${gate.slot} was read, so these verdicts do not measure this run (exit ${v.code})`
        : verifyMeaning(v.code);
    results.push({
      flow: s.flow,
      run: s.run,
      counted: s.counted,
      spend: s.sig,
      p01_verify_exit: v.code,
      p01_verify: meaning,
      report: doc ? rel(reportFile) : null,
      verdicts_by_class: byClass,
      since_slot: gate,
      logs: [rel(logFile)],
    });
  }

  let crowdOut: ProbesJson['crowd'] = null;
  if (o.spends.length > 0 || o.poolPda) {
    const jsonFile = path.join(o.rawDir, 'probe-crowd.json');
    const logFile = path.join(o.rawDir, 'probe-crowd.log.txt');
    let target: string[];
    if (o.spends.length > 0) {
      const list = path.join(o.rawDir, 'probe-crowd-spends.txt');
      writeFileSync(list, `${o.spends.map((s) => s.sig).join('\n')}\n`);
      target = ['--spends', list];
    } else {
      target = ['--pool', o.poolPda as string];
    }
    const c = await o.runChild(process.execPath, [crowd, ...target, '--json', jsonFile, ...common], { log: logFile, env: o.env });
    const doc = existsSync(jsonFile)
      ? (readJson(jsonFile) as { spends?: Array<{ sig: string; k?: number | null; youngest_age_s?: number | null }>; rpc?: unknown } | null)
      : null;
    if (doc) addCounters(rpc, doc.rpc);
    if (c.code !== 0 && c.code !== 1) toolFailed = true;
    else if (!doc) missingOutput = true;
    crowdOut = {
      exit: c.code,
      json: doc ? rel(jsonFile) : null,
      per_spend: (doc?.spends ?? []).map((r) => ({ sig: r.sig, k: r.k ?? null, youngest_age_s: r.youngest_age_s ?? null })),
    };
  }

  const status: ProbesJson['probes_status'] =
    o.spends.length === 0 && !o.poolPda ? 'skipped' : toolFailed ? 'tool_failed' : missingOutput ? 'unread' : 'complete';

  return {
    tools: ['verify/p01-verify.mjs', 'verify/p01-crowd.mjs'],
    since_slot: o.sinceSlot,
    wallet_named: o.walletFingerprint,
    note:
      'Verdicts are recorded as printed. The harnesses fund each ephemeral from the measurement wallet directly, ' +
      'so the funder-tracing probes are expected to name it; the relay path is not measured (docs/BENCHMARK-METHOD.md §11). ' +
      "Exit 2 means the tool could not read (UNREAD), never a verdict. A failed --since-slot gate is in results[].since_slot " +
      "(it exits 1 like a verdict and is named in p01_verify). 'rpc' sums the tools' per-method counters " +
      `(pacing ${minIntervalMs} ms between requests).`,
    spends_probed: results.length,
    spends_total: o.spends.length,
    probes_status: status,
    results,
    crowd: crowdOut,
    rpc,
  };
}

/** One line for the console and summary.md. Says UNREAD plainly when a tool could not read. */
export function probesSummaryLine(p: ProbesJson): string {
  if (p.probes_status === 'skipped') return 'probes: skipped (no spend and no pool to probe)';
  const exits = new Map<string, number>();
  for (const r of p.results) {
    const k = String(r.p01_verify_exit);
    exits.set(k, (exits.get(k) ?? 0) + 1);
  }
  const unreadVerify = p.results.filter((r) => r.p01_verify_exit !== 0 && r.p01_verify_exit !== 1).length;
  const crowdUnread = p.crowd !== null && p.crowd.exit !== 0 && p.crowd.exit !== 1;
  const missing = p.results.filter((r) => (r.p01_verify_exit === 0 || r.p01_verify_exit === 1) && r.report === null).length;
  const read = p.results.filter((r) => (r.p01_verify_exit === 0 || r.p01_verify_exit === 1) && r.report !== null);
  const gateFailed = read.filter((r) => r.since_slot?.passed === false).length;
  const gatePassed = read.filter((r) => r.since_slot?.passed === true).length;
  const gateUnreported = p.since_slot === null ? 0 : read.filter((r) => r.since_slot === null || r.since_slot.passed === null).length;
  const parts: string[] = [];
  if (gateFailed > 0) {
    parts.push(
      `SINCE-SLOT GATE FAILED on ${gateFailed} of ${p.results.length} spend(s): no v4 spend after slot ${p.since_slot} ` +
        'was read, so their verdicts do not measure this run',
    );
  }
  if (unreadVerify > 0) parts.push(`UNREAD: p01-verify could not read ${unreadVerify} of ${p.results.length} spend(s) (exit 2)`);
  if (crowdUnread) parts.push(`UNREAD: p01-crowd could not measure the crowd (exit ${p.crowd!.exit})`);
  if (gateUnreported > 0) parts.push(`UNREAD: ${gateUnreported} p01-verify report(s) carry no --since-slot result`);
  if (missing > 0 || (p.probes_status === 'unread' && parts.length === 0)) {
    parts.push(`UNREAD: ${missing} p01-verify run(s) left no report JSON`);
  }
  const exitText = [...exits.entries()].sort().map(([k, n]) => `exit ${k} x${n}`).join(', ') || 'none';
  parts.push(
    `probes ${p.probes_status}: p01-verify on ${p.spends_probed} of ${p.spends_total} spend(s) (${exitText}` +
      `${p.since_slot !== null && p.results.length > 0 ? `; since-slot ${p.since_slot} passed on ${gatePassed} of ${p.results.length}` : ''}); ` +
      `p01-crowd ${p.crowd === null ? 'not run' : `exit ${p.crowd.exit}, ${p.crowd.per_spend.length} row(s)`}; ` +
      `rpc ${p.rpc.calls ?? 0} calls, ${p.rpc.http429 ?? 0} HTTP 429, ${p.rpc.rpcRateLimited ?? 0} RPC rate limits, ` +
      `${Math.round((p.rpc.backoffMs ?? 0) / 1000)} s backoff`,
  );
  return parts.join('; ');
}
