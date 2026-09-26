/**
 * What the machine and the tree were when a run started. Read from the system
 * at run time, never typed in: a benchmark JSON that carries a hand-written CPU
 * name is a claim, one that carries the WMI answer is a record.
 *
 * Every PowerShell call here only reads (CIM queries, the registry, event
 * logs). The pure parts (command strings, JSON parsers, the retry) are pinned
 * by env.test.mts, which never spawns PowerShell.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { MachineHealth } from './guards.mts';

function run(cmd: string, args: string[], cwd?: string): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return r.status === 0 ? (r.stdout ?? '').trim() : '';
}

/** Like run(), without the trim: `git status --porcelain` lines start with a space. */
function runRaw(cmd: string, args: string[], cwd?: string): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return r.status === 0 ? (r.stdout ?? '') : '';
}

function powershell(script: string): { ok: boolean; stdout: string } {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 60_000,
  });
  return { ok: r.status === 0 && !r.error, stdout: (r.stdout ?? '').trim() };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The OS architecture is NOT read from Win32_OperatingSystem.OSArchitecture:
 * WMI localises that string ("64-bit", "64 bits" on a French Windows), and a
 * manifest under docs/ that says "64 bits" is read by the security-levels
 * prose gate as an unlisted security figure (tools/security-levels/src/prose.rs,
 * `unread_files_with_figures`). `os_architecture` takes the .NET enum name
 * instead ("X64", "Arm64"), which no locale changes; PROCESSOR_ARCHITECTURE
 * ("AMD64") is the fallback where RuntimeInformation is missing.
 */
export function windowsInventoryScript(): string {
  return [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8;',
    '$c = Get-CimInstance Win32_Processor | Select-Object -First 1 Name,NumberOfCores,NumberOfLogicalProcessors,MaxClockSpeed;',
    '$m = @(Get-CimInstance Win32_PhysicalMemory | Select-Object Capacity,Speed,ConfiguredClockSpeed,Manufacturer,PartNumber);',
    '$o = Get-CimInstance Win32_OperatingSystem | Select-Object Caption,Version,BuildNumber;',
    '$a = try { [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() } catch { $env:PROCESSOR_ARCHITECTURE };',
    "$r = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion';",
    '$p = (powercfg /getactivescheme) -join " ";',
    '[pscustomobject]@{ cpu=$c; memory=$m; os=$o; os_architecture=$a; ubr=$r.UBR; display_version=$r.DisplayVersion; power_scheme=$p } | ConvertTo-Json -Depth 4 -Compress',
  ].join(' ');
}

/**
 * The inventory query, retried once after 2 s when its answer is not a JSON
 * object (the deposit run of 2026-09-23 lost its inventory to a crashed WMI
 * PowerShell). `retries` records whether the retry was needed; when both
 * attempts fail the record is `{ error: 'WMI query failed', retries: 1 }`.
 */
export function inventoryWithRetry(
  query: () => string,
  sleep: (ms: number) => void = sleepSync,
): Record<string, unknown> {
  const parse = (out: string): Record<string, unknown> | null => {
    try {
      const v: unknown = JSON.parse(out);
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const once = parse(query());
  if (once) return { ...once, retries: 0 };
  sleep(2000);
  const again = parse(query());
  if (again) return { ...again, retries: 1 };
  return { error: 'WMI query failed', retries: 1 };
}

function windowsInventory(): Record<string, unknown> {
  const ps = windowsInventoryScript();
  return inventoryWithRetry(() => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]));
}

/** `git status --porcelain` output as its lines (the leading status columns kept). */
export function porcelainList(porcelain: string): string[] {
  return porcelain.split(/\r?\n/).filter((l) => l.trim() !== '');
}

// ---------------------------------------------------------------------------
// Machine health (guards.mts machineHealthVerdict decides what it means).

/**
 * One read-only PowerShell call: free physical memory and commit figures of
 * Win32_OperatingSystem (in KB), the WHEA-Logger events 18/19/47 of the System
 * log in the last 24 h and the Application Error events (1000) of the last
 * hour, as counts. "No matching event" is a count of 0; any other event-log
 * failure is null.
 */
export function machineHealthScript(): string {
  return [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8;',
    '$o = Get-CimInstance Win32_OperatingSystem | Select-Object FreePhysicalMemory,TotalVirtualMemorySize,FreeVirtualMemory;',
    'function Count-Ev($f, $ids) {',
    '  try { $e = @(Get-WinEvent -FilterHashtable $f -ErrorAction Stop); $h = [ordered]@{}; foreach ($i in $ids) { $h["id$i"] = @($e | Where-Object { $_.Id -eq $i }).Count }; $h }',
    "  catch { if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { $h = [ordered]@{}; foreach ($i in $ids) { $h[\"id$i\"] = 0 }; $h } else { $null } }",
    '};',
    "$w = Count-Ev @{ LogName='System'; ProviderName='Microsoft-Windows-WHEA-Logger'; Id=18,19,47; StartTime=(Get-Date).AddHours(-24) } @(18,19,47);",
    "$a = Count-Ev @{ LogName='Application'; Id=1000; StartTime=(Get-Date).AddHours(-1) } @(1000);",
    "$ae = if ($null -eq $a) { $null } else { $a['id1000'] };",
    '[pscustomobject]@{ os=$o; whea=$w; app_errors_1h=$ae } | ConvertTo-Json -Depth 4 -Compress',
  ].join(' ');
}

const NO_HEALTH = {
  free_phys_bytes: null, commit_free_bytes: null, commit_limit_bytes: null, whea_24h: null, app_errors_1h: null,
} as const;

function count(x: unknown): number | null {
  return typeof x === 'number' && Number.isInteger(x) && x >= 0 ? x : null;
}

/** The machineHealthScript answer as a MachineHealth. Never throws. */
export function parseHealthJson(text: string): MachineHealth {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { ...NO_HEALTH, error: 'health output unreadable' };
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ...NO_HEALTH, error: 'health output unreadable' };
  const o = v as Record<string, unknown>;
  const osv = (o.os && typeof o.os === 'object' ? o.os : {}) as Record<string, unknown>;
  const kb = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x * 1024 : null);
  const free_phys_bytes = kb(osv.FreePhysicalMemory);
  const commit_free_bytes = kb(osv.FreeVirtualMemory);
  const commit_limit_bytes = kb(osv.TotalVirtualMemorySize);

  let whea_24h: MachineHealth['whea_24h'] = null;
  if (o.whea === undefined) {
    whea_24h = { id18: 0, id19: 0, id47: 0 };
  } else if (o.whea && typeof o.whea === 'object' && !Array.isArray(o.whea)) {
    const w = o.whea as Record<string, unknown>;
    const c = (k: string) => (w[k] === undefined ? 0 : count(w[k]));
    const [id18, id19, id47] = [c('id18'), c('id19'), c('id47')];
    whea_24h = id18 === null || id19 === null || id47 === null ? null : { id18, id19, id47 };
  }
  const app_errors_1h = count(o.app_errors_1h);

  const h: MachineHealth = { free_phys_bytes, commit_free_bytes, commit_limit_bytes, whea_24h, app_errors_1h };
  const unreadMemory = ([['FreePhysicalMemory', free_phys_bytes], ['FreeVirtualMemory', commit_free_bytes], ['TotalVirtualMemorySize', commit_limit_bytes]] as const)
    .filter(([, x]) => x === null).map(([k]) => k);
  if (unreadMemory.length) h.error = `memory figures unreadable: ${unreadMemory.join(', ')}`;
  return h;
}

/** The machine health now. Never throws: every failure lands in `error`. */
export function machineHealth(): MachineHealth {
  if (process.platform !== 'win32') return { ...NO_HEALTH, error: 'not Windows' };
  try {
    const r = powershell(machineHealthScript());
    if (!r.ok || !r.stdout) return { ...NO_HEALTH, error: 'health query failed' };
    return parseHealthJson(r.stdout);
  } catch {
    return { ...NO_HEALTH, error: 'health query failed' };
  }
}

// ---------------------------------------------------------------------------
// Crash events in a run's window (Application Error 1000, Windows Error
// Reporting 1001, .NET Runtime 1026). Only the time, the id, the provider, the
// faulting process file name and the exception code are kept: event message
// text can carry user paths and never reaches a manifest.

export interface CrashEvent { time: string; id: number; provider: string; process: string | null; code: string | null }

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$/;

export function crashEventsScript(fromIso: string, toIso: string): string {
  for (const t of [fromIso, toIso]) {
    if (!ISO_UTC.test(t)) throw new Error(`crash-event window: not an ISO UTC timestamp: ${JSON.stringify(t)}`);
  }
  const at = (t: string) => `[DateTime]::Parse('${t}', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToLocalTime()`;
  return [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8;',
    `$from = ${at(fromIso)};`,
    `$to = ${at(toIso)};`,
    "try { $e = @(Get-WinEvent -FilterHashtable @{ LogName='Application'; Id=1000,1001,1026; StartTime=$from; EndTime=$to } -ErrorAction Stop) }",
    "catch { if ($_.FullyQualifiedErrorId -like 'NoMatchingEventsFound*') { $e = @() } else { throw } };",
    '$r = foreach ($x in $e) {',
    '  $p = $x.Properties; $proc = $null; $code = $null;',
    '  if ($x.Id -eq 1000 -and $p.Count -gt 6) { $proc = [string]$p[0].Value; $code = [string]$p[6].Value }',
    "  elseif ($x.Id -eq 1001 -and $p.Count -gt 11 -and [string]$p[2].Value -eq 'APPCRASH') { $proc = [string]$p[5].Value; $code = [string]$p[11].Value }",
    "  elseif ($x.Id -eq 1001 -and $p.Count -gt 12 -and [string]$p[2].Value -like 'BEX*') { $proc = [string]$p[5].Value; $code = [string]$p[12].Value }",
    "  elseif ($x.Id -eq 1026 -and $p.Count -gt 0) { $mm = [regex]::Match([string]$p[0].Value, 'Application: (\\S+)'); if ($mm.Success) { $proc = $mm.Groups[1].Value } };",
    "  [pscustomobject]@{ time=$x.TimeCreated.ToUniversalTime().ToString('o'); id=$x.Id; provider=$x.ProviderName; process=$proc; code=$code }",
    '};',
    'ConvertTo-Json -InputObject @($r) -Depth 3 -Compress',
  ].join(' ');
}

function normaliseCode(x: unknown): string | null {
  if (typeof x !== 'string') return null;
  const m = /^(?:0x)?([0-9a-f]{1,8})$/i.exec(x.trim());
  return m ? '0x' + m[1].toUpperCase().padStart(8, '0') : null;
}

function processName(x: unknown): string | null {
  if (typeof x !== 'string' || !x.trim()) return null;
  return path.win32.basename(x.trim()) || null;
}

/** The crashEventsScript answer, reduced to the allowed fields. Never throws. */
export function parseCrashEventsJson(text: string): CrashEvent[] | { error: string } {
  if (!text.trim()) return [];
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { error: 'crash events unreadable' };
  }
  if (v === null) return [];
  if (typeof v !== 'object') return { error: 'crash events unreadable' };
  const list = Array.isArray(v) ? v : [v];
  const out: CrashEvent[] = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const r = e as Record<string, unknown>;
    out.push({
      time: String(r.time ?? ''),
      id: Number(r.id),
      provider: String(r.provider ?? ''),
      process: processName(r.process),
      code: normaliseCode(r.code),
    });
  }
  return out;
}

/** Crash events between two ISO UTC instants. Never throws. */
export function windowsCrashEvents(fromIso: string, toIso: string): CrashEvent[] | { error: string } {
  if (process.platform !== 'win32') return { error: 'not Windows' };
  try {
    const r = powershell(crashEventsScript(fromIso, toIso));
    if (!r.ok) return { error: 'crash event query failed' };
    return parseCrashEventsJson(r.stdout);
  } catch (e) {
    return { error: e instanceof Error && e.message.startsWith('crash-event window') ? e.message : 'crash event query failed' };
  }
}

// ---------------------------------------------------------------------------

/** CPU busy share over `ms` milliseconds, from os.cpus() tick counters (works on Windows, where loadavg is 0). */
export async function cpuBusyPercent(ms = 2000): Promise<number> {
  const snap = () => os.cpus().map((c) => c.times);
  const a = snap();
  await new Promise((r) => setTimeout(r, ms));
  const b = snap();
  let busy = 0;
  let total = 0;
  for (let i = 0; i < a.length; i++) {
    const d = (k: keyof typeof a[number]) => b[i][k] - a[i][k];
    const t = d('user') + d('nice') + d('sys') + d('irq') + d('idle');
    busy += t - d('idle');
    total += t;
  }
  return total > 0 ? (100 * busy) / total : 0;
}

export function browserVersion(exe: string): string {
  if (process.platform === 'win32') {
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Item '${exe.replace(/'/g, "''")}').VersionInfo.ProductVersion`]);
  }
  return run(exe, ['--version']);
}

export function sha256File(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

export function collectEnvironment(repoRoot: string): Record<string, unknown> {
  const blob = path.join(repoRoot, 'packages/stark-prover/wasm/p01_stark_bg.wasm');
  const typesTs = path.join(repoRoot, 'packages/stark-prover/src/types.ts');
  const programId = existsSync(typesTs)
    ? (/DEFAULT_STARK_VERIFIER_PROGRAM_ID = '([1-9A-HJ-NP-Za-km-z]+)'/.exec(readFileSync(typesTs, 'utf8'))?.[1] ?? '')
    : '';
  const porcelain = run('git', ['status', '--porcelain', '--untracked-files=no'], repoRoot);
  const porcelainRaw = runRaw('git', ['status', '--porcelain', '--untracked-files=no'], repoRoot);
  return {
    captured_at: new Date().toISOString(),
    platform: { platform: process.platform, arch: process.arch, release: os.release() },
    machine: process.platform === 'win32' ? windowsInventory() : {
      cpu: os.cpus()[0]?.model, logical_cpus: os.cpus().length, total_memory_bytes: os.totalmem(),
    },
    node_reported: { logical_cpus: os.cpus().length, total_memory_bytes: os.totalmem(), free_memory_bytes: os.freemem() },
    toolchain: {
      node: process.version,
      rustc: run('rustc', ['--version']),
      cargo: run('cargo', ['--version']),
    },
    tree: {
      commit: run('git', ['rev-parse', 'HEAD'], repoRoot),
      branch: run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot),
      tracked_files_modified: porcelain ? porcelain.split('\n').length : 0,
      tracked_files_modified_list: porcelainList(porcelainRaw),
    },
    prover: existsSync(blob) ? { blob: 'packages/stark-prover/wasm/p01_stark_bg.wasm', bytes: readFileSync(blob).length, sha256: sha256File(blob) } : null,
    verifier_program_id: programId,
    health: machineHealth(),
  };
}
