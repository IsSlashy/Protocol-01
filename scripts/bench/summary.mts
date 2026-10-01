/**
 * summary.md, the only file the published tables quote (docs/BENCHMARK-METHOD.md
 * §7). Pure, pinned by summary.test.mts.
 *
 * It carries the publishability verdict of the whole run and of every row: the
 * run is publishable only if it was not a dry run, no flow failed, and every
 * flow it ran recorded `publishable: true` in its <flow>.json. Otherwise the
 * heading says NOT PUBLISHABLE and lists every reason, flow by flow, exactly as
 * the flow's JSON records them (the same objects: run.mts keeps each flow's
 * publishability() result and passes it here).
 *
 * Also here, because they are pure and must be pinned without running the
 * script: publishabilityReasons (the reasons run.mts writes into each flow's
 * JSON), runnerExtraReasons (the extra reasons of one flow, an unreadable git
 * tree included), failureClassCounts, childNodeOptions and liveChildOptionList
 * (what run.mts puts in a live child's NODE_OPTIONS), and productSampleOk
 * (whether a product sample counts, --capture-dumps included).
 *
 * The notes under the table (failure classes, resumed samples, the rate-limit
 * stall, machine crash events, the machine health flag, the probes line) are
 * records: none of them changes a verdict. A reason that does change it is in
 * the flow's why_not, which the heading lists.
 */
import { failureWhyNot, extraPublishabilityReasons, type FailureClass } from './guards.mts';

export interface Verdict { publishable: boolean; why_not: string[] }

export interface FlowNotes {
  failure_classes?: Record<FailureClass, number>;
  resumed_counted?: number;
  /** flowStallStats(...).stall_share_of_product_time (net.mts), or null. */
  stall_share?: number | null;
  /** How many crash events windowsCrashEvents found in the flow's window, or why it could not read them. */
  machine_crash_events?: number | { error: string };
  stopped_early?: string | null;
}

export interface SummaryInput {
  startedAt: string;
  baseline: string;
  commit: string;
  n: number;
  coldN: number;
  node: string;
  dry: boolean;
  /** Every flow this run was asked to run, in order. */
  flows: string[];
  /** Table rows, each `| flow | circuit | measure | statistics | note |`, with the flow it belongs to. */
  rows: Array<{ flow: string; row: string }>;
  /** The publishability() result each flow wrote into its JSON. */
  verdicts: Record<string, Verdict>;
  /** `<flow>: <message>` for every flow that threw. */
  errors: string[];
  /** manifest.machine_health: printed under the table, with the --accept-unhealthy-machine flag. */
  machineHealth?: { verdict: string; reasons: string[]; accepted_unhealthy: boolean } | null;
  /** Per flow, the records printed under the table. */
  flowNotes?: Record<string, FlowNotes>;
  /** probes.mts probesSummaryLine(...): printed under the table, never part of the verdict. */
  probesLine?: string | null;
}

// ------------------------------------------------------------------ publishability

export interface PublishabilityInput {
  dry: boolean;
  /** Counted (good) samples of the flow's smallest row. */
  n: number;
  minN: number;
  /** process.version */
  nodeVersion: string;
  nodeMajor: number;
  plannedNodeMajor: number;
  /** --node-accepted, or null. */
  nodeAccepted: number | null;
  isLive: boolean;
  /** --rpc-plan, or null. */
  rpcPlan: string | null;
  /** CPU busy % before the run (null on a dry run). */
  busyBefore: number | null;
  /** Mean CPU busy % during the flow (null when no load sample fell in the flow). */
  busyDuringMean: number | null;
  busyLimit: number;
  /** The flow's failed samples (warm-up excluded): named in the n reason (guards.mts failureWhyNot). */
  failed?: Array<{ failure_class: FailureClass; exit_hex: string | null }>;
  /** Why the flow stopped before N; a reason only when n fell short. */
  stoppedEarly?: string | null;
  /** guards.mts extraPublishabilityReasons(...): appended after every other reason. */
  extra?: string[];
}

/**
 * The reasons a flow is not publishable, in the order run.mts's
 * publishability() wrote them before 2026-09-23 (dry run, n, Node, RPC plan,
 * busy before, busy during), then the additions (why the flow stopped early,
 * then the extra reasons). Empty: publishable. The probes never enter it.
 */
export function publishabilityReasons(i: PublishabilityInput): string[] {
  const why: string[] = [];
  if (i.dry) why.push('dry run');
  if (i.n < i.minN) why.push(failureWhyNot(i.n, i.minN, i.failed ?? []));
  if (i.nodeMajor !== i.plannedNodeMajor && i.nodeAccepted !== i.nodeMajor) {
    why.push(`Node ${i.nodeVersion}: the plan names Node ${i.plannedNodeMajor}; the founder records another choice with --node-accepted ${i.nodeMajor}`);
  }
  if (i.isLive && !i.rpcPlan) why.push('the RPC plan tier is not recorded (--rpc-plan "<provider and tier>")');
  if (i.busyBefore !== null && i.busyBefore > i.busyLimit) why.push(`machine ${i.busyBefore.toFixed(0)} % busy before the run (limit ${i.busyLimit} %)`);
  if (i.busyDuringMean !== null && i.busyDuringMean > i.busyLimit) why.push(`machine ${i.busyDuringMean.toFixed(0)} % busy on average during this flow (limit ${i.busyLimit} %)`);
  if (i.stoppedEarly && i.n < i.minN) why.push(i.stoppedEarly);
  for (const e of i.extra ?? []) why.push(e);
  return why;
}

const FAILURE_CLASSES: FailureClass[] = ['native_crash', 'worker_crashed', 'test_failed'];

/** Failed samples counted by class; every class present, zero included. */
export function failureClassCounts(failed: Array<{ failure_class: FailureClass }>): Record<FailureClass, number> {
  const out = Object.fromEntries(FAILURE_CLASSES.map((c) => [c, 0])) as Record<FailureClass, number>;
  for (const f of failed) out[f.failure_class] += 1;
  return out;
}

// ------------------------------------------------------------------ child NODE_OPTIONS

/** NODE_OPTIONS split into options; a double-quoted run is part of its option. */
function nodeOptionTokens(s: string): string[] {
  return s.match(/(?:[^\s"]+|"(?:\\.|[^"\\])*")+/g) ?? [];
}

const OBSERVER_PRELOAD = /(?:^|[\\/"])(?:obs429|net-observer)\.mjs"?$/i;

/**
 * A live child's NODE_OPTIONS: the parent's, minus every `--import` of the
 * old observer (tmp/bench-live/obs429.mjs, preloaded by hand on 2026-09-23) or
 * of flows/net-observer.mjs, then `add` (run.mts adds the observer itself, so
 * it is loaded exactly once, and writes where the run says). An added option
 * that holds whitespace is double-quoted, its backslashes and quotes escaped
 * (inside double quotes Node reads a backslash as an escape).
 */
export function childNodeOptions(parent: string | undefined, add: string[]): string {
  const tokens = nodeOptionTokens(parent ?? '');
  const kept: string[] = [];
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t === '--import' && k + 1 < tokens.length && OBSERVER_PRELOAD.test(tokens[k + 1]!)) { k++; continue; }
    if (t.startsWith('--import=') && OBSERVER_PRELOAD.test(t.slice('--import='.length))) continue;
    kept.push(t);
  }
  const quote = (a: string) => `"${a.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return [...kept, ...add.map((a) => (/\s/.test(a) ? quote(a) : a))].join(' ');
}

/**
 * The options run.mts adds to a live child's NODE_OPTIONS (through
 * childNodeOptions): the rate-limit observer for every live child, and for a
 * product child (deposit, withdrawal, subscription, purchase) Node's
 * diagnostic reports into the run's private directory. --report-exclude-env
 * is what keeps the environment (P01_LIVE_RPC with its api key, the key path)
 * out of a report: summary.test.mts (i2) pins the list, in order. All four
 * report flags are accepted in NODE_OPTIONS by Node 24.21.0
 * (run.integration.test.mts (i)).
 */
export function liveChildOptionList(o: { observerImport: string; product: boolean; reportDir: string }): string[] {
  const out = [o.observerImport];
  if (o.product) {
    out.push('--report-on-fatalerror', '--report-uncaught-exception', '--report-exclude-env', `--report-directory=${o.reportDir.replace(/\\/g, '/')}`);
  }
  return out;
}

// ------------------------------------------------------------------ product samples

/** ANSI colour codes, which vitest writes unless NO_COLOR is honoured. */
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * The vitest run summary says the harness passed: a `Tests` line with a
 * passed count above zero, no `Tests` or `Test Files` line that names a
 * failure, and no `Errors` line (unhandled errors, which fail the run).
 * No summary at all (the process died before printing one) is not a pass.
 */
export function vitestPassed(log: string): boolean {
  const lines = log.replace(ANSI, '').split(/\r?\n/);
  let passed = false;
  for (const l of lines) {
    const m = /^\s*(Test Files|Tests|Errors)\s+(.*)$/.exec(l);
    if (!m) continue;
    if (m[1] === 'Errors') return false;
    if (/\bfailed\b/.test(m[2]!)) return false;
    if (m[1] === 'Tests') {
      const p = /\b(\d+) passed\b/.exec(m[2]!);
      if (p && Number(p[1]) > 0) passed = true;
    }
  }
  return passed;
}

/**
 * Whether a product sample counts. Without --capture-dumps it is the rule
 * run.mts always used: the harness printed its markers and the child exited 0.
 * Under --capture-dumps the child is procdump, so the exit code is procdump's,
 * not the harness's: the vitest summary in the log must also say passed, so a
 * harness that failed after its stop marker is never counted, whatever
 * procdump returns. A non-zero exit is never counted.
 */
export function productSampleOk(i: { markersOk: boolean; exitCode: number | null; captureDumps: boolean; log: string }): boolean {
  if (!i.markersOk || i.exitCode !== 0) return false;
  return !i.captureDumps || vitestPassed(i.log);
}

// ------------------------------------------------------------------ extra reasons of one flow

export const TREE_UNREADABLE_REASON = 'the tree state could not be read (git status failed), so a modified tracked file on the measured path cannot be ruled out';

/**
 * The reasons beyond the old ones, for one flow, in this order: guards.mts
 * extraPublishabilityReasons (machine inventory, modified tracked files on the
 * measured path, files changed during the run), then a hashing error of the
 * measured path, then an unreadable tree. The last one exists because the
 * tracked-file rule reads `git status`: when git cannot be read (a refused
 * safe.directory, the 60 s timeout) the list is empty and the rule would pass
 * with nothing recorded. It applies to measured flows only, the flows that
 * have a measured path.
 */
export function runnerExtraReasons(i: {
  machineInventoryFailed: boolean;
  measured: boolean;
  closure: { modified_on_path: string[]; changed: string[]; error?: string } | undefined;
  tree: { commit: string; statusReadable: boolean };
}): string[] {
  const out = extraPublishabilityReasons({
    machineInventoryFailed: i.machineInventoryFailed,
    modifiedOnPath: i.closure?.modified_on_path ?? [],
    changedDuringRun: i.closure ? [...i.closure.changed].sort() : [],
  });
  if (i.closure?.error) out.push(`the measured path could not be hashed (${i.closure.error})`);
  if (i.measured && (i.tree.commit === '' || !i.tree.statusReadable)) out.push(TREE_UNREADABLE_REASON);
  return out;
}

/** Every reason the run is not publishable, as `<flow>: <reason>` (or a run-wide reason). Empty: publishable. */
export function runReasons(i: SummaryInput): string[] {
  const out: string[] = [];
  if (i.dry) out.push('run: dry run (nothing was measured)');
  for (const f of i.flows) {
    const err = i.errors.find((e) => e.startsWith(`${f}:`));
    const v = i.verdicts[f];
    if (err) out.push(`${f}: failed (${err.slice(f.length + 1).trim()})`);
    else if (!v) out.push(`${f}: no verdict recorded (the flow wrote no result)`);
    if (v && !v.publishable) for (const w of v.why_not) out.push(`${f}: ${w}`);
  }
  for (const e of i.errors) if (!i.flows.some((f) => e.startsWith(`${f}:`))) out.push(`run: ${e}`);
  return out;
}

export function renderSummary(i: SummaryInput): string {
  const reasons = runReasons(i);
  const rowOk = (flow: string) => !i.dry && i.verdicts[flow]?.publishable === true && !i.errors.some((e) => e.startsWith(`${flow}:`));
  const verdict = reasons.length
    ? [
        '**Verdict: NOT PUBLISHABLE.** No figure below may be quoted as a result. Reasons, as each flow\'s JSON records them:',
        '',
        ...reasons.map((r) => `- ${r}`),
      ]
    : ['**Verdict: publishable.** Every flow of this run passed the checks of docs/BENCHMARK-METHOD.md §5 (`publishable: true` in each flow\'s JSON).'];
  return [
    `# Benchmark run ${i.startedAt}`,
    '',
    `Protocol measured: ${i.baseline}`,
    '',
    `Method: docs/BENCHMARK-METHOD.md. Commit ${i.commit}. N ${i.n}, cold N ${i.coldN}. Node ${i.node}.`,
    '',
    ...verdict,
    '',
    '| flow | circuit | measure | statistics (ms) | note | publishable |',
    '|---|---|---|---|---|---|',
    ...i.rows.map((r) => `${r.row} ${rowOk(r.flow) ? 'yes' : 'no'} |`),
    '',
    ...notesUnderTable(i),
  ].join('\n');
}

/** The optional records, one line each; nothing at all when none was given (the old summary, byte for byte). */
function notesUnderTable(i: SummaryInput): string[] {
  const out: string[] = [];
  const h = i.machineHealth;
  if (h) {
    const flag = h.accepted_unhealthy ? ' (--accept-unhealthy-machine: the run was allowed to start despite a failed health check)' : '';
    out.push(`Machine health: ${h.verdict}${flag}.${h.reasons.length ? ` Reasons: ${h.reasons.join('; ')}.` : ''}`);
  }
  const flowLines: string[] = [];
  const order = [...i.flows, ...Object.keys(i.flowNotes ?? {}).filter((f) => !i.flows.includes(f))];
  for (const f of order) {
    const n = i.flowNotes?.[f];
    if (!n) continue;
    if (n.failure_classes) {
      const parts = Object.entries(n.failure_classes).filter(([, c]) => c > 0).map(([k, c]) => `${k} ${c}`);
      if (parts.length) flowLines.push(`- ${f}: failed samples by class: ${parts.join(', ')}`);
    }
    if (n.resumed_counted) flowLines.push(`- ${f}: ${n.resumed_counted} counted sample(s) resumed a proof buffer an earlier sample left (counted, flagged resumed in the JSON)`);
    if (typeof n.stall_share === 'number') {
      flowLines.push(`- ${f}: rate-limit stall ${(100 * n.stall_share).toFixed(1)} % of the summed product time of the counted samples (recorded, never subtracted)`);
    }
    if (n.machine_crash_events !== undefined) {
      const m = n.machine_crash_events;
      flowLines.push(typeof m === 'number'
        ? `- ${f}: ${m} machine crash event(s) logged during the flow (Application Error 1000, WER 1001, .NET Runtime 1026)`
        : `- ${f}: machine crash events not read (${m.error})`);
    }
    if (n.stopped_early) flowLines.push(`- ${f}: ${n.stopped_early}`);
  }
  if (flowLines.length) out.push(...(out.length ? [''] : []), 'Records (for reading; whatever changes a verdict is also listed as a reason in the heading):', '', ...flowLines);
  if (i.probesLine) out.push(...(out.length ? [''] : []), `Probes (never part of the verdict): ${i.probesLine}`);
  return out.length ? [...out, ''] : [];
}
