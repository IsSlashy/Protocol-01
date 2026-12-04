/**
 * Audit 2026-12-04, finding R-11, plan step F3: DEPLOYED.sha256 and build-relay.sh described the relay of 2026-11-29
 * while relay D75 (Railway 01ff0cf1) was live. Pinned here: the script's default revisions are those of the last
 * deployment the record holds; each recorded deployment has its five wrapper hashes and its normalized worker hash;
 * each wrapper hash is the hash of that file at that revision in git; each worker revision is still in this repository.
 * Run: node --test (this folder).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const WRAPPER = ['Dockerfile', 'package.json', 'package-lock.json', 'railway.json', 'server.mjs'];
const git = (...args) => execFileSync('git', ['-C', here, ...args], { encoding: 'buffer', maxBuffer: 64 << 20 });

/** the deployments of DEPLOYED.sha256 in file order: a new wrapper revision opens one, the worker line closes it */
function deployments() {
  const out = [];
  for (const line of readFileSync(join(here, 'DEPLOYED.sha256'), 'utf8').split(/\r?\n/)) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const [sum, kind, rev, name, extra] = line.split(' ');
    assert.equal(extra, undefined, `four fields: ${line}`);
    assert.match(sum, /^[0-9a-f]{64}$/, line);
    assert.match(rev, /^[0-9a-f]{40}$/, line);
    if (kind === 'wrapper-rev') {
      let d = out.at(-1);
      if (!d || d.wrapper !== rev || d.worker) { d = { wrapper: rev, worker: null, files: {} }; out.push(d); }
      assert.equal(d.files[name], undefined, `one line per file: ${line}`);
      d.files[name] = sum;
    } else if (kind === 'worker-rev') {
      const d = out.at(-1);
      assert.ok(d && !d.worker, `a worker line closes a wrapper set: ${line}`);
      assert.equal(name, 'worker.mjs-normalized', line);
      d.worker = rev;
      d.normalized = sum;
    } else assert.fail(`unknown kind: ${line}`);
  }
  return out;
}

function scriptDefault(name) {
  const m = new RegExp(`^${name}=(\\S+)$`, 'm').exec(readFileSync(join(here, 'build-relay.sh'), 'utf8'));
  assert.ok(m, `no ${name}= line in build-relay.sh`);
  return m[1];
}

test('F3: each recorded deployment has its five wrapper hashes and its normalized worker hash', () => {
  const ds = deployments();
  assert.ok(ds.length >= 2);
  for (const d of ds) {
    assert.deepEqual(Object.keys(d.files).sort(), [...WRAPPER].sort(), d.wrapper);
    assert.match(d.worker ?? '', /^[0-9a-f]{40}$/, d.wrapper);
  }
});

test('F3: the build script defaults are the revisions of the last recorded deployment (relay D75, 01ff0cf1)', () => {
  const live = deployments().at(-1);
  assert.equal(scriptDefault('wrapper_rev'), live.wrapper);
  assert.equal(scriptDefault('worker_rev'), live.worker);
  assert.equal(live.wrapper, '1b6094737ffd7191ec37ee110cc051db057d6a96');
  assert.equal(live.worker, '2ca2e6ce69831adae81b679e064cf4be0d681ba9');
  assert.equal(live.normalized, 'e8e54e974447d1ee872b513fff54f2ecea02ba55a1787f279148128424509010');
});

test('F3: every recorded wrapper hash is the hash of that file at that revision in git', () => {
  for (const d of deployments()) {
    for (const f of WRAPPER) {
      const got = createHash('sha256').update(git('show', `${d.wrapper}:ops/styx-enveloppes-devnet/${f}`)).digest('hex');
      assert.equal(got, d.files[f], `${d.wrapper.slice(0, 8)} ${f}`);
    }
  }
});

test('F3: the worker revision of each recorded deployment is still in this repository', () => {
  for (const d of deployments()) assert.equal(git('cat-file', '-t', d.worker).toString().trim(), 'commit', d.worker);
});
