/**
 * node --test scripts/bench/summary.test.mts
 *
 * summary.md is the only file the published tables quote (BENCHMARK-METHOD.md
 * §7), so it must carry the publishability verdict of every flow. Before this
 * test (re-verifier finding, 2026-09-22) it said "Not publishable (smoke)" only
 * when N < 30 or on a dry run: a run on Node 26 without --node-accepted, a live
 * run without --rpc-plan, a busy machine or a flow with fewer than 30 good
 * samples wrote a clean-looking summary.md while its <flow>.json said
 * publishable: false.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { renderSummary, type SummaryInput } from './summary.mts';
import { publishabilityReasons, childNodeOptions, failureClassCounts, type PublishabilityInput } from './summary.mts';

const ok = { publishable: true, why_not: [] as string[] };
const base: SummaryInput = {
  startedAt: '2026-09-22T10:00:00.000Z',
  baseline: 'pre-v2 (pre-WP10) baseline: v1 as deployed',
  commit: 'beaa87ba',
  n: 30,
  coldN: 30,
  node: 'v24.9.0',
  dry: false,
  flows: ['wasm-node', 'deposit'],
  rows: [
    { flow: 'wasm-node', row: '| wasm-node | C0 | warm prove | n 30  min 1 | 1 B |' },
    { flow: 'deposit', row: '| deposit | — | product time | n 30  min 1 | 0 failed |' },
  ],
  verdicts: { 'wasm-node': ok, deposit: ok },
  errors: [],
};

const NOT = /NOT PUBLISHABLE/;

test('every flow publishable: the verdict says so, and no row is marked no', () => {
  const md = renderSummary(base);
  assert.doesNotMatch(md, NOT);
  assert.match(md, /Verdict: publishable/);
  for (const line of md.split('\n').filter((l) => l.startsWith('| wasm-node') || l.startsWith('| deposit'))) {
    assert.match(line, /\| yes \|$/, line);
  }
});

test('Node 26 without --node-accepted at N = 30: NOT PUBLISHABLE, with the reason', () => {
  const why = 'Node v26.1.0: the plan names Node 24; the founder records another choice with --node-accepted 26';
  const md = renderSummary({ ...base, node: 'v26.1.0', verdicts: { 'wasm-node': { publishable: false, why_not: [why] }, deposit: { publishable: false, why_not: [why] } } });
  assert.match(md, NOT);
  assert.ok(md.includes(why), md);
  assert.match(md, /\| wasm-node \| C0 .*\| no \|$/m);
});

test('a live flow without --rpc-plan: NOT PUBLISHABLE, only that flow\'s rows marked no', () => {
  const why = 'the RPC plan tier is not recorded (--rpc-plan "<provider and tier>")';
  const md = renderSummary({ ...base, verdicts: { 'wasm-node': ok, deposit: { publishable: false, why_not: [why] } } });
  assert.match(md, NOT);
  assert.ok(md.includes(`deposit: ${why}`), md);
  assert.match(md, /^\| deposit .*\| no \|$/m);
  assert.match(md, /^\| wasm-node .*\| yes \|$/m);
});

test('a busy machine or fewer than 30 good samples: NOT PUBLISHABLE', () => {
  for (const why of ['machine 40 % busy on average during this flow (limit 15 %)', 'n = 29 < 30']) {
    const md = renderSummary({ ...base, verdicts: { 'wasm-node': { publishable: false, why_not: [why] }, deposit: ok } });
    assert.match(md, NOT);
    assert.ok(md.includes(why), why);
  }
});

test('a flow that failed or wrote no verdict makes the whole run NOT PUBLISHABLE', () => {
  const failed = renderSummary({ ...base, verdicts: { 'wasm-node': ok }, errors: ['deposit: vitest exited 1'] });
  assert.match(failed, NOT);
  assert.match(failed, /deposit: failed/);
  const missing = renderSummary({ ...base, verdicts: { 'wasm-node': ok } });
  assert.match(missing, NOT);
  assert.match(missing, /deposit: no verdict/);
});

test('a dry run is never publishable, even with every flow marked publishable', () => {
  assert.match(renderSummary({ ...base, dry: true }), NOT);
});

// ---------------------------------------------------------------------------
// publishabilityReasons (bench fix, 2026-09-23): run.mts's publishability()
// moved here as a pure function. Every string it wrote, and their order, is
// pinned below, so the published runs' verdicts mean what they meant.

const clean: PublishabilityInput = {
  dry: false, n: 30, minN: 30, nodeVersion: 'v24.21.0', nodeMajor: 24, plannedNodeMajor: 24, nodeAccepted: null,
  isLive: true, rpcPlan: 'Helius Free (the app\'s public key)', busyBefore: 3.2, busyDuringMean: 4.1, busyLimit: 15,
};

test('(g) publishabilityReasons: a clean flow has no reason', () => {
  assert.deepEqual(publishabilityReasons(clean), []);
});

test('(g) publishabilityReasons: each old case gives the old string', () => {
  assert.deepEqual(publishabilityReasons({ ...clean, dry: true }), ['dry run']);
  assert.deepEqual(publishabilityReasons({ ...clean, n: 28 }), ['n = 28 < 30']);
  assert.deepEqual(publishabilityReasons({ ...clean, nodeVersion: 'v26.7.0', nodeMajor: 26 }),
    ['Node v26.7.0: the plan names Node 24; the founder records another choice with --node-accepted 26']);
  assert.deepEqual(publishabilityReasons({ ...clean, nodeVersion: 'v26.7.0', nodeMajor: 26, nodeAccepted: 26 }), []);
  assert.deepEqual(publishabilityReasons({ ...clean, rpcPlan: null }), ['the RPC plan tier is not recorded (--rpc-plan "<provider and tier>")']);
  assert.deepEqual(publishabilityReasons({ ...clean, rpcPlan: null, isLive: false }), [], 'a local flow needs no RPC plan');
  assert.deepEqual(publishabilityReasons({ ...clean, busyBefore: 23.4 }), ['machine 23 % busy before the run (limit 15 %)']);
  assert.deepEqual(publishabilityReasons({ ...clean, busyBefore: null }), []);
  assert.deepEqual(publishabilityReasons({ ...clean, busyDuringMean: 40.2 }), ['machine 40 % busy on average during this flow (limit 15 %)']);
  assert.deepEqual(publishabilityReasons({ ...clean, busyDuringMean: null }), []);
  assert.deepEqual(publishabilityReasons({ ...clean, busyBefore: 15, busyDuringMean: 15 }), [], 'the limit itself is allowed');
});

test('(g) publishabilityReasons: every old reason at once keeps the old order', () => {
  assert.deepEqual(publishabilityReasons({ ...clean, dry: true, n: 3, nodeVersion: 'v26.7.0', nodeMajor: 26, rpcPlan: null, busyBefore: 20, busyDuringMean: 30 }), [
    'dry run',
    'n = 3 < 30',
    'Node v26.7.0: the plan names Node 24; the founder records another choice with --node-accepted 26',
    'the RPC plan tier is not recorded (--rpc-plan "<provider and tier>")',
    'machine 20 % busy before the run (limit 15 %)',
    'machine 30 % busy on average during this flow (limit 15 %)',
  ]);
});

test('(g) publishabilityReasons: failed samples are named in the n reason; additions come after the old reasons', () => {
  const failed = [
    { failure_class: 'native_crash' as const, exit_hex: '0xC0000005' },
    { failure_class: 'worker_crashed' as const, exit_hex: null },
  ];
  assert.deepEqual(publishabilityReasons({ ...clean, n: 28, failed }), ['n = 28 < 30: 1 worker_crashed, 1 native_crash (0xC0000005)']);
  assert.deepEqual(publishabilityReasons({ ...clean, n: 30, failed }), [], 'N reached: failures are counted in the JSON, not a reason');
  assert.deepEqual(
    publishabilityReasons({ ...clean, n: 12, busyBefore: 20, stoppedEarly: 'stopped early before run 13: balance 1.000 SOL below the 1.500 SOL the rest of the flow needs', extra: ['machine inventory failed (WMI, after one retry)'] }),
    [
      'n = 12 < 30',
      'machine 20 % busy before the run (limit 15 %)',
      'stopped early before run 13: balance 1.000 SOL below the 1.500 SOL the rest of the flow needs',
      'machine inventory failed (WMI, after one retry)',
    ],
  );
  assert.deepEqual(publishabilityReasons({ ...clean, stoppedEarly: 'stopped early before run 31: x' }), [], 'a stop after N good samples explains nothing');
});

test('failureClassCounts counts every class, zero included', () => {
  assert.deepEqual(failureClassCounts([]), { native_crash: 0, worker_crashed: 0, test_failed: 0 });
  assert.deepEqual(
    failureClassCounts([{ failure_class: 'native_crash' }, { failure_class: 'native_crash' }, { failure_class: 'test_failed' }]),
    { native_crash: 2, worker_crashed: 0, test_failed: 1 },
  );
});

test('childNodeOptions drops the old and the new observer preloads, keeps every other option, then adds', () => {
  const add = ['--import=file:///D:/r/scripts/bench/flows/net-observer.mjs', '--report-exclude-env'];
  assert.equal(childNodeOptions(undefined, add), add.join(' '));
  assert.equal(childNodeOptions('', add), add.join(' '));
  assert.equal(
    childNodeOptions('--max-old-space-size=8192 --import file:///D:/P/tmp/bench-live/obs429.mjs --import=file:///x/net-observer.mjs --enable-source-maps', add),
    ['--max-old-space-size=8192', '--enable-source-maps', ...add].join(' '),
  );
  assert.equal(childNodeOptions('--import "file:///C:/a b/obs429.mjs" --import=tsx', []), '--import=tsx', 'a quoted path is one option');
  assert.equal(childNodeOptions('--import=tsx', ['--report-directory=C:/a b/node-reports']), '--import=tsx "--report-directory=C:/a b/node-reports"', 'an added option with a space is quoted');
});

// (h) the new optional inputs of renderSummary render as lines under the table.
test('(h) the optional notes render under the table and change no verdict', () => {
  const md = renderSummary({
    ...base,
    machineHealth: { verdict: 'ok-flagged', reasons: ['free physical memory 5.1 GB is below 8.0 GB'], accepted_unhealthy: true },
    flowNotes: {
      deposit: {
        failure_classes: { native_crash: 1, worker_crashed: 1, test_failed: 0 },
        resumed_counted: 1,
        stall_share: 0.6872,
        machine_crash_events: 2,
        stopped_early: 'stopped early before run 29: balance 0.500 SOL below the 2.007 SOL the rest of the flow needs',
      },
      'wasm-node': { machine_crash_events: { error: 'crash event query failed' } },
    },
    probesLine: 'probes complete: p01-verify on 30 of 30 spend(s) (exit 1 x30)',
  });
  assert.match(md, /Verdict: publishable/, 'the notes change no verdict');
  const tail = md.slice(md.lastIndexOf('| yes |'));
  assert.match(tail, /Machine health: ok-flagged .*--accept-unhealthy-machine.*free physical memory 5\.1 GB is below 8\.0 GB/);
  assert.match(tail, /- deposit: failed samples by class: native_crash 1, worker_crashed 1/);
  assert.match(tail, /- deposit: 1 counted sample\(s\) resumed/);
  assert.match(tail, /- deposit: rate-limit stall 68\.7 % of the summed product time .*recorded, never subtracted/);
  assert.match(tail, /- deposit: 2 machine crash event\(s\)/);
  assert.match(tail, /- deposit: stopped early before run 29/);
  assert.match(tail, /- wasm-node: machine crash events not read \(crash event query failed\)/);
  assert.match(tail, /Probes \(never part of the verdict\): probes complete/);
});

test('(h) with no optional input the summary is byte-identical to what it was', () => {
  const md = renderSummary(base);
  assert.ok(md.endsWith('| deposit | — | product time | n 30  min 1 | 0 failed | yes |\n'), JSON.stringify(md.slice(-120)));
  assert.doesNotMatch(md, /Machine health|Probes|stall/);
});

// ------------------------------------------------------------------ 2026-09-26 verifier findings (lane w2-runner)
// Through the namespace so each new test goes red on its own while the export is missing.
import * as S from './summary.mts';
import { extraPublishabilityReasons } from './guards.mts';

const OBS = '--import=file:///D:/r/scripts/bench/flows/net-observer.mjs';

test('(i2) liveChildOptionList: the exact options of a product child, and of a stark-pipeline child', () => {
  // A Node report without --report-exclude-env carries the whole environment,
  // P01_LIVE_RPC with its api key included: every flag is pinned here, in order.
  assert.deepEqual(
    S.liveChildOptionList({ observerImport: OBS, product: true, reportDir: 'C:\\Users\\u\\AppData\\Local\\Temp\\styx-bench-private\\run-1\\node-reports' }),
    [OBS, '--report-on-fatalerror', '--report-uncaught-exception', '--report-exclude-env', '--report-directory=C:/Users/u/AppData/Local/Temp/styx-bench-private/run-1/node-reports'],
  );
  assert.deepEqual(S.liveChildOptionList({ observerImport: OBS, product: false, reportDir: 'C:\\any' }), [OBS], 'stark-pipeline: the observer only');
});

const PASSED_LOG = [
  ' ✓ lib/privacy/pool/liveDevnetUnshieldV4.test.ts (1 test) 33470ms',
  '',
  ' Test Files  1 passed (1)',
  '      Tests  1 passed | 1 skipped (2)',
  '   Start at  06:30:07',
].join('\n');
const FAILED_LOG = [
  ' ❯ lib/privacy/pool/liveDevnetUnshieldV4.test.ts (1 test | 1 failed) 33470ms',
  '',
  ' Test Files  1 failed (1)',
  '      Tests  1 failed (1)',
].join('\n');

test('(k1) vitestPassed reads the vitest summary: passed only with a passed count and no failure or error line', () => {
  assert.equal(S.vitestPassed(PASSED_LOG), true);
  assert.equal(S.vitestPassed(PASSED_LOG.replace(/\n/g, '\r\n')), true, 'CRLF');
  assert.equal(S.vitestPassed(`\u001b[2m Test Files \u001b[22m 1 passed (1)\n\u001b[2m      Tests \u001b[22m 1 passed (1)`), true, 'colour codes are ignored');
  assert.equal(S.vitestPassed(FAILED_LOG), false);
  assert.equal(S.vitestPassed(' Test Files  1 failed (1)\n      Tests  1 passed (1)'), false, 'a failed test file');
  assert.equal(S.vitestPassed(`${PASSED_LOG}\n     Errors  1 error`), false, 'an unhandled error');
  assert.equal(S.vitestPassed('      Tests  1 skipped (1)'), false, 'nothing passed');
  assert.equal(S.vitestPassed('      Tests  0 passed (1)'), false, 'zero passed');
  assert.equal(S.vitestPassed('no summary: the process died before printing one'), false);
});

test('(k2) productSampleOk: without --capture-dumps it is exactly the old rule; with it the log must say passed', () => {
  // The old rule, `s.ok && r.code === 0`, whatever the log says.
  for (const markersOk of [true, false]) {
    for (const exitCode of [0, 1, 3221225477, null]) {
      for (const log of ['', PASSED_LOG, FAILED_LOG]) {
        assert.equal(S.productSampleOk({ markersOk, exitCode, captureDumps: false, log }), markersOk && exitCode === 0, JSON.stringify({ markersOk, exitCode, log: log.slice(0, 20) }));
      }
    }
  }
  // Under procdump the exit code is procdump's: a wrapper that exits 0 must not count a failed harness.
  assert.equal(S.productSampleOk({ markersOk: true, exitCode: 0, captureDumps: true, log: FAILED_LOG }), false);
  assert.equal(S.productSampleOk({ markersOk: true, exitCode: 0, captureDumps: true, log: 'no summary' }), false);
  assert.equal(S.productSampleOk({ markersOk: true, exitCode: 0, captureDumps: true, log: PASSED_LOG }), true);
  assert.equal(S.productSampleOk({ markersOk: false, exitCode: 0, captureDumps: true, log: PASSED_LOG }), false);
  assert.equal(S.productSampleOk({ markersOk: true, exitCode: 1, captureDumps: true, log: PASSED_LOG }), false, 'a non-zero exit is never counted');
});

test('(k3) runnerExtraReasons: the guards reasons, then a hashing error, then an unreadable tree (measured flows only)', () => {
  const tree = { commit: 'abc123', statusReadable: true };
  const closure = { modified_on_path: ['apps/web/a.ts'], changed: ['packages/b.mjs'] };
  const guards = extraPublishabilityReasons({ machineInventoryFailed: true, modifiedOnPath: closure.modified_on_path, changedDuringRun: closure.changed });
  assert.ok(guards.length >= 3, 'the guards give their reasons');
  assert.deepEqual(S.runnerExtraReasons({ machineInventoryFailed: true, measured: true, closure, tree }), guards, 'a readable tree adds nothing');
  assert.deepEqual(
    S.runnerExtraReasons({ machineInventoryFailed: true, measured: true, closure: { ...closure, error: 'EBUSY' }, tree: { commit: '', statusReadable: true } }),
    [...guards, 'the measured path could not be hashed (EBUSY)', S.TREE_UNREADABLE_REASON],
  );
  assert.deepEqual(
    S.runnerExtraReasons({ machineInventoryFailed: false, measured: true, closure: { modified_on_path: [], changed: [] }, tree: { commit: 'abc123', statusReadable: false } }),
    [...extraPublishabilityReasons({ machineInventoryFailed: false, modifiedOnPath: [], changedDuringRun: [] }), S.TREE_UNREADABLE_REASON],
    'git status failed while rev-parse answered (a timeout)',
  );
  assert.match(S.TREE_UNREADABLE_REASON, /tree state could not be read \(git status failed\)/);
  // A flow with no measured path (the local flows) has no tracked-file rule to fail open.
  assert.deepEqual(
    S.runnerExtraReasons({ machineInventoryFailed: false, measured: false, closure: undefined, tree: { commit: '', statusReadable: false } }),
    extraPublishabilityReasons({ machineInventoryFailed: false, modifiedOnPath: [], changedDuringRun: [] }),
  );
});
