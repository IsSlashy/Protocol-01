/**
 * node --import tsx --test scripts/bench/probes.test.mts
 *
 * runProbes (scripts/bench/probes.mts) with the two tools replaced by stub
 * children (scripts/bench/fixtures/probes/stub-*.mjs), so no test reaches a
 * network. Pinned (2026-09-23 bench fixes):
 *   - a tool that exits 2 could not read: probes_status 'tool_failed', and the
 *     summary line says UNREAD plainly (the morning's probes.json recorded 31
 *     exit-2 runs as "the tool failed" and nothing else);
 *   - a report JSON from an exit-1 run is copied as verdict counts by class;
 *   - ONE crowd run covers every spend (--spends), one row per spend;
 *   - the RPC URL is never on a child's argv (it travels in the environment);
 *   - a failed --since-slot gate (exit 1, every probe PASS) is copied into
 *     results[].since_slot, named in p01_verify and leads the summary line; a
 *     gate asked for but not reported is 'unread'.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { minIntervalMsForPlan, probesSummaryLine, runProbes, type ProbeSpend, type RunChildFn } from './probes.mts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUBS = path.join(HERE, 'fixtures', 'probes');
const REPO = path.resolve(HERE, '..', '..');
const SECRET_URL = 'https://devnet.example-rpc.invalid/?api-key=NOTAREALKEY0123';

const spends: ProbeSpend[] = [
  { flow: 'withdrawal', run: 'warmup', counted: false, sig: 'SIGWARMUP' },
  { flow: 'withdrawal', run: '1', counted: true, sig: 'SIGONE' },
  { flow: 'withdrawal', run: '2', counted: true, sig: 'SIGTWO' },
];

function harness(extraEnv: Record<string, string> = {}) {
  const calls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv; log: string }> = [];
  const runChild: RunChildFn = async (cmd, args, o) => {
    calls.push({ cmd, args, env: o.env, log: o.log });
    const tool = args[0];
    const stub = tool.endsWith('p01-verify.mjs') ? 'stub-verify.mjs' : tool.endsWith('p01-crowd.mjs') ? 'stub-crowd.mjs' : null;
    assert.ok(stub, `unexpected child ${tool}`);
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [path.join(STUBS, stub), ...args.slice(1)], { encoding: 'utf8', env: o.env });
    const out = `${r.stdout}${r.stderr}`;
    writeFileSync(o.log, out);
    return { code: r.status, out, ms: Date.now() - t0 };
  };
  const dir = mkdtempSync(path.join(os.tmpdir(), 'probes-test-'));
  const rawDir = path.join(dir, 'raw');
  const env = { ...process.env, P01_TEST_RPC: SECRET_URL, ...extraEnv };
  const go = (over: Partial<Parameters<typeof runProbes>[0]> = {}) =>
    runProbes({
      spends,
      poolPda: '6NUS4E5PhQLxnYca6mCVGs3HcwXcgF1qEZtzm392jrBS',
      sinceSlot: 502772008,
      walletPubkey: 'Wa11etPubkey1111111111111111111111111111111',
      walletFingerprint: 'Wa11…1111',
      rpcEnvVar: 'P01_TEST_RPC',
      env,
      rpcPlan: 'Helius Free (the app\'s public key)',
      rawDir,
      repoRoot: REPO,
      runChild,
      ...over,
    });
  return { calls, go, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('exit 2 from p01-verify: tool_failed, and UNREAD in the summary line', async () => {
  const h = harness({ STUB_VERIFY_EXITS: JSON.stringify({ SIGONE: 2 }) });
  try {
    const p = await h.go();
    assert.equal(p.probes_status, 'tool_failed');
    const one = p.results.find((r) => r.spend === 'SIGONE')!;
    assert.equal(one.p01_verify_exit, 2);
    assert.equal(one.p01_verify, 'UNREAD: the tool could not read');
    assert.deepEqual(one.verdicts_by_class, {});
    const line = probesSummaryLine(p);
    assert.match(line, /UNREAD/);
    assert.match(line, /1 of 3/);
  } finally {
    h.cleanup();
  }
});

test('exit 1 with a report: verdicts copied by class; the counters summed', async () => {
  const h = harness();
  try {
    const p = await h.go();
    const one = p.results.find((r) => r.spend === 'SIGONE')!;
    assert.equal(one.p01_verify_exit, 1);
    assert.equal(one.p01_verify, 'verdicts recorded (the funder probes are expected to name the measurement key)');
    assert.equal(one.report, 'raw/probe-verify-withdrawal-1.json');
    assert.deepEqual(one.verdicts_by_class, {
      proven: { PASS: 2 },
      unread: { INCONCLUSIVE: 1 },
      structural: { FAIL: 1 },
      open: { FAIL: 1 },
    });
    // A probe classed unread is a VERDICT, recorded above; the tools themselves read.
    assert.equal(p.probes_status, 'complete');
    // 3 verify reports x 40 calls + the crowd's 300.
    assert.equal(p.rpc.calls, 3 * 40 + 300);
    assert.equal(p.rpc.http429, 3 * 1 + 2);
    assert.equal(p.rpc.maxAttempt, 3);
    assert.doesNotMatch(probesSummaryLine(p), /UNREAD: /);
  } finally {
    h.cleanup();
  }
});

test('exit 1 with no report JSON: unread, not complete', async () => {
  const h = harness({ STUB_VERIFY_NO_REPORT: '1' });
  try {
    const p = await h.go();
    assert.equal(p.probes_status, 'unread');
    assert.ok(p.results.every((r) => r.report === null && r.verdicts_by_class === null));
    assert.match(probesSummaryLine(p), /UNREAD/);
  } finally {
    h.cleanup();
  }
});

test('every probe passed and the crowd measured: complete', async () => {
  const h = harness({ STUB_VERIFY_EXIT: '0' });
  try {
    const p = await h.go();
    assert.equal(p.probes_status, 'complete');
    assert.ok(p.results.every((r) => r.p01_verify === 'every probe passed'));
  } finally {
    h.cleanup();
  }
});

test('one crowd run for every spend: a crowd JSON with 3 spends gives 3 rows', async () => {
  const h = harness();
  try {
    const p = await h.go();
    const crowdRuns = h.calls.filter((c) => c.args[0].endsWith('p01-crowd.mjs'));
    assert.equal(crowdRuns.length, 1);
    assert.ok(crowdRuns[0].args.includes('--spends'));
    assert.ok(!crowdRuns[0].args.includes('--pool'));
    assert.equal(p.crowd?.exit, 0);
    assert.equal(p.crowd?.json, 'raw/probe-crowd.json');
    assert.deepEqual(p.crowd?.per_spend, [
      { sig: 'SIGWARMUP', k: 40, youngest_age_s: 40 },
      { sig: 'SIGONE', k: 41, youngest_age_s: 80 },
      { sig: 'SIGTWO', k: 42, youngest_age_s: 120 },
    ]);
    assert.equal(p.spends_probed, 3);
    assert.equal(p.spends_total, 3);
  } finally {
    h.cleanup();
  }
});

test('a crowd that exits 2 is tool_failed and UNREAD', async () => {
  const h = harness({ STUB_VERIFY_EXIT: '0', STUB_CROWD_EXIT: '2' });
  try {
    const p = await h.go();
    assert.equal(p.crowd?.exit, 2);
    assert.equal(p.probes_status, 'tool_failed');
    assert.match(probesSummaryLine(p), /UNREAD/);
  } finally {
    h.cleanup();
  }
});

test('no spend: the pool crowd only; no pool either: skipped', async () => {
  const h = harness();
  try {
    const p = await h.go({ spends: [] });
    const crowdRuns = h.calls.filter((c) => c.args[0].endsWith('p01-crowd.mjs'));
    assert.equal(crowdRuns.length, 1);
    assert.ok(crowdRuns[0].args.includes('--pool'));
    assert.equal(p.results.length, 0);
    const q = await h.go({ spends: [], poolPda: null });
    assert.equal(q.probes_status, 'skipped');
    assert.equal(q.crowd, null);
  } finally {
    h.cleanup();
  }
});

test('no argv contains "http"; the URL travels only in the named variable', async () => {
  const h = harness();
  try {
    await h.go();
    assert.ok(h.calls.length > 0);
    for (const c of h.calls) {
      for (const a of [c.cmd, ...c.args]) assert.doesNotMatch(a, /http/i, `argv carries a URL: ${a}`);
      assert.ok(c.args.includes('--rpc-env') && c.args[c.args.indexOf('--rpc-env') + 1] === 'P01_TEST_RPC');
      assert.equal(c.env?.P01_TEST_RPC, SECRET_URL);
    }
    const v = h.calls.find((c) => c.args.includes('SIGONE'))!;
    const at = (f: string) => v.args[v.args.indexOf(f) + 1];
    assert.equal(at('--wallet'), 'Wa11etPubkey1111111111111111111111111111111');
    assert.equal(at('--max-root-age'), '0');
    assert.equal(at('--since-slot'), '502772008');
    assert.equal(at('--min-interval-ms'), '150');
    assert.ok(at('--report-json').endsWith(path.join('raw', 'probe-verify-withdrawal-1.json')));
  } finally {
    h.cleanup();
  }
});

test('--since-slot is omitted when the start slot is unknown', async () => {
  const h = harness();
  try {
    await h.go({ sinceSlot: null, minIntervalMs: 333 });
    const v = h.calls.find((c) => c.args.includes('SIGONE'))!;
    assert.ok(!v.args.includes('--since-slot'));
    assert.equal(v.args[v.args.indexOf('--min-interval-ms') + 1], '333');
  } finally {
    h.cleanup();
  }
});

test('a failed --since-slot gate is recorded per spend and said in the summary line', async () => {
  // Every probe PASSES and p01-verify exits 1 because the gate failed: the spend
  // it read is not a v4 spend newer than the slot the run started at. Before this, that
  // exit 1 was recorded as an ordinary "verdicts recorded" with status complete,
  // which is the warning-next-to-a-green the gate exists to stop.
  const h = harness({ STUB_VERIFY_GATE: 'fail' });
  try {
    const p = await h.go();
    assert.equal(p.results.length, 3);
    for (const r of p.results) {
      assert.equal(r.p01_verify_exit, 1);
      assert.deepEqual(r.since_slot, { slot: 502772008, newer: 0, total: 1, passed: false });
      assert.match(r.p01_verify, /--since-slot gate FAILED/);
      assert.deepEqual(r.verdicts_by_class, { proven: { PASS: 2 } });
    }
    const line = probesSummaryLine(p);
    assert.match(line, /SINCE-SLOT GATE FAILED on 3 of 3 spend\(s\)/);
    assert.match(line, /502772008/);
  } finally {
    h.cleanup();
  }
});

test('a passed --since-slot gate is copied too, and the summary says nothing failed', async () => {
  const h = harness();
  try {
    const p = await h.go();
    for (const r of p.results) assert.deepEqual(r.since_slot, { slot: 502772008, newer: 1, total: 1, passed: true });
    assert.equal(p.probes_status, 'complete');
    assert.doesNotMatch(probesSummaryLine(p), /GATE FAILED/);
    assert.match(probesSummaryLine(p), /since-slot 502772008 passed on 3 of 3/);
  } finally {
    h.cleanup();
  }
});

test('a gate asked for but not reported is unread, not complete', async () => {
  const h = harness({ STUB_VERIFY_GATE: 'omit' });
  try {
    const p = await h.go();
    assert.ok(p.results.every((r) => r.since_slot === null));
    assert.equal(p.probes_status, 'unread');
    assert.match(probesSummaryLine(p), /UNREAD: 3 p01-verify report\(s\) carry no --since-slot result/);
  } finally {
    h.cleanup();
  }
});

test('no --since-slot asked: since_slot is null and nothing is said about it', async () => {
  const h = harness();
  try {
    const p = await h.go({ sinceSlot: null });
    assert.ok(p.results.every((r) => r.since_slot === null));
    assert.equal(p.probes_status, 'complete');
    assert.doesNotMatch(probesSummaryLine(p), /since-slot/i);
  } finally {
    h.cleanup();
  }
});

test('minIntervalMsForPlan: 150 on Helius Free, 250 when unknown', () => {
  assert.equal(minIntervalMsForPlan("Helius Free (the app's public key)"), 150);
  assert.equal(minIntervalMsForPlan('helius free'), 150);
  assert.equal(minIntervalMsForPlan(null), 250);
  assert.equal(minIntervalMsForPlan('some paid plan'), 250);
});
