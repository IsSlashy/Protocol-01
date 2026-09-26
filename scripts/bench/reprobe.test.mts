/**
 * node --import tsx --test scripts/bench/reprobe.test.mts
 *
 * reprobe.mts re-runs the post-run probes of a PUBLISHED run directory into a
 * new reprobe-<ts>/ directory, read-only on the source. Pinned:
 *   - everything it writes is under <out root>/<run date>/reprobe-<ts>/;
 *   - every file of the source directory is byte-identical afterwards (sha256);
 *   - --dry-run lists the plan and makes no network call (fetch, the devnet
 *     check and the child runner all throw if touched) and writes nothing;
 *   - an output directory inside the source directory is refused;
 *   - a key whose fingerprint is not the run's measurement key is refused.
 * The source run is a fixture (scripts/bench/fixtures/probes/run-*), copied to
 * a temp directory with the fingerprint of a key generated for the test.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Keypair } from '@solana/web3.js';

import { reprobe } from './reprobe.mts';
import type { RunChildFn } from './probes.mts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'fixtures', 'probes', 'run-20260923T042841Z');
const STUBS = path.join(HERE, 'fixtures', 'probes');
const REPO = path.resolve(HERE, '..', '..');
const RPC_VAR = 'P01_REPROBE_TEST_RPC';

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out.sort();
}
const hashes = (dir: string) =>
  Object.fromEntries(walk(dir).map((f) => [path.relative(dir, f), createHash('sha256').update(readFileSync(f)).digest('hex')]));

function world(opts: { fingerprintMatches?: boolean } = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'reprobe-test-'));
  const kp = Keypair.generate();
  const pub = kp.publicKey.toBase58();
  const keyFile = path.join(tmp, 'bench-key.json');
  writeFileSync(keyFile, JSON.stringify(Array.from(kp.secretKey)));
  const source = path.join(tmp, 'published', 'docs', 'bench', '2026-09-23', 'run-20260923T042841Z');
  cpSync(FIXTURE, source, { recursive: true });
  const m = JSON.parse(readFileSync(path.join(source, 'manifest.json'), 'utf8'));
  m.live.key = opts.fingerprintMatches === false ? 'XXXX…YYYY' : `${pub.slice(0, 4)}…${pub.slice(-4)}`;
  writeFileSync(path.join(source, 'manifest.json'), JSON.stringify(m, null, 2));
  const outRoot = path.join(tmp, 'bench-worktree', 'docs', 'bench');
  return { tmp, keyFile, pub, source, outRoot, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

const stubRunChild: RunChildFn = async (_cmd, args, o) => {
  const stub = args[0].endsWith('p01-verify.mjs') ? 'stub-verify.mjs' : 'stub-crowd.mjs';
  const r = spawnSync(process.execPath, [path.join(STUBS, stub), ...args.slice(1)], { encoding: 'utf8', env: o.env });
  const out = `${r.stdout}${r.stderr}`;
  writeFileSync(o.log, out);
  return { code: r.status, out, ms: 1 };
};

test('writes only under reprobe-<ts>/ and leaves the source byte-identical', async () => {
  const w = world();
  process.env[RPC_VAR] = 'https://devnet.example-rpc.invalid/?api-key=NOTAREALKEY0123';
  try {
    const before = hashes(w.source);
    const tmpBefore = walk(w.tmp);
    let devnetChecked = 0;
    const r = await reprobe(
      { run: w.source, key: w.keyFile, cluster: 'devnet', rpcEnv: RPC_VAR, rpcPlan: "Helius Free (the app's public key)", outRoot: w.outRoot, dryRun: false, repoRoot: REPO },
      { runChild: stubRunChild, assertDevnet: async () => { devnetChecked += 1; }, now: () => new Date('2026-09-23T10:11:12Z'), toolCommit: () => 'f'.repeat(40), log: () => {} },
    );
    assert.equal(devnetChecked, 1);
    assert.deepEqual(hashes(w.source), before, 'the source run directory changed');
    const outDir = path.join(w.outRoot, '2026-09-23', 'reprobe-20260923T101112Z');
    assert.equal(r.outDir, outDir);
    const created = walk(w.tmp).filter((f) => !tmpBefore.includes(f));
    assert.ok(created.length > 0);
    for (const f of created) {
      assert.ok(!path.relative(outDir, f).startsWith('..'), `written outside the reprobe directory: ${f}`);
    }
    const rep = JSON.parse(readFileSync(path.join(outDir, 'REPROBE.json'), 'utf8'));
    assert.equal(rep.source_run, 'run-20260923T042841Z');
    assert.equal(rep.source_manifest_commit, '0000000000000000000000000000000000000001');
    assert.equal(rep.tool_commit, 'f'.repeat(40));
    assert.equal(rep.spends, 3);
    const probes = JSON.parse(readFileSync(path.join(outDir, 'probes.json'), 'utf8'));
    assert.equal(probes.since_slot, 502772008);
    assert.equal(probes.spends_probed, 3);
    assert.deepEqual(probes.results.map((x: { run: string; counted: boolean }) => [x.run, x.counted]), [['warmup', false], ['1', true], ['2', true]]);
    // Nothing written carries the RPC URL.
    for (const f of created) assert.doesNotMatch(readFileSync(f, 'utf8'), /NOTAREALKEY0123/, f);
  } finally {
    delete process.env[RPC_VAR];
    w.cleanup();
  }
});

test('--dry-run lists the plan, makes no network call and writes nothing', async () => {
  const w = world();
  process.env[RPC_VAR] = 'https://devnet.example-rpc.invalid/?api-key=NOTAREALKEY0123';
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('network call in a dry run');
  }) as typeof fetch;
  try {
    const before = walk(w.tmp);
    const lines: string[] = [];
    const r = await reprobe(
      { run: w.source, key: w.keyFile, cluster: 'devnet', rpcEnv: RPC_VAR, rpcPlan: null, outRoot: w.outRoot, dryRun: true, repoRoot: REPO },
      {
        runChild: async () => { throw new Error('child in a dry run'); },
        assertDevnet: async () => { throw new Error('devnet check in a dry run'); },
        now: () => new Date('2026-09-23T10:11:12Z'),
        toolCommit: () => 'f'.repeat(40),
        log: (s) => lines.push(s),
      },
    );
    assert.equal(r.dryRun, true);
    assert.equal(r.spends.length, 3);
    assert.deepEqual(walk(w.tmp), before, 'a dry run wrote a file');
    const text = lines.join('\n');
    assert.match(text, /3 spend\(s\)/);
    assert.match(text, /reprobe-20260923T101112Z/);
    assert.match(text, /--min-interval-ms 250/);
    assert.doesNotMatch(text, /NOTAREALKEY0123|example-rpc\.invalid\/\?/);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env[RPC_VAR];
    w.cleanup();
  }
});

test('an output root inside the source directory is refused', async () => {
  const w = world();
  process.env[RPC_VAR] = 'https://devnet.example-rpc.invalid/';
  try {
    await assert.rejects(
      reprobe(
        { run: w.source, key: w.keyFile, cluster: 'devnet', rpcEnv: RPC_VAR, rpcPlan: null, outRoot: path.join(w.source, 'x'), dryRun: true, repoRoot: REPO },
        { now: () => new Date('2026-09-23T10:11:12Z'), toolCommit: () => 'x', log: () => {} },
      ),
      /inside the source run directory/,
    );
  } finally {
    delete process.env[RPC_VAR];
    w.cleanup();
  }
});

test("a key that is not the run's measurement key is refused", async () => {
  const w = world({ fingerprintMatches: false });
  process.env[RPC_VAR] = 'https://devnet.example-rpc.invalid/';
  try {
    await assert.rejects(
      reprobe(
        { run: w.source, key: w.keyFile, cluster: 'devnet', rpcEnv: RPC_VAR, rpcPlan: null, outRoot: w.outRoot, dryRun: true, repoRoot: REPO },
        { now: () => new Date('2026-09-23T10:11:12Z'), toolCommit: () => 'x', log: () => {} },
      ),
      /not the measurement key of run-20260923T042841Z/,
    );
  } finally {
    delete process.env[RPC_VAR];
    w.cleanup();
  }
});

test('a spend missing from signatures.txt is refused', async () => {
  const w = world();
  process.env[RPC_VAR] = 'https://devnet.example-rpc.invalid/';
  try {
    writeFileSync(path.join(w.source, 'signatures.txt'), 'withdrawal run 1: FixtureSpendOne11111111111111111111111111111111111111111111111111111111111111111111\n');
    await assert.rejects(
      reprobe(
        { run: w.source, key: w.keyFile, cluster: 'devnet', rpcEnv: RPC_VAR, rpcPlan: null, outRoot: w.outRoot, dryRun: true, repoRoot: REPO },
        { now: () => new Date('2026-09-23T10:11:12Z'), toolCommit: () => 'x', log: () => {} },
      ),
      /not in signatures\.txt/,
    );
  } finally {
    delete process.env[RPC_VAR];
    w.cleanup();
  }
});
