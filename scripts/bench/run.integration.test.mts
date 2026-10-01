/**
 * NODE24 --import tsx --test --test-concurrency=4 scripts/bench/run.integration.test.mts
 *
 * run.mts end to end against local stubs (fixtures/runner/stubs.mts): a
 * JSON-RPC server that answers like devnet for the read methods, an API server
 * for the purchase preflight's two GETs, a throwaway keypair in a temp
 * directory, and --out / --private-dir in temp directories (so the docs/bench
 * rules do not apply). Nothing reaches the network.
 *
 * Why (2026-09-23): the subscription smoke run started with 1.059 SOL and no
 * balance check; the purchase harness withdrew a note to the production till
 * three times while the deployment's GET already said `exchange: false`. The
 * checks that stop both must run in run.mts before any flow, and must refuse
 * with nothing sent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startRpcStub, startApiStub, tempKeypair } from './fixtures/runner/stubs.mts';
import { classifyFailure, procdumpCommand } from './guards.mts';
import { childNodeOptions } from './summary.mts';
// Through the namespace so each new test goes red on its own while an export is missing.
import * as SUM from './summary.mts';
import { observerImportOption } from './net.mts';
import { FLOWS } from './flows/markers.mts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const RUN = path.join(HERE, 'run.mts');
const NODE24 = 'C:/Users/Slashy/AppData/Local/npm-cache/_npx/387698761821791d/node_modules/node/bin/node.exe';
const NODE = existsSync(NODE24) ? NODE24 : process.execPath;
const RPC_ENV = 'P01_RUNNER_TEST_RPC';
const SENDS = ['sendTransaction', 'sendRawTransaction', 'requestAirdrop', 'simulateTransaction'];

function tmp(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** The environment of a run.mts child: no live arm flag, no live RPC, the stub URL in RPC_ENV. */
function childEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' };
  for (const k of Object.keys(env)) {
    if (/^P01_(LIVE|BENCH|PROBE|NET_OBS|OBS429|FUNDER|RELAY|BASE)/.test(k)) delete env[k];
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/** Spawn run.mts (async: the stubs answer from this process's event loop). */
function runBench(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 240_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(NODE, ['--import', 'tsx', RUN, ...args], { cwd: ROOT, env, windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

function dirs() {
  const out = tmp('styx-bench-runner-out-');
  const priv = tmp('styx-bench-runner-private-');
  return { out, priv, cleanup: () => { rmSync(out, { recursive: true, force: true }); rmSync(priv, { recursive: true, force: true }); } };
}

test('(a) live subscription, N 30, 1.059014 SOL: REFUSED before any flow, naming 32.000 and largest N 0; nothing sent', { timeout: 300_000 }, async () => {
  const rpc = await startRpcStub({ balance: 1_059_014_000 });
  const key = tempKeypair();
  const d = dirs();
  try {
    const r = await runBench([
      '--only', 'subscription', '--n', '30', '--cluster', 'devnet', '--key', key.file, '--rpc-env', RPC_ENV,
      '--out', d.out, '--private-dir', d.priv,
    ], childEnv({ [RPC_ENV]: rpc.url }));
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /REFUSED/, r.out);
    assert.match(r.out, /32\.000/, r.out);
    assert.match(r.out, /largest N 0/, r.out);
    assert.doesNotMatch(r.out, /\[subscription\] vitest run/, 'the flow must not start');
    assert.ok(rpc.received.includes('getBalance'), `the balance was read: ${rpc.received.join(',')}`);
    for (const m of SENDS) assert.ok(!rpc.received.includes(m), `${m} received: ${rpc.received.join(',')}`);
  } finally {
    await rpc.close();
    rmSync(key.dir, { recursive: true, force: true });
    d.cleanup();
  }
});

test('(b) dry purchase against a deployment that says exchange: false: "purchase would be REFUSED" naming the exchange; only GETs', { timeout: 300_000 }, async () => {
  const api = await startApiStub({ exchange: false });
  const d = dirs();
  try {
    const r = await runBench(['--only', 'purchase', '--dry-run', '--api-base', api.url, '--out', d.out, '--private-dir', d.priv], childEnv());
    // The preflight's own line, not the live-gate line 'Live flows purchase would be REFUSED:'.
    const line = r.out.split(/\r?\n/).find((l) => /^\s*purchase would be REFUSED: /.test(l)) ?? '';
    assert.ok(line, r.out);
    assert.match(line, /exchange/, line);
    assert.ok(api.received.includes('GET /api/claim-for-payment'), api.received.join(','));
    assert.ok(api.received.includes('GET /api/issue-note'), api.received.join(','));
    assert.ok(!api.received.some((x) => !x.startsWith('GET ')), `only GETs: ${api.received.join(',')}`);
  } finally {
    await api.close();
    d.cleanup();
  }
});

test('(c) live purchase against a deployment that says exchange: false: exit 2 before any flow, no POST, nothing sent', { timeout: 300_000 }, async () => {
  const rpc = await startRpcStub({ balance: 100_000_000_000 });
  const api = await startApiStub({ exchange: false });
  const key = tempKeypair();
  const d = dirs();
  try {
    const r = await runBench([
      '--only', 'purchase', '--n', '30', '--cluster', 'devnet', '--key', key.file, '--rpc-env', RPC_ENV,
      '--api-base', api.url, '--out', d.out, '--private-dir', d.priv,
    ], childEnv({ [RPC_ENV]: rpc.url }));
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /REFUSED/, r.out);
    assert.match(r.out, /exchange/, r.out);
    assert.doesNotMatch(r.out, /\[purchase\] vitest run/, 'the flow must not start');
    assert.ok(!api.received.some((x) => !x.startsWith('GET ')), `only GETs: ${api.received.join(',')}`);
    for (const m of SENDS) assert.ok(!rpc.received.includes(m), `${m} received: ${rpc.received.join(',')}`);
    const manifest = JSON.parse(readFileSync(path.join(d.out, 'manifest.json'), 'utf8'));
    assert.match(String(manifest.refused), /exchange/, 'the refusal is recorded in the manifest');
  } finally {
    await Promise.all([rpc.close(), api.close()]);
    rmSync(key.dir, { recursive: true, force: true });
    d.cleanup();
  }
});

test('(d) a child that exits 0xC0000005 reports status 3221225477, which classifyFailure classes native_crash', { skip: process.platform !== 'win32' }, () => {
  const r = spawnSync(NODE, ['-e', 'process.exit(-1073741819)'], { windowsHide: true });
  assert.equal(r.status, 3221225477);
  assert.deepEqual(classifyFailure(r.status, ''), { failure_class: 'native_crash', exit_hex: '0xC0000005' });
  // run.mts classifies every product sample from the child's exit code and its raw log.
  const src = readFileSync(RUN, 'utf8');
  assert.match(src, /classifyFailure\(r\.code, r\.out\)/);
});

test('(e) main(): machine health, purchase, balance and armed-graph checks come before the flow loop, in that order', () => {
  const src = readFileSync(RUN, 'utf8');
  const main = src.slice(src.indexOf('async function main()'));
  assert.ok(main.length < src.length, 'main() found');
  const at = (s: string) => {
    const i = main.indexOf(s);
    assert.ok(i >= 0, `${s} is called in main()`);
    return i;
  };
  const loop = at('for (const f of ONLY)');
  const order = ['machineHealthVerdict(', 'assertDevnetEndpoint(', 'purchasePreflight(', 'balanceRefusal(', 'armedGraphRefusal('].map(at);
  for (const i of order) assert.ok(i < loop, 'before the flow loop');
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'in the order health, devnet, purchase, balance, armed graph');
});

test('(f) without --capture-dumps the armed product command is the one run.mts built before (procdump off)', { timeout: 300_000 }, async () => {
  const d = dirs();
  try {
    const r = await runBench(['--only', 'deposit', '--dry-run', '--out', d.out, '--private-dir', d.priv], childEnv());
    const line = r.out.split(/\r?\n/).find((l) => l.includes('armed command (argv): ')) ?? '';
    assert.ok(line, r.out);
    const argv = JSON.parse(line.slice(line.indexOf('armed command (argv): ') + 'armed command (argv): '.length)) as string[];
    // Today's expression in flowProduct(): node, vitest.mjs, run, --config, the bench config, the test file, -t name.
    const req = createRequire(path.join(ROOT, 'apps/web/package.json'));
    const vitestCli = path.join(path.dirname(req.resolve('vitest/package.json')), 'vitest.mjs');
    const config = path.join(HERE, 'flows/vitest.bench.config.mts');
    const def = FLOWS.deposit;
    // process.execPath in the child is the resolved spelling of the node binary it was started with.
    assert.deepEqual(argv, [path.resolve(NODE), vitestCli, 'run', '--config', config, def.testFile, ...(def.testName ? ['-t', def.testName] : [])]);
    assert.doesNotMatch(r.out, /procdump/i);
  } finally {
    d.cleanup();
  }
});

/** PATH without any directory that holds procdump, so --capture-dumps cannot find it. */
function pathWithoutProcdump(): string {
  const names = process.platform === 'win32' ? ['procdump.exe', 'procdump64.exe'] : ['procdump'];
  return (process.env.PATH ?? '').split(path.delimiter).filter((p) => !names.some((n) => existsSync(path.join(p, n)))).join(path.delimiter);
}

test('(f2) --capture-dumps with no procdump: a live run exits 2 before any network call; a dry run prints the refusal', { timeout: 300_000 }, async () => {
  const rpc = await startRpcStub({ balance: 100_000_000_000 });
  const key = tempKeypair();
  const d = dirs();
  const d2 = dirs();
  try {
    const env = childEnv({ [RPC_ENV]: rpc.url, PATH: pathWithoutProcdump(), Path: undefined });
    const live = await runBench([
      '--only', 'deposit', '--n', '30', '--cluster', 'devnet', '--key', key.file, '--rpc-env', RPC_ENV,
      '--capture-dumps', '--out', d.out, '--private-dir', d.priv,
    ], env);
    assert.equal(live.code, 2, live.out);
    assert.match(live.out, /REFUSED[\s\S]*procdump not found/, live.out);
    assert.deepEqual(rpc.received, [], 'no RPC call at all');
    const dry = await runBench(['--only', 'deposit', '--dry-run', '--capture-dumps', '--out', d2.out, '--private-dir', d2.priv], env);
    assert.match(dry.out, /--capture-dumps would be REFUSED: procdump not found/, dry.out);
  } finally {
    await rpc.close();
    rmSync(key.dir, { recursive: true, force: true });
    d.cleanup();
    d2.cleanup();
  }
});

test('(f3) --dump-dir and --private-dir inside the repository are refused before anything runs', { timeout: 120_000 }, async () => {
  const d = dirs();
  try {
    const dump = await runBench(['--only', 'deposit', '--dry-run', '--capture-dumps', '--dump-dir', path.join(ROOT, 'tmp', 'dumps-test'), '--out', d.out, '--private-dir', d.priv], childEnv());
    assert.equal(dump.code, 2, dump.out);
    assert.match(dump.out, /REFUSED[\s\S]*--dump-dir/, dump.out);
    const priv = await runBench(['--only', 'deposit', '--dry-run', '--out', d.out, '--private-dir', path.join(ROOT, 'tmp', 'private-test')], childEnv());
    assert.equal(priv.code, 2, priv.out);
    assert.match(priv.out, /REFUSED[\s\S]*--private-dir/, priv.out);
    assert.ok(!existsSync(path.join(ROOT, 'tmp', 'private-test')), 'nothing created inside the repository');
  } finally {
    d.cleanup();
  }
});

test('(j) an RPC error that echoes the URL never prints the api key', { timeout: 300_000 }, async () => {
  const rpc = await startRpcStub({ balance: 0, echoUrlWith500: true });
  const key = tempKeypair();
  const d = dirs();
  const secret = 'runner-test-secret-0123456789abcdef';
  try {
    const r = await runBench([
      '--only', 'deposit', '--n', '30', '--cluster', 'devnet', '--key', key.file, '--rpc-env', RPC_ENV,
      '--out', d.out, '--private-dir', d.priv,
    ], childEnv({ [RPC_ENV]: `${rpc.url}/?api-key=${secret}` }));
    assert.notEqual(r.code, 0, r.out);
    assert.ok(rpc.received.includes('getGenesisHash'), `the endpoint was asked: ${rpc.received.join(',')}`);
    assert.ok(!r.out.includes(secret), r.out);
    for (const m of SENDS) assert.ok(!rpc.received.includes(m), `${m} received: ${rpc.received.join(',')}`);
  } finally {
    await rpc.close();
    rmSync(key.dir, { recursive: true, force: true });
    d.cleanup();
  }
});

test('(i) the Node report flags run.mts puts in a product child\'s NODE_OPTIONS are accepted by this Node', () => {
  // The list is built by summary.mts liveChildOptionList (pinned exactly in
  // summary.test.mts (i2)); run.mts must use it, and Node must accept all of it.
  // Before 2026-09-26 this test only looked for the four strings anywhere in
  // run.mts, and a comment kept '--report-exclude-env' there after it was
  // removed from the child's options (verifier mutation A9).
  const dir = tmp('styx-bench-runner-reports-');
  try {
    const opts = childNodeOptions(undefined, SUM.liveChildOptionList({ observerImport: observerImportOption(ROOT), product: true, reportDir: dir }));
    const r = spawnSync(NODE, ['-e', 'const p = process.report; console.log(JSON.stringify([p.reportOnFatalError, p.reportOnUncaughtException, p.excludeEnv, p.directory]))'], {
      env: { ...childEnv(), NODE_OPTIONS: opts },
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.trim()), [true, true, true, dir.split(path.sep).join('/')], opts);
    const src = readFileSync(RUN, 'utf8');
    const fn = src.slice(src.indexOf('function liveNodeOptions('));
    assert.ok(fn.length < src.length, 'liveNodeOptions found');
    const body = fn.slice(0, fn.search(/\r?\n\}/) + 3);
    assert.match(body, /return childNodeOptions\(process\.env\.NODE_OPTIONS, liveChildOptionList\(\{ observerImport: observerImportOption\(ROOT\), product, reportDir: NODE_REPORT_DIR \}\)\);/, body);
    assert.doesNotMatch(body, /add\.push|'--report-/, 'no option list of its own in run.mts');
    // The product child's environment takes it with product = true.
    const flow = src.slice(src.indexOf('async function flowProduct('), src.indexOf('// ------------------------------------------------------------------ post-run probes'));
    assert.match(flow, /NODE_OPTIONS: liveNodeOptions\(true\),/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('(k) --capture-dumps: a procdump wrapper that exits 0 while its harness exits 1 is not a counted sample', () => {
  const dir = tmp('styx-bench-runner-procdump-');
  try {
    // A stand-in for procdump: runs the command after its own options, passes the
    // output through, and exits 0 whatever the child did (the case the verifier
    // could not rule out; procdump is not installed on this machine).
    const fake = path.join(dir, 'fake-procdump.mjs');
    writeFileSync(fake, [
      "import { spawnSync } from 'node:child_process';",
      'const a = process.argv.slice(2);',
      "const i = a.indexOf('-x');",
      "const r = spawnSync(a[i + 2], a.slice(i + 3), { stdio: 'inherit' });",
      'console.log(`[fake procdump] child exited ${r.status}`);',
      'process.exit(0);',
    ].join('\n'));
    const harness = (passed: boolean) => {
      const f = path.join(dir, passed ? 'passes.mjs' : 'fails.mjs');
      writeFileSync(f, [
        passed ? "console.log(' Test Files  1 passed (1)');" : "console.log(' Test Files  1 failed (1)');",
        passed ? "console.log('      Tests  1 passed (1)');" : "console.log('      Tests  1 failed (1)');",
        `process.exit(${passed ? 0 : 1});`,
      ].join('\n'));
      return f;
    };
    const run = (passed: boolean) => {
      const w = procdumpCommand({ enabled: true, procdumpPath: fake, dumpDir: path.join(dir, 'dumps'), cmd: NODE, args: [harness(passed)] });
      if ('refused' in w) throw new Error(w.refused);
      // procdumpPath is a script here, so node runs it; the argv after it is the real one.
      return spawnSync(NODE, [w.cmd, ...w.args], { encoding: 'utf8', windowsHide: true });
    };
    const bad = run(false);
    assert.equal(bad.status, 0, 'the wrapper hides the harness exit code');
    assert.match(bad.stdout, /child exited 1/);
    const markersOk = true; // the harness printed its start and stop markers, then failed an assertion
    assert.equal(markersOk && bad.status === 0, true, 'the old rule (s.ok && r.code === 0) would count it');
    assert.equal(SUM.productSampleOk({ markersOk, exitCode: bad.status, captureDumps: true, log: bad.stdout }), false);
    assert.equal(classifyFailure(bad.status, bad.stdout).failure_class, 'test_failed');
    const good = run(true);
    assert.equal(SUM.productSampleOk({ markersOk, exitCode: good.status, captureDumps: true, log: good.stdout }), true, 'a passing harness still counts');
    // run.mts decides every product sample with it.
    const src = readFileSync(RUN, 'utf8');
    assert.match(src, /const ok = productSampleOk\(\{ markersOk: s\.ok, exitCode: r\.code, captureDumps: CAPTURE_DUMPS, log: r\.out \}\);/);
    assert.doesNotMatch(src, /const ok = s\.ok && r\.code === 0;/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('(l) the tree rule does not fail open: run.mts reads git status itself and adds the unreadable-tree reason', () => {
  const src = readFileSync(RUN, 'utf8');
  const fn = src.slice(src.indexOf('function extraFor('));
  const body = fn.slice(0, fn.search(/\r?\n\}/) + 3);
  assert.match(body, /return runnerExtraReasons\(\{/, body);
  assert.match(body, /tree: \{ commit: treeCommit, statusReadable: treeStatusReadable \}/, body);
  const main = src.slice(src.indexOf('async function main()'));
  assert.match(main, /treeCommit = /);
  assert.match(main, /const treeRead = readTrackedModified\(ROOT\);/);
  assert.match(main, /treeStatusReadable = treeRead\.ok;/);
});

/** The index file git reads for this worktree, and its sha256 ('' when absent). */
function realIndex(): { file: string; sha: string } {
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  const file = (r.stdout ?? '').trim();
  const sha = file && existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : '';
  return { file, sha };
}

test('(l2) git status fails while rev-parse answers (a corrupt index): manifest.tree_check.git_status_ok is false', { timeout: 300_000 }, async () => {
  // A corrupt index, the case the rule names: git status exits 128 with no
  // spawn error, git rev-parse HEAD still answers. GIT_INDEX_FILE points git at
  // a throwaway corrupt file, so the worktree's own index is never read or written.
  const d = dirs();
  const gitTmp = tmp('styx-bench-runner-git-');
  const badIndex = path.join(gitTmp, 'corrupt-index');
  writeFileSync(badIndex, 'not an index');
  const env = childEnv({ GIT_INDEX_FILE: badIndex });
  const before = realIndex();
  try {
    const st = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT, env, encoding: 'utf8', windowsHide: true });
    assert.ok(!st.error, 'git itself starts');
    assert.notEqual(st.status, 0, `precondition: git status must fail with the corrupt index: ${st.stderr}`);
    const rp = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, env, encoding: 'utf8', windowsHide: true });
    assert.equal(rp.status, 0, `precondition: rev-parse must still answer: ${rp.stderr}`);
    const r = await runBench(['--only', 'deposit', '--dry-run', '--out', d.out, '--private-dir', d.priv], env);
    const manifest = JSON.parse(readFileSync(path.join(d.out, 'manifest.json'), 'utf8'));
    assert.equal(manifest.tree_check?.commit_read, true, `rev-parse answered, so the commit is read: ${r.out}`);
    assert.equal(manifest.tree_check?.git_status_ok, false, `git status exited ${st.status}: the tree must count as unreadable: ${r.out}`);
  } finally {
    d.cleanup();
    rmSync(gitTmp, { recursive: true, force: true });
    const after = realIndex();
    assert.equal(after.sha, before.sha, `the worktree index ${before.file} is unchanged`);
  }
});

test('(l3) the verdict applies the new reasons: publishability() passes extraFor(flow), verdict() forwards the flow, flowProduct passes its failures', () => {
  const src = readFileSync(RUN, 'utf8');
  const body = (start: string): string => {
    const fn = src.slice(src.indexOf(start));
    return fn.slice(0, fn.search(/\r?\n\}/) + 3);
  };
  const pub = body('function publishability(');
  assert.match(pub, /publishabilityReasons\(\{[\s\S]*\bextra: flow \? extraFor\(flow\) : \[\],[\s\S]*\}\);/, pub);
  assert.match(pub, /publishable: why\.length === 0, why_not: why/, pub);
  const ver = body('function verdict(');
  assert.match(ver, /const v = publishability\(n, busy, isLive, flow, more\);/, ver);
  const prod = body('async function flowProduct(');
  assert.match(prod, /\.\.\.verdict\(id, good\.length, busy, true, \{ failed, stoppedEarly: stoppedEarly\?\.reason \?\? null \}\),/, prod);
});

test('(l4) extraFor passes every rule through: its whole body is pinned, and main() sets machineInventoryFailed from the inventory', () => {
  // Why (2026-09-26 verifier, w2-runner): with only the call and the tree:
  // argument pinned, `measured = false && isMeasured(flow)`, `closure: undefined`
  // and `machineInventoryFailed: false` each passed the whole suite, so a run
  // could be marked publishable without the closure and machine-inventory rules.
  const src = readFileSync(RUN, 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf('function extraFor(');
  assert.ok(start >= 0, 'run.mts defines extraFor');
  const fn = src.slice(start);
  const body = fn.slice(0, fn.indexOf('\n}') + 2);
  const pinned = [
    'function extraFor(flow: string): string[] {',
    '  const measured = isMeasured(flow);',
    '  const c = measured ? closures[flow] : undefined;',
    '  return runnerExtraReasons({',
    '    machineInventoryFailed,',
    '    measured,',
    '    closure: c ? { modified_on_path: c.modified_on_path, changed: [...c.changed], error: c.error } : undefined,',
    '    tree: { commit: treeCommit, statusReadable: treeStatusReadable },',
    '  });',
    '}',
  ].join('\n');
  assert.equal(body, pinned);
  // extraFor is the only caller of runnerExtraReasons, and it is defined once.
  assert.equal(src.split('function extraFor(').length, 2, 'one extraFor');
  assert.equal(src.split('runnerExtraReasons(').length, 2, 'runnerExtraReasons is called from extraFor only');
  // The flag it forwards is set from the inventory in main(), and nowhere else.
  const main = src.slice(src.indexOf('async function main()'));
  assert.match(main, /\n  machineInventoryFailed = typeof \(environment\.machine as \{ error\?: unknown \} \| undefined\)\?\.error === 'string';\n/);
  assert.equal(src.split(/\n[ \t]*machineInventoryFailed = /).length, 2, 'machineInventoryFailed is assigned once after its declaration, in main()');
  assert.match(src, /\nlet machineInventoryFailed = false;\n/);
});

test('(m) manifest.capture says what each capture covers: Node reports on every armed product child, procdump only with --capture-dumps and on product children', { timeout: 300_000 }, async () => {
  const d = dirs();
  const d2 = dirs();
  try {
    const r = await runBench(['--only', 'deposit', '--dry-run', '--out', d.out, '--private-dir', d.priv], childEnv());
    const manifest = JSON.parse(readFileSync(path.join(d.out, 'manifest.json'), 'utf8'));
    assert.equal(manifest.capture.node_reports, false, `a dry run arms nothing: ${r.out}`);
    assert.equal(manifest.capture.procdump, false);
    assert.match(manifest.capture.node_reports_scope, /every armed product child/);
    assert.match(manifest.capture.node_reports_scope, /with or without --capture-dumps/);
    assert.match(manifest.capture.node_reports_scope, /--report-exclude-env/);
    assert.match(manifest.capture.node_reports_scope, /not stark-pipeline/);
    assert.match(manifest.capture.procdump_scope, /only with --capture-dumps/);
    assert.match(manifest.capture.procdump_scope, /product children only/);
    assert.match(manifest.capture.sample_ok, /markers and the child exited 0$/);
    assert.equal(manifest.tree_check?.git_status_ok, true, 'this worktree is readable');
    assert.equal(manifest.tree_check?.commit_read, true);
    // With --capture-dumps (dry, procdump absent: printed, the run goes on) the rule names the vitest summary.
    const r2 = await runBench(['--only', 'deposit', '--dry-run', '--capture-dumps', '--out', d2.out, '--private-dir', d2.priv], childEnv({ PATH: pathWithoutProcdump(), Path: undefined }));
    const m2 = JSON.parse(readFileSync(path.join(d2.out, 'manifest.json'), 'utf8'));
    assert.match(m2.capture.sample_ok, /vitest summary in its log says passed/, r2.out);
  } finally {
    d.cleanup();
    d2.cleanup();
  }
});
