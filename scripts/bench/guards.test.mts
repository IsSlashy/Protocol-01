/**
 * node --test scripts/bench/guards.test.mts
 *
 * Where a run may write. A dry run measures nothing that may be published, yet
 * `live-timing.ts --dry-run` prints proving times: before this guard a dry run
 * with no --out wrote them under docs/bench/<date>/ (verifier finding,
 * 2026-09-22). The rules pinned here:
 *   - a dry run never writes under docs/bench, whatever --out says;
 *   - a dry run with no --out goes to a scratch directory under the temp dir;
 *   - a measuring run with N < 30 never writes under docs/bench, and neither
 *     does a run whose wasm cold rows have fewer than 30 samples (--cold-n);
 *   - on Windows the check is case-insensitive and survives another drive.
 * And the private directory (re-verifier finding, 2026-09-22):
 *   - every run gets a new, empty private directory, so a --cache cold sample
 *     never reads an earlier run's history cache and a purchase sample never
 *     resumes an earlier run's record;
 *   - before a cold sample its cache file is removed; a purchase record left
 *     in place is never deleted (it may hold an unredeemed claim code): the
 *     sample is refused instead.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolveOutDir, smallestSampleCount, makePrivateRunDir, prepareSampleFiles, nonEmptyOutRefusal, pidsForProfile,
  classifyFailure, failureWhyNot, machineHealthVerdict, extraPublishabilityReasons, procdumpCommand,
  HEALTH_MIN_FREE_PHYS_BYTES, HEALTH_MIN_COMMIT_FREE_BYTES,
} from './guards.mts';
import type { MachineHealth } from './guards.mts';

const W = path.win32;
const base = { root: 'D:\\Protocol-01', date: '2026-09-22', tmpDir: 'C:\\Users\\A\\AppData\\Local\\Temp', minN: 30, pathApi: W };

test('a dry run with no --out goes to a scratch directory, not docs/bench', () => {
  const r = resolveOutDir({ ...base, dry: true, n: 30 });
  assert.equal(r.refused, undefined);
  assert.ok(!r.out.toLowerCase().includes('docs\\bench'), r.out);
  assert.ok(r.out.toLowerCase().startsWith(base.tmpDir.toLowerCase()), r.out);
});

test('a dry run is refused under docs/bench, whatever the case or the depth', () => {
  for (const out of ['D:\\Protocol-01\\docs\\bench\\2026-09-22', 'd:\\protocol-01\\Docs\\Bench\\x', 'D:\\Protocol-01\\docs\\bench']) {
    const r = resolveOutDir({ ...base, dry: true, n: 30, out });
    assert.ok(r.refused, `not refused: ${out}`);
  }
});

test('a measuring run with N < 30 is refused under docs/bench, allowed elsewhere', () => {
  assert.ok(resolveOutDir({ ...base, dry: false, n: 5 }).refused);
  assert.ok(resolveOutDir({ ...base, dry: false, n: 5, out: 'd:\\protocol-01\\DOCS\\bench\\z' }).refused);
  assert.equal(resolveOutDir({ ...base, dry: false, n: 5, out: 'E:\\scratch\\smoke' }).refused, undefined);
});

test('a measuring run with N >= 30 and no --out writes to docs/bench/<date>', () => {
  const r = resolveOutDir({ ...base, dry: false, n: 30 });
  assert.equal(r.refused, undefined);
  assert.equal(r.out, 'D:\\Protocol-01\\docs\\bench\\2026-09-22');
});

test('a path on another drive is not mistaken for docs/bench', () => {
  const r = resolveOutDir({ ...base, dry: true, n: 30, out: 'E:\\docs\\bench\\2026-09-22' });
  assert.equal(r.refused, undefined);
});

test('--n 30 --cold-n 5 with a wasm flow is refused under docs/bench (5 cold samples per row)', () => {
  for (const flows of [['wasm-node'], ['wasm-browser'], ['native', 'wasm-node', 'wasm-browser', 'deposit']]) {
    const n = smallestSampleCount({ n: 30, coldN: 5, flows });
    assert.equal(n, 5, flows.join(','));
    assert.ok(resolveOutDir({ ...base, dry: false, n }).refused, flows.join(','));
  }
});

test('--cold-n only counts where a flow writes cold rows', () => {
  assert.equal(smallestSampleCount({ n: 30, coldN: 5, flows: ['native', 'stark-pipeline', 'deposit', 'withdrawal'] }), 30);
  assert.equal(smallestSampleCount({ n: 30, coldN: 40, flows: ['wasm-node'] }), 30);
  assert.equal(smallestSampleCount({ n: 12, coldN: 30, flows: ['wasm-browser'] }), 12);
});

function scratch(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'styx-bench-guards-test-'));
}

test('two runs, even started in the same millisecond, get two different empty private directories', () => {
  const root = scratch();
  try {
    const a = makePrivateRunDir(root, '2026-09-22T10:00:00.000Z');
    writeFileSync(path.join(a, 'withdrawal-history-cache-1.json'), '{"k":{}}');
    const b = makePrivateRunDir(root, '2026-09-22T10:00:00.000Z');
    assert.notEqual(a, b);
    assert.deepEqual(readdirSync(b), []);
    for (const d of [a, b]) assert.ok(path.relative(root, d) && !path.relative(root, d).startsWith('..'), d);
    assert.notEqual(a, path.join(root, '2026-09-22'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a cold sample starts with no cache file; a warm one keeps the cache the previous sample left', () => {
  const dir = scratch();
  try {
    const cold = prepareSampleFiles({ privateDir: dir, id: 'withdrawal', tag: '1', cache: 'cold' });
    writeFileSync(cold.cacheFile!, '{"stale":{}}');
    const again = prepareSampleFiles({ privateDir: dir, id: 'withdrawal', tag: '1', cache: 'cold' });
    assert.equal(again.cacheFile, cold.cacheFile);
    assert.equal(existsSync(cold.cacheFile!), false, 'a cold sample must not read a cache left in place');

    const w1 = prepareSampleFiles({ privateDir: dir, id: 'subscription', tag: 'warmup', cache: 'warm' });
    writeFileSync(w1.cacheFile!, '{"filled":{}}');
    const w2 = prepareSampleFiles({ privateDir: dir, id: 'subscription', tag: '1', cache: 'warm' });
    assert.equal(w2.cacheFile, w1.cacheFile);
    assert.equal(existsSync(w2.cacheFile!), true, 'the warm cache is what a warm sample measures');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deposit gets no cache file at all (the harness does not read one)', () => {
  const dir = scratch();
  try {
    assert.equal(prepareSampleFiles({ privateDir: dir, id: 'deposit', tag: '1', cache: 'cold' }).cacheFile, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a purchase record or its .progress.json left in place refuses the sample and is not deleted', () => {
  const dir = scratch();
  try {
    const p = prepareSampleFiles({ privateDir: dir, id: 'purchase', tag: '1', cache: 'warm' });
    assert.equal(p.recordFile, path.join(dir, 'purchase-record-1.json'));
    for (const f of [p.recordFile!, `${p.recordFile}.progress.json`]) {
      writeFileSync(f, '{"spendSig":"x"}');
      assert.throws(() => prepareSampleFiles({ privateDir: dir, id: 'purchase', tag: '1', cache: 'warm' }), /resume/);
      assert.equal(existsSync(f), true, 'never delete a record that may hold a claim code');
      rmSync(f);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Two runs into one directory (re-verifier finding r2, 2026-09-22): `--only
// local` then `--only live` on the same day both defaulted to
// docs/bench/<date>/, so the second overwrote manifest.json and summary.md and
// left the first run's <flow>.json with no manifest describing it.
test('two runs on the same day get two directories by default', () => {
  const a = resolveOutDir({ ...base, dry: false, n: 30, runId: 'run-20260922T101500Z' });
  const b = resolveOutDir({ ...base, dry: false, n: 30, runId: 'run-20260922T143000Z' });
  assert.notEqual(a.out, b.out);
  assert.equal(a.out, W.join(base.root, 'docs', 'bench', '2026-09-22', 'run-20260922T101500Z'));
});

test('a run refuses an output directory that already holds files', () => {
  assert.match(String(nonEmptyOutRefusal(W.join('D:', 'x'), ['manifest.json'])), /not empty/);
  assert.equal(nonEmptyOutRefusal(W.join('D:', 'x'), []), undefined);
});

test('the leftover Chrome processes of this run are found by their profile, and only those', () => {
  const profile = W.join('C:', 'Users', 'A', 'AppData', 'Local', 'Temp', 'styx-bench-profile-rWn4m2');
  const other = W.join('C:', 'Users', 'A', 'AppData', 'Local', 'Google', 'Chrome', 'User Data');
  const procs = [
    { pid: 11, commandLine: `"chrome.exe" --type=renderer --user-data-dir=${profile} --foo` },
    { pid: 12, commandLine: `"chrome.exe" --type=gpu-process --user-data-dir="${profile}"` },
    { pid: 13, commandLine: `"chrome.exe" --user-data-dir=${other}` },
    { pid: 14, commandLine: `"chrome.exe" --user-data-dir=${profile}X` },
    { pid: 15, commandLine: null },
  ];
  assert.deepEqual(pidsForProfile(procs, profile), [11, 12]);
});

// ---------------------------------------------------------------------------
// Failed samples (deposit run run-20260923T051434Z, 2026-09-23): sample 14 died
// with the vitest fork IPC channel closed, sample 15 with exit 0xC0000005 in
// the middle of the chunk upload. Every failed sample is classified, stays
// failed and uncounted: no retry, no top-up.

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'guards');
const fixture = (f: string) => readFileSync(path.join(FIX, f), 'utf8');

test('deposit-14 (vitest fork IPC channel closed, exit 1) is a worker_crashed sample', () => {
  const log = fixture('deposit-14.tail.txt');
  assert.match(log, /ERR_IPC_CHANNEL_CLOSED/);
  assert.deepEqual(classifyFailure(1, log), { failure_class: 'worker_crashed', exit_hex: null });
});

test('deposit-15 (exit 3221225477 mid-upload) is a native_crash 0xC0000005', () => {
  const log = fixture('deposit-15.tail.txt');
  assert.doesNotMatch(log, /Test Files/);
  assert.deepEqual(classifyFailure(3221225477, log), { failure_class: 'native_crash', exit_hex: '0xC0000005' });
});

test('a negative NTSTATUS exit code (-1073741819) normalises to native_crash 0xC0000005', () => {
  assert.deepEqual(classifyFailure(-1073741819, ''), { failure_class: 'native_crash', exit_hex: '0xC0000005' });
  assert.deepEqual(classifyFailure(0xC0000409, 'Error: Channel closed'), { failure_class: 'native_crash', exit_hex: '0xC0000409' });
  assert.deepEqual(classifyFailure(0xC00000FD, ''), { failure_class: 'native_crash', exit_hex: '0xC00000FD' });
});

test('a vitest assertion failure with exit 1 is test_failed; so is exit null with a clean log', () => {
  assert.deepEqual(classifyFailure(1, fixture('vitest-assertion.tail.txt')), { failure_class: 'test_failed', exit_hex: null });
  assert.deepEqual(classifyFailure(null, ' RUN  v3.2.4\n Test Files  1 passed (1)\n'), { failure_class: 'test_failed', exit_hex: null });
});

test('the other worker-crash signatures are recognised', () => {
  assert.equal(classifyFailure(1, 'Error: Channel closed').failure_class, 'worker_crashed');
  assert.equal(classifyFailure(1, 'Error: Worker exited unexpectedly').failure_class, 'worker_crashed');
});

test("why_not names the failure classes of this morning's deposit run", () => {
  const failed = [
    classifyFailure(1, fixture('deposit-14.tail.txt')),
    classifyFailure(3221225477, fixture('deposit-15.tail.txt')),
  ];
  assert.equal(failureWhyNot(28, 30, failed), 'n = 28 < 30: 1 worker_crashed, 1 native_crash (0xC0000005)');
  assert.equal(failureWhyNot(28, 30, [...failed].reverse()), 'n = 28 < 30: 1 worker_crashed, 1 native_crash (0xC0000005)');
  assert.equal(failureWhyNot(28, 30, []), 'n = 28 < 30');
});

test('why_not orders worker_crashed, native_crash, test_failed and lists distinct codes once', () => {
  const failed = [
    { failure_class: 'test_failed' as const, exit_hex: null },
    { failure_class: 'native_crash' as const, exit_hex: '0xC0000409' },
    { failure_class: 'native_crash' as const, exit_hex: '0xC0000005' },
    { failure_class: 'native_crash' as const, exit_hex: '0xC0000005' },
    { failure_class: 'worker_crashed' as const, exit_hex: null },
  ];
  assert.equal(failureWhyNot(25, 30, failed), 'n = 25 < 30: 1 worker_crashed, 3 native_crash (0xC0000005, 0xC0000409), 1 test_failed');
});

const healthy: MachineHealth = {
  free_phys_bytes: 20e9, commit_free_bytes: 40e9, commit_limit_bytes: 80e9,
  whea_24h: { id18: 0, id19: 0, id47: 0 }, app_errors_1h: 0,
};

test('the health thresholds are 8 GB free RAM and 16 GB commit headroom', () => {
  assert.equal(HEALTH_MIN_FREE_PHYS_BYTES, 8e9);
  assert.equal(HEALTH_MIN_COMMIT_FREE_BYTES, 16e9);
});

test('a machine with 4.2 GB free and 12.7 GB commit headroom is refused with 2 reasons', () => {
  const r = machineHealthVerdict({ ...healthy, free_phys_bytes: 4.2e9, commit_free_bytes: 12.7e9 }, { acceptUnhealthy: false });
  assert.equal(r.verdict, 'refuse');
  assert.equal(r.reasons.length, 2, r.reasons.join('; '));
});

test('a machine with 20 GB free and 40 GB commit headroom and no WHEA event is ok', () => {
  assert.deepEqual(machineHealthVerdict(healthy, { acceptUnhealthy: false }), { verdict: 'ok', reasons: [] });
});

test('a failed inventory is a warning, never a silent pass', () => {
  const r = machineHealthVerdict({
    free_phys_bytes: null, commit_free_bytes: null, commit_limit_bytes: null, whea_24h: null, app_errors_1h: null, error: 'WMI query failed',
  }, { acceptUnhealthy: false });
  assert.equal(r.verdict, 'warn');
  assert.ok(r.reasons.length >= 1);
});

test('--accept-unhealthy-machine turns a refusal into ok-flagged and keeps every reason', () => {
  const bad = { ...healthy, free_phys_bytes: 4.2e9, commit_free_bytes: 12.7e9 };
  const refused = machineHealthVerdict(bad, { acceptUnhealthy: false });
  const flagged = machineHealthVerdict(bad, { acceptUnhealthy: true });
  assert.equal(flagged.verdict, 'ok-flagged');
  assert.deepEqual(flagged.reasons, refused.reasons);
  assert.equal(flagged.reasons.length, 2);
});

test('a WHEA-18 (fatal hardware error) in the last 24 h refuses the machine', () => {
  const r = machineHealthVerdict({ ...healthy, whea_24h: { id18: 1, id19: 0, id47: 0 } }, { acceptUnhealthy: false });
  assert.equal(r.verdict, 'refuse');
  assert.equal(r.reasons.length, 1);
});

test('WHEA-19/47, application errors and unread values only warn', () => {
  for (const h of [
    { ...healthy, whea_24h: { id18: 0, id19: 2, id47: 0 } },
    { ...healthy, whea_24h: { id18: 0, id19: 0, id47: 1 } },
    { ...healthy, app_errors_1h: 3 },
    { ...healthy, whea_24h: null },
    { ...healthy, commit_limit_bytes: null },
  ]) {
    const r = machineHealthVerdict(h, { acceptUnhealthy: false });
    assert.equal(r.verdict, 'warn', JSON.stringify(h));
    assert.ok(r.reasons.length >= 1);
  }
});

test('the extra publishability reasons are the pinned strings, sorted', () => {
  assert.deepEqual(extraPublishabilityReasons({ machineInventoryFailed: false, modifiedOnPath: [], changedDuringRun: [] }), []);
  assert.deepEqual(
    extraPublishabilityReasons({
      machineInventoryFailed: true,
      modifiedOnPath: ['apps/web/lib/privacy/pool/stark.ts'],
      changedDuringRun: ['packages/stark-prover/dist/wasm-loader.mjs'],
    }),
    [
      'machine inventory failed (WMI, after one retry)',
      'measured-path file changed during the run: packages/stark-prover/dist/wasm-loader.mjs',
      'modified tracked file on the measured path: apps/web/lib/privacy/pool/stark.ts',
    ],
  );
});

test('procdump: off returns the command unchanged; on without procdump refuses; on wraps it', () => {
  const plain = { cmd: 'node.exe', args: ['vitest', 'run', 'x.test.ts'] };
  const pd = W.join('C:', 'tools', 'procdump.exe');
  const dumps = W.join('D:', 'private', 'dumps');
  assert.deepEqual(procdumpCommand({ enabled: false, procdumpPath: pd, dumpDir: dumps, ...plain }), plain);
  assert.deepEqual(procdumpCommand({ enabled: false, procdumpPath: null, dumpDir: dumps, ...plain }), plain);
  assert.deepEqual(
    procdumpCommand({ enabled: true, procdumpPath: null, dumpDir: dumps, ...plain }),
    { refused: 'procdump not found on PATH: --capture-dumps sends nothing' },
  );
  assert.deepEqual(
    procdumpCommand({ enabled: true, procdumpPath: pd, dumpDir: dumps, ...plain }),
    { cmd: pd, args: ['-accepteula', '-ma', '-e', '-x', dumps, 'node.exe', 'vitest', 'run', 'x.test.ts'] },
  );
});
