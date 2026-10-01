/**
 * Re-apply the live-log scrub (flows/scrub.mts) to the raw logs of a run that
 * was saved before a scrub rule existed.
 *
 *   node --import tsx scripts/bench/rescrub.mts --in <run dir> --out <new dir>
 *   node --import tsx scripts/bench/rescrub.mts --in <run dir> --in-place
 *   node --import tsx scripts/bench/rescrub.mts --in <run dir> --check
 *
 * Why: the withdrawal run of 2026-09-23 printed `route: v4 | job
 * unshield-v4:<pool>:<leaf>:<payee>` in each raw log, and the scrub of that
 * morning knew `leaf N` and leafIndex-style fields only. The method promises
 * that every leaf number is removed from saved logs.
 *
 * What it may change, and nothing else:
 *   - only `raw/*.log.txt` (direct children of raw/) may change, and only by
 *     scrubLiveLog. A log the scrub leaves as it is keeps its bytes (it is not
 *     rewritten).
 *   - every other file keeps its bytes: its sha256 is taken before and after,
 *     and a difference aborts the run (exit 1).
 *   - a non-raw file that the scrub WOULD change (a leaf inside a JSON, a
 *     summary, a non-log file under raw/) aborts the run before anything is
 *     written: this tool may not edit it, and leaving it would keep the leaf
 *     published. A person decides what to do with that file.
 *
 * Modes: --out copies the run to a new directory and scrubs the copy (the
 * source is never modified; its sha256 is checked before and after). --in-place
 * scrubs the run itself and must be asked for explicitly. --check writes
 * nothing and prints the counts.
 *
 * It writes RESCRUB.json next to the run's own files: the tool commit, the
 * rule, per changed log its name and the number of lines changed, and the
 * sha256 of every other file before and after. It never prints nor records a
 * changed line: that would publish the leaf again.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { scrubLiveLog } from './flows/scrub.mts';

export const RECORD_NAME = 'RESCRUB.json';
export const RULE = 'job-id leaf segment';

export interface RescrubRecord {
  tool_commit: string;
  /** sha256 of flows/scrub.mts as it ran: the commit alone does not say whether the tool had local edits. */
  scrub_sha256: string;
  rule: string;
  applied: string;
  mode: 'out' | 'in-place';
  files_changed: Array<{ name: string; lines_changed: number }>;
  raw_logs_scanned: number;
  other_files_sha256: { before: Record<string, string>; after: Record<string, string> };
}

export interface RescrubOptions {
  inDir: string;
  /** Copy mode: the new directory. It must not exist, or be empty. */
  outDir?: string;
  /** Scrub the run itself. Exclusive with outDir. */
  inPlace?: boolean;
  /** Compute and count, write nothing. */
  check?: boolean;
  /** For tests. Defaults: `git rev-parse HEAD` of this repository, and scrubLiveLog with the home directory. */
  toolCommit?: string;
  scrub?: (text: string) => string;
}

export interface RescrubResult {
  record: RescrubRecord;
  /** Where the scrubbed run is (undefined with --check). */
  target?: string;
  wrote: boolean;
}

export class RescrubError extends Error {}

const sha256 = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

/** Every file under `dir`, as forward-slash paths relative to it, sorted. */
function listFiles(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(path.join(dir, rel)).sort()) {
    const r = rel ? `${rel}/${name}` : name;
    const st = statSync(path.join(dir, r));
    if (st.isDirectory()) out.push(...listFiles(dir, r));
    else if (st.isFile()) out.push(r);
    else throw new RescrubError(`${r}: neither a file nor a directory; refusing to copy or hash it`);
  }
  return out;
}

/** The only files this tool may change. */
export const isRawLog = (rel: string) => /^raw\/[^/]+\.log\.txt$/.test(rel);

function hashAll(dir: string, files: string[]): Record<string, string> {
  const h: Record<string, string> = {};
  for (const f of files) h[f] = sha256(readFileSync(path.join(dir, f)));
  return h;
}

function sameHashes(a: Record<string, string>, b: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => a[k] !== b[k]).sort();
}

/** Lines that differ, position by position; a changed line count counts the extra lines too. */
function countChangedLines(before: string, after: string): number {
  const a = before.split('\n');
  const b = after.split('\n');
  let n = Math.abs(a.length - b.length);
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) n++;
  return n;
}

function toolCommit(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : 'unknown';
}

function scrubSha(): string {
  return sha256(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'flows', 'scrub.mts')));
}

const defaultScrub = (text: string) => scrubLiveLog(text, { homeDir: os.homedir() });

export function rescrubRun(o: RescrubOptions): RescrubResult {
  const inDir = path.resolve(o.inDir);
  if (!existsSync(inDir) || !statSync(inDir).isDirectory()) throw new RescrubError(`--in ${o.inDir}: not a directory`);
  if (!existsSync(path.join(inDir, 'raw'))) throw new RescrubError(`--in ${o.inDir}: no raw/ directory, not a run directory`);
  const modes = [o.outDir !== undefined, !!o.inPlace, !!o.check].filter(Boolean).length;
  if (modes !== 1) throw new RescrubError('give exactly one of --out <new dir>, --in-place, --check');
  if (existsSync(path.join(inDir, RECORD_NAME)))
    throw new RescrubError(`${RECORD_NAME} already exists in the run: it was rescrubbed before; start from that result`);
  let outDir: string | undefined;
  if (o.outDir !== undefined) {
    outDir = path.resolve(o.outDir);
    const rel = path.relative(inDir, outDir);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)))
      throw new RescrubError('--out must be outside the run directory');
    if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new RescrubError(`--out ${o.outDir}: exists and is not empty`);
  }
  const scrub = o.scrub ?? defaultScrub;

  const files = listFiles(inDir);
  const rawLogs = files.filter(isRawLog);
  const others = files.filter((f) => !isRawLog(f));
  const sourceBefore = hashAll(inDir, files);
  // Taken now, before the scrub reads anything, so a file that moves during the run is caught.
  const othersBefore: Record<string, string> = Object.fromEntries(others.map((f) => [f, sourceBefore[f]]));

  // Preflight, nothing written yet: a non-raw file the scrub would change aborts.
  const leaky = others.filter((f) => {
    const text = readFileSync(path.join(inDir, f), 'utf8');
    return scrub(text) !== text;
  });
  if (leaky.length > 0)
    throw new RescrubError(
      `${leaky.length} file(s) outside raw/*.log.txt would change under the scrub and this tool may not edit them: ${leaky.join(', ')}. Nothing was written.`,
    );

  const changed: Array<{ name: string; lines_changed: number; text: string }> = [];
  for (const f of rawLogs) {
    const before = readFileSync(path.join(inDir, f), 'utf8');
    const after = scrub(before);
    if (after !== before) changed.push({ name: f, lines_changed: countChangedLines(before, after), text: after });
  }

  const record: RescrubRecord = {
    tool_commit: o.toolCommit ?? toolCommit(),
    scrub_sha256: scrubSha(),
    rule: RULE,
    applied: 'scrubLiveLog, every rule of scripts/bench/flows/scrub.mts, to raw/*.log.txt only',
    mode: o.inPlace ? 'in-place' : 'out',
    files_changed: changed.map(({ name, lines_changed }) => ({ name, lines_changed })),
    raw_logs_scanned: rawLogs.length,
    other_files_sha256: { before: othersBefore, after: {} },
  };

  if (o.check) {
    record.other_files_sha256.after = hashAll(inDir, others);
    const moved = sameHashes(othersBefore, record.other_files_sha256.after);
    if (moved.length) throw new RescrubError(`${moved.length} file(s) outside raw/*.log.txt changed during the check: ${moved.join(', ')}`);
    return { record, wrote: false };
  }

  const target = outDir ?? inDir;
  const fail = (msg: string): never => {
    // A copy we made and could not verify is removed, so it cannot be committed by mistake.
    if (outDir) rmSync(outDir, { recursive: true, force: true });
    throw new RescrubError(msg);
  };

  if (outDir) {
    for (const f of files) {
      mkdirSync(path.dirname(path.join(outDir, f)), { recursive: true });
      copyFileSync(path.join(inDir, f), path.join(outDir, f));
    }
    const copied = sameHashes(sourceBefore, hashAll(outDir, files));
    if (copied.length) fail(`the copy differs from the source in ${copied.length} file(s): ${copied.join(', ')}`);
  }

  // Checked once before any log is written (nothing changed yet if this fails) and once after.
  const early = sameHashes(othersBefore, hashAll(target, others));
  if (early.length) fail(`${early.length} file(s) outside raw/*.log.txt changed before any write: ${early.join(', ')}. No log was written.`);

  for (const c of changed) writeFileSync(path.join(target, c.name), c.text, 'utf8');

  record.other_files_sha256.after = hashAll(target, others);
  const moved = sameHashes(record.other_files_sha256.before, record.other_files_sha256.after);
  if (moved.length) fail(`${moved.length} file(s) outside raw/*.log.txt changed: ${moved.join(', ')}`);
  if (outDir) {
    const src = sameHashes(sourceBefore, hashAll(inDir, files));
    if (src.length) fail(`the source run changed in ${src.length} file(s): ${src.join(', ')}`);
  }
  // Post-condition: the scrub is idempotent, so a second pass changes nothing.
  for (const f of rawLogs) {
    const t = readFileSync(path.join(target, f), 'utf8');
    if (scrub(t) !== t) fail(`${f}: a second scrub pass still changes it`);
  }

  writeFileSync(path.join(target, RECORD_NAME), JSON.stringify(record, null, 2) + '\n', 'utf8');
  return { record, target, wrote: true };
}

function parseArgs(argv: string[]): RescrubOptions {
  const o: Partial<RescrubOptions> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--in') o.inDir = argv[++i];
    else if (a === '--out') {
      o.outDir = argv[++i];
      if (!o.outDir || o.outDir.startsWith('--')) throw new RescrubError('--out needs a directory');
    }
    else if (a === '--in-place') o.inPlace = true;
    else if (a === '--check') o.check = true;
    else throw new RescrubError(`unknown argument ${a}`);
  }
  if (!o.inDir) throw new RescrubError('--in <run dir> is required');
  return o as RescrubOptions;
}

function main(argv: string[]): number {
  try {
    const { record, target, wrote } = rescrubRun(parseArgs(argv));
    const lines = record.files_changed.reduce((s, f) => s + f.lines_changed, 0);
    // Names and counts only: a changed line would carry the leaf.
    console.log(`rescrub: ${record.raw_logs_scanned} raw log(s) scanned, ${record.files_changed.length} changed, ${lines} line(s) changed`);
    for (const f of record.files_changed) console.log(`  ${f.name}: ${f.lines_changed} line(s)`);
    console.log(`  other files: ${Object.keys(record.other_files_sha256.before).length}, sha256 unchanged`);
    console.log(wrote ? `  written: ${path.join(target!, RECORD_NAME)}` : '  --check: nothing written');
    return 0;
  } catch (e) {
    console.error(`rescrub: ${e instanceof RescrubError ? e.message : String(e)}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
