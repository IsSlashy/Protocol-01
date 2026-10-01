/**
 * node --import tsx --test scripts/bench/closure.test.mts
 *
 * The measured-path closure of each live flow: the files the timed process
 * loads. A run records their hashes at start and end, and lists which modified
 * tracked files are on that path, so "was a modified file on the measured
 * path?" is answered from a record and not from memory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  changedBetween,
  closureSnapshot,
  hashFiles,
  importClosure,
  measuredClosure,
  modifiedOnPath,
  runtimeSpecifiers,
  type MeasuredFlow,
} from './closure.mts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

const FLOWS: MeasuredFlow[] = ['deposit', 'withdrawal', 'subscription', 'purchase', 'stark-pipeline'];

test('deposit closure: the shield path, the worker, the wasm blob and the built wasm loader', () => {
  const c = measuredClosure('deposit', repoRoot);
  for (const f of [
    'apps/web/lib/privacy/pool/liveDevnetShield.test.ts',
    'apps/web/lib/privacy/pool/stark.ts',
    'apps/web/lib/privacy/worker/pacedFetch.ts',
    'apps/web/lib/privacy/pool/shieldEphemeral.ts',
    'apps/web/lib/privacy/pool/starkProver.worker.ts',
    'apps/web/lib/privacy/pool/starkWasmData.ts',
    'packages/stark-prover/dist/wasm-loader.mjs',
    'scripts/bench/flows/stamp.setup.ts',
    'scripts/bench/flows/vitest.bench.config.mts',
    'apps/web/vitest.pool.config.mts',
  ]) {
    assert.ok(c.includes(f), `deposit closure must contain ${f}`);
  }
  for (const f of ['apps/web/i18n/en.ts', 'apps/web/next.config.mjs']) {
    assert.ok(!c.includes(f), `deposit closure must not contain ${f}`);
  }
});

test('withdrawal and subscription closures contain stark.ts and their ephemeral module', () => {
  const w = measuredClosure('withdrawal', repoRoot);
  assert.ok(w.includes('apps/web/lib/privacy/pool/liveDevnetUnshieldV4.test.ts'));
  assert.ok(w.includes('apps/web/lib/privacy/pool/stark.ts'));
  assert.ok(w.includes('apps/web/lib/privacy/pool/unshieldEphemeral.ts'));
  const s = measuredClosure('subscription', repoRoot);
  assert.ok(s.includes('apps/web/lib/privacy/pool/liveDevnetSubscribeV4.test.ts'));
  assert.ok(s.includes('apps/web/lib/privacy/pool/stark.ts'));
  assert.ok(s.includes('apps/web/lib/privacy/pool/subscribeEphemeral.ts'));
  const p = measuredClosure('purchase', repoRoot);
  assert.ok(p.includes('apps/web/lib/privacy/pool/liveNoteInExchange.test.ts'));
  for (const f of ['apps/web/i18n/en.ts', 'apps/web/next.config.mjs']) {
    assert.ok(!w.includes(f) && !s.includes(f) && !p.includes(f), `${f} is on no product flow's path`);
  }
});

test('stark-pipeline closure: live-timing.ts, v1-chunks.ts, the wasm files, and nothing under apps/web', () => {
  const c = measuredClosure('stark-pipeline', repoRoot);
  for (const f of [
    'packages/stark-prover/scripts/live-timing.ts',
    'packages/stark-prover/scripts/v1-chunks.ts',
    'packages/stark-prover/src/upload-protocol.ts',
    'packages/stark-prover/src/wasm-loader.ts',
    'packages/stark-prover/wasm/p01_stark.js',
    'packages/stark-prover/wasm/p01_stark_bg.wasm',
  ]) {
    assert.ok(c.includes(f), `stark-pipeline closure must contain ${f}`);
  }
  assert.deepEqual(c.filter((f) => f.startsWith('apps/web/')), []);
  assert.deepEqual(c.filter((f) => f.startsWith('scripts/bench/')), [], 'no vitest harness files for stark-pipeline');
});

test('every closure is sorted, repo-relative, POSIX, without duplicates; sizes per flow', (t) => {
  for (const flow of FLOWS) {
    const c = measuredClosure(flow, repoRoot);
    assert.deepEqual(c, [...c].sort(), `${flow}: sorted`);
    assert.equal(new Set(c).size, c.length, `${flow}: no duplicates`);
    for (const f of c) {
      assert.ok(!f.includes('\\') && !path.isAbsolute(f) && !f.startsWith('..'), `${flow}: ${f} is repo-relative POSIX`);
      assert.ok(!f.includes('node_modules/'), `${flow}: ${f} is not a walked node_modules file`);
    }
    t.diagnostic(`closure size ${flow}: ${c.length} files`);
  }
});

test('a type-only import or re-export is not followed; value, re-export, dynamic and side-effect imports are', () => {
  const r = importClosure(['scripts/bench/fixtures/closure/entry.ts'], repoRoot);
  assert.deepEqual(r.files, [
    'scripts/bench/fixtures/closure/dir/index.ts',
    'scripts/bench/fixtures/closure/dynamic.ts',
    'scripts/bench/fixtures/closure/entry.ts',
    'scripts/bench/fixtures/closure/mixed.ts',
    'scripts/bench/fixtures/closure/reexported.ts',
    'scripts/bench/fixtures/closure/sideEffect.mjs',
    'scripts/bench/fixtures/closure/value.ts',
  ]);
  // node_modules packages are recorded by name, never walked; builtins are not packages.
  assert.deepEqual(r.packages, ['@solana/web3.js']);
});

test('an import or re-export whose named bindings are all inline type is not followed; a mixed one is', () => {
  const r = importClosure(['scripts/bench/fixtures/closure/entry.ts'], repoRoot);
  // import { type A, type B } from './inlineTypeOnly'
  assert.ok(!r.files.includes('scripts/bench/fixtures/closure/inlineTypeOnly.ts'), 'all-inline-type named import not followed');
  // export { type C } from './inlineTypeReexport'
  assert.ok(
    !r.files.includes('scripts/bench/fixtures/closure/inlineTypeReexport.ts'),
    'all-inline-type named re-export not followed',
  );
  // import { type M, mixedValue } from './mixed'
  assert.ok(r.files.includes('scripts/bench/fixtures/closure/mixed.ts'), 'mixed type/value named import followed');
  const src = readFileSync(path.join(repoRoot, 'scripts/bench/fixtures/closure/entry.ts'), 'utf8');
  const specs = runtimeSpecifiers(src, 'entry.ts');
  assert.ok(!specs.includes('./inlineTypeOnly') && !specs.includes('./inlineTypeReexport'));
  assert.ok(specs.includes('./mixed'));
});

test("the '@/' alias resolves to apps/web/ and is not recorded as a package", () => {
  const r = importClosure(['scripts/bench/fixtures/closure/alias.ts'], repoRoot);
  assert.deepEqual(r.files, ['apps/web/lib/pay/intervalLabel.ts', 'scripts/bench/fixtures/closure/alias.ts']);
  assert.deepEqual(r.packages, [], "'@/...' is an alias, not a node_modules package");
});

test('new URL(<relative>, import.meta.url) is followed; new URL(<relative>, another base) is not', () => {
  const r = importClosure(['scripts/bench/fixtures/closure/workerUrl.ts'], repoRoot);
  assert.deepEqual(r.files, ['scripts/bench/fixtures/closure/worker.ts', 'scripts/bench/fixtures/closure/workerUrl.ts']);
  assert.ok(!r.files.includes('scripts/bench/fixtures/closure/otherBase.ts'), 'a base other than import.meta.url is not followed');
  const specs = (s: string): string[] => runtimeSpecifiers(s, 'x.ts');
  assert.deepEqual(specs("new URL('./w.ts', import.meta.url)"), ['./w.ts']);
  assert.deepEqual(specs("new URL('./w.ts', base)"), []);
  assert.deepEqual(specs("new URL('./w.ts', import.meta.href)"), []);
  assert.deepEqual(specs("new URL('./w.ts')"), []);
  assert.deepEqual(specs("new URL('https://example.invalid/w.js', import.meta.url)"), []);
});

test('modifiedOnPath keeps only the modified files that are on the closure', () => {
  const closure = measuredClosure('deposit', repoRoot);
  assert.deepEqual(
    modifiedOnPath(closure, [' M apps/web/lib/privacy/pool/stark.ts', ' M apps/web/i18n/en.ts']),
    ['apps/web/lib/privacy/pool/stark.ts'],
  );
});

test('modifiedOnPath parses staged, unstaged, deleted and renamed porcelain lines', () => {
  const closure = ['a/x.ts', 'b/y.ts', 'c/z.ts', 'd/new.ts', 'e/w.ts'];
  assert.deepEqual(
    modifiedOnPath(closure, [
      'M  a/x.ts',
      ' D b/y.ts',
      'R  old/z.ts -> d/new.ts',
      'R  c/z.ts -> elsewhere/z.ts',
      ' M not/on/path.ts',
      '',
    ]),
    ['b/y.ts', 'c/z.ts', 'a/x.ts', 'd/new.ts'].sort(),
  );
  // Windows separators in a porcelain line still match.
  assert.deepEqual(modifiedOnPath(closure, [' M e\\w.ts']), ['e/w.ts']);
});

test('hashFiles: sha256 hex of the bytes, MISSING when absent', () => {
  const rel = 'scripts/bench/fixtures/closure/value.ts';
  const h = hashFiles([rel, 'scripts/bench/fixtures/closure/does-not-exist.ts'], repoRoot);
  assert.equal(h[rel], createHash('sha256').update(readFileSync(path.join(repoRoot, rel))).digest('hex'));
  assert.equal(h['scripts/bench/fixtures/closure/does-not-exist.ts'], 'MISSING');
});

test('changedBetween sees exactly the one changed hash, and added or removed paths', () => {
  const a = { 'x.ts': '11', 'y.ts': '22', 'z.ts': '33' };
  assert.deepEqual(changedBetween(a, { ...a, 'y.ts': '99' }), ['y.ts']);
  assert.deepEqual(changedBetween(a, { ...a }), []);
  assert.deepEqual(changedBetween(a, { 'x.ts': '11', 'y.ts': '22', 'w.ts': '44' }), ['w.ts', 'z.ts']);
});

test('closureSnapshot: file hashes, lockfile hash and package versions', () => {
  const snap = closureSnapshot('withdrawal', repoRoot);
  const closure = measuredClosure('withdrawal', repoRoot);
  assert.deepEqual(Object.keys(snap.files), closure);
  assert.equal(
    snap.lockfile_sha256,
    createHash('sha256').update(readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'))).digest('hex'),
  );
  assert.match(snap.packages['@solana/web3.js'] ?? '', /^\d+\.\d+\.\d+/, 'web3.js version resolved from apps/web');
  assert.ok('vitest' in snap.packages, 'the vitest config pulls vitest');
  for (const name of Object.keys(snap.packages)) {
    assert.ok(!name.startsWith('node:') && !name.startsWith('@protocol-01/'), `${name}: not a builtin or workspace package`);
  }
  const sp = closureSnapshot('stark-pipeline', repoRoot);
  assert.match(sp.packages['@solana/kit'] ?? '', /^\d+\.\d+\.\d+/, '@solana/kit version resolved from packages/stark-prover');
});
