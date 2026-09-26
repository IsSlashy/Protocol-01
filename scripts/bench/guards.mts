/**
 * Where a run may write. resolveOutDir and smallestSampleCount are pure (path
 * arithmetic only); the private-directory helpers touch the file system. All
 * pinned by guards.test.mts.
 *
 *   - A dry run measures nothing publishable, but `live-timing.ts --dry-run`
 *     still prints proving times. So a dry run NEVER writes under docs/bench:
 *     with no --out it goes to <temp>/styx-bench-dry/<date>, and an --out under
 *     docs/bench is refused.
 *   - A measuring run with N below the publishable minimum never writes under
 *     docs/bench either: smoke runs go to a scratch directory. "N" is the
 *     smallest sample count any row of the run gets (smallestSampleCount):
 *     --cold-n counts too when a wasm flow writes cold rows.
 *   - The comparison is made with the platform's path rules: on Windows,
 *     case-insensitive, and a path on another drive is never "under".
 *
 * And the private directory (history caches, purchase records, unscrubbed logs):
 *   - every run gets a NEW, empty one (makePrivateRunDir), so a --cache cold
 *     sample never reads a cache an earlier run left, and a purchase sample
 *     never resumes an earlier run's record (liveNoteInExchange.test.ts resumes
 *     from <record>.progress.json when it exists);
 *   - before each sample (prepareSampleFiles) a cold sample's cache file is
 *     removed; a purchase record already in place refuses the sample instead of
 *     being deleted, because it may hold an unredeemed claim code.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';

export interface OutDirInput {
  root: string;
  out?: string;
  dry: boolean;
  n: number;
  minN: number;
  date: string;
  /** One directory per run under docs/bench/<date>/, so two runs of one day never mix (re-verifier r2). */
  runId?: string;
  tmpDir: string;
  /** path.win32 or path.posix in tests; the platform's own by default. */
  pathApi?: typeof path;
}

export function isUnder(parent: string, child: string, p: typeof path = path): boolean {
  const rel = p.relative(p.resolve(parent), p.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

export function resolveOutDir(i: OutDirInput): { out: string; refused?: string } {
  const p = i.pathApi ?? path;
  const docsBench = p.join(i.root, 'docs', 'bench');
  const out = p.resolve(i.out ?? (i.dry ? p.join(i.tmpDir, 'styx-bench-dry', i.date) : (i.runId ? p.join(docsBench, i.date, i.runId) : p.join(docsBench, i.date))));
  const under = isUnder(docsBench, out, p);
  if (i.dry && under) {
    return { out, refused: '--dry-run never writes under docs/bench (a dry run still prints proving times). Pass --out <a scratch directory>, or leave --out out to use the temp directory.' };
  }
  if (!i.dry && under && i.n < i.minN) {
    return { out, refused: `${i.n} samples per row is below ${i.minN} (--n, and --cold-n when a wasm flow runs). Smoke runs go to --out <a scratch directory>, never under docs/bench.` };
  }
  return { out };
}

/** The wasm flows write cold rows with --cold-n samples; every other row has N (native: at least N). */
const COLD_ROW_FLOWS = new Set(['wasm-node', 'wasm-browser']);

/** The smallest number of samples any row of this run can get: what the docs/bench guard must check. */
export function smallestSampleCount(i: { n: number; coldN: number; flows: readonly string[] }): number {
  return i.flows.some((f) => COLD_ROW_FLOWS.has(f)) ? Math.min(i.n, i.coldN) : i.n;
}

/**
 * A new, empty private directory for this run under `base`: `<started_at>-XXXXXX`
 * (mkdtemp, so two runs started in the same millisecond still differ). Never
 * reused, never shared with another run.
 */
export function makePrivateRunDir(base: string, startedAt: string): string {
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `run-${startedAt.replace(/[:.]/g, '-')}-`));
}

export interface SampleFiles {
  /** P01_LIVE_HISTORY_CACHE for this sample; null where the harness reads none (deposit). */
  cacheFile: string | null;
  /** P01_LIVE_RECORD for a purchase sample; null otherwise. */
  recordFile: string | null;
}

/**
 * The private files one live sample uses, made safe to use:
 *   - warm: one cache file per flow, shared by the warm-up and every sample (a
 *     returning user); it is what a warm sample measures, so it is kept;
 *   - cold: one cache file per sample, REMOVED if present, so the sample starts
 *     with an empty pool-history cache;
 *   - purchase: if the record or its .progress.json already exists, the harness
 *     would resume from it (skip the withdrawal, the claim and the issue), so
 *     the sample is refused; the file is left in place (it may hold a claim code).
 */
export function prepareSampleFiles(i: { privateDir: string; id: string; tag: string; cache: 'warm' | 'cold' }): SampleFiles {
  let cacheFile: string | null = null;
  if (i.id !== 'deposit') {
    cacheFile = i.cache === 'warm'
      ? path.join(i.privateDir, `${i.id}-history-cache.json`)
      : path.join(i.privateDir, `${i.id}-history-cache-${i.tag}.json`);
    if (i.cache === 'cold') rmSync(cacheFile, { force: true });
  }
  let recordFile: string | null = null;
  if (i.id === 'purchase') {
    recordFile = path.join(i.privateDir, `purchase-record-${i.tag}.json`);
    for (const f of [recordFile, `${recordFile}.progress.json`]) {
      if (existsSync(f)) {
        throw new Error(`purchase sample ${i.tag}: ${path.basename(f)} already exists in the private directory; the harness would resume from it instead of measuring a whole purchase. Left in place (it may hold a claim code).`);
      }
    }
  }
  return { cacheFile, recordFile };
}

/**
 * A run never writes into a directory that already holds files: a second run
 * into the same --out used to overwrite manifest.json and summary.md and leave
 * the first run's <flow>.json and raw logs behind with nothing describing them.
 */
export function nonEmptyOutRefusal(out: string, entries: readonly string[]): string | undefined {
  return entries.length
    ? `--out ${out} is not empty (${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}). Every run writes into a directory of its own; pass a new --out.`
    : undefined;
}

/**
 * The processes left by this run's headless browser, found by the run's own
 * --user-data-dir: taskkill /T misses Chrome children whose parent already
 * exited (measured 2026-09-22: 5 chrome.exe left behind). Matches the exact
 * profile path, quoted or not, and never another profile that shares a prefix.
 */
export function pidsForProfile(
  procs: readonly { pid: number; commandLine: string | null }[],
  profile: string,
): number[] {
  const want = profile.toLowerCase();
  return procs
    .filter((x) => {
      const cl = (x.commandLine ?? '').toLowerCase();
      for (const m of cl.matchAll(/--user-data-dir=("([^"]*)"|(\S+))/g)) {
        if ((m[2] ?? m[3]) === want) return true;
      }
      return false;
    })
    .map((x) => x.pid);
}

// ---------------------------------------------------------------------------
// Failed samples. The deposit run of 2026-09-23 (run-20260923T051434Z) lost
// sample 14 to a closed vitest fork IPC channel and sample 15 to exit
// 0xC0000005 in the middle of the chunk upload. A failed sample is classified,
// stays failed and is never counted: no retry, no top-up, so the failure rate
// stays visible in the verdict.

export type FailureClass = 'native_crash' | 'worker_crashed' | 'test_failed';

const WORKER_CRASH = /ERR_IPC_CHANNEL_CLOSED|Channel closed|Worker exited unexpectedly/;

/**
 * What ended a failed sample. The exit code is read unsigned
 * (`code >>> 0`): Node reports a Windows NTSTATUS either as 3221225477 or as
 * -1073741819, both 0xC0000005. Any NTSTATUS error (>= 0xC0000000) is a
 * native crash of the process; otherwise the log decides between a worker the
 * test runner lost and an ordinary failed test.
 */
export function classifyFailure(exitCode: number | null, logText: string): { failure_class: FailureClass; exit_hex: string | null } {
  if (exitCode !== null && Number.isFinite(exitCode)) {
    const u = exitCode >>> 0;
    if (u >= 0xC0000000) {
      return { failure_class: 'native_crash', exit_hex: '0x' + u.toString(16).toUpperCase().padStart(8, '0') };
    }
  }
  if (WORKER_CRASH.test(logText)) return { failure_class: 'worker_crashed', exit_hex: null };
  return { failure_class: 'test_failed', exit_hex: null };
}

const FAILURE_ORDER: FailureClass[] = ['worker_crashed', 'native_crash', 'test_failed'];

/**
 * The why_not text of a flow row: `n = <counted> < <minN>`, then the failed
 * samples per class (worker_crashed, native_crash, test_failed), the distinct
 * NTSTATUS codes in parentheses after native_crash.
 */
export function failureWhyNot(
  counted: number,
  minN: number,
  failed: Array<{ failure_class: FailureClass; exit_hex: string | null }>,
): string {
  const head = `n = ${counted} < ${minN}`;
  const parts: string[] = [];
  for (const cls of FAILURE_ORDER) {
    const of = failed.filter((f) => f.failure_class === cls);
    if (!of.length) continue;
    let part = `${of.length} ${cls}`;
    if (cls === 'native_crash') {
      const codes = [...new Set(of.map((f) => f.exit_hex).filter((h): h is string => !!h))].sort();
      if (codes.length) part += ` (${codes.join(', ')})`;
    }
    parts.push(part);
  }
  return parts.length ? `${head}: ${parts.join(', ')}` : head;
}

// ---------------------------------------------------------------------------
// Machine health, read before a live run (env.mts machineHealth). A machine
// short of memory is where the native crash of 2026-09-23 happened (another
// program held 12-29 GB); a fatal hardware error (WHEA 18) makes any timing
// suspect. Those refuse the run unless --accept-unhealthy-machine is passed,
// and then the verdict and every reason are recorded.

export interface MachineHealth {
  free_phys_bytes: number | null;
  commit_free_bytes: number | null;
  commit_limit_bytes: number | null;
  whea_24h: { id18: number; id19: number; id47: number } | null;
  app_errors_1h: number | null;
  error?: string;
}

export const HEALTH_MIN_FREE_PHYS_BYTES = 8e9;
export const HEALTH_MIN_COMMIT_FREE_BYTES = 16e9;

const gb = (b: number) => `${(b / 1e9).toFixed(1)} GB`;

export function machineHealthVerdict(
  h: MachineHealth,
  o: { acceptUnhealthy: boolean },
): { verdict: 'ok' | 'warn' | 'refuse' | 'ok-flagged'; reasons: string[] } {
  const refuse: string[] = [];
  const warn: string[] = [];
  if (h.free_phys_bytes !== null && h.free_phys_bytes < HEALTH_MIN_FREE_PHYS_BYTES) {
    refuse.push(`free physical memory ${gb(h.free_phys_bytes)} is below ${gb(HEALTH_MIN_FREE_PHYS_BYTES)}`);
  }
  if (h.commit_free_bytes !== null && h.commit_free_bytes < HEALTH_MIN_COMMIT_FREE_BYTES) {
    refuse.push(`commit headroom ${gb(h.commit_free_bytes)} is below ${gb(HEALTH_MIN_COMMIT_FREE_BYTES)}`);
  }
  if (h.whea_24h && h.whea_24h.id18 > 0) {
    refuse.push(`${h.whea_24h.id18} fatal hardware error event(s) (WHEA-Logger 18) in the last 24 h`);
  }
  if (h.error) warn.push(`machine health inventory failed: ${h.error}`);
  const unread = (
    [
      ['free_phys_bytes', h.free_phys_bytes],
      ['commit_free_bytes', h.commit_free_bytes],
      ['commit_limit_bytes', h.commit_limit_bytes],
      ['whea_24h', h.whea_24h],
      ['app_errors_1h', h.app_errors_1h],
    ] as const
  ).filter(([, v]) => v === null).map(([k]) => k);
  if (unread.length) warn.push(`not read: ${unread.join(', ')}`);
  if (h.whea_24h && h.whea_24h.id19 > 0) warn.push(`${h.whea_24h.id19} corrected hardware error event(s) (WHEA-Logger 19) in the last 24 h`);
  if (h.whea_24h && h.whea_24h.id47 > 0) warn.push(`${h.whea_24h.id47} corrected memory error event(s) (WHEA-Logger 47) in the last 24 h`);
  if (h.app_errors_1h !== null && h.app_errors_1h > 0) warn.push(`${h.app_errors_1h} application crash event(s) (Application Error 1000) in the last hour`);

  if (refuse.length) {
    return { verdict: o.acceptUnhealthy ? 'ok-flagged' : 'refuse', reasons: [...refuse, ...warn] };
  }
  return { verdict: warn.length ? 'warn' : 'ok', reasons: warn };
}

/**
 * Reasons a run is not publishable beyond the sample count: a machine
 * inventory that failed even after its retry, a tracked file modified on the
 * measured path, a measured-path file that changed while the run was going.
 */
export function extraPublishabilityReasons(i: {
  machineInventoryFailed: boolean;
  modifiedOnPath: string[];
  changedDuringRun: string[];
}): string[] {
  const out: string[] = [];
  if (i.machineInventoryFailed) out.push('machine inventory failed (WMI, after one retry)');
  for (const f of i.modifiedOnPath) out.push(`modified tracked file on the measured path: ${f}`);
  for (const f of i.changedDuringRun) out.push(`measured-path file changed during the run: ${f}`);
  return out.sort();
}

/**
 * --capture-dumps (off by default): run the sample under Sysinternals procdump
 * so an unhandled native exception leaves a full dump in the private
 * directory. Node's own error handling keeps Windows Error Reporting from ever
 * writing one (libuv sets SEM_NOGPFAULTERRORBOX). Asked for but not installed:
 * the run is refused rather than silently capturing nothing.
 */
export function procdumpCommand(o: {
  enabled: boolean;
  procdumpPath: string | null;
  dumpDir: string;
  cmd: string;
  args: string[];
}): { cmd: string; args: string[] } | { refused: string } {
  if (!o.enabled) return { cmd: o.cmd, args: o.args };
  if (!o.procdumpPath) return { refused: 'procdump not found on PATH: --capture-dumps sends nothing' };
  return { cmd: o.procdumpPath, args: ['-accepteula', '-ma', '-e', '-x', o.dumpDir, o.cmd, ...o.args] };
}
