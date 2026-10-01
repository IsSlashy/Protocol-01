/**
 * node --import tsx --test scripts/bench/rescrub.test.mts
 *
 * rescrub.mts re-applies the live-log scrub to the raw logs of a saved run.
 * The fixtures (scripts/bench/fixtures/rescrub/) are synthetic: every leaf
 * number in them is 2^15 or more, so none can be a real leaf of the 15-deep
 * pool tree. Every in-place run works on a temporary copy; the fixtures
 * themselves are hashed before and after the whole file.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { rescrubRun, RescrubError, RECORD_NAME, RULE, type RescrubRecord } from './rescrub.mts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const FIX = path.join(HERE, 'fixtures', 'rescrub');
const RUN = path.join(FIX, 'run-fixture');
const LEAKY = path.join(FIX, 'run-leaky');
const RESERVED = ['40011', '40012', '40013'];
const JOB_ID_LEAF = /\b((?:un)?shield|subscribe|contribute)(-v\d+)?:([1-9A-HJ-NP-Za-km-z]{32,44}):\d+/;

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
function tree(dir: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(path.join(dir, rel)).sort()) {
    const r = rel ? `${rel}/${name}` : name;
    if (statSync(path.join(dir, r)).isDirectory()) Object.assign(out, tree(dir, r));
    else out[r] = sha(path.join(dir, r));
  }
  return out;
}

let tmp: string;
let fixturesBefore: Record<string, string>;
before(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'rescrub-test-'));
  fixturesBefore = tree(FIX);
});
after(() => {
  // The fixtures are never modified, whatever the tests did.
  assert.deepEqual(tree(FIX), fixturesBefore, 'a fixture file changed');
  rmSync(tmp, { recursive: true, force: true });
});
const fresh = (name: string, src = RUN) => {
  const d = path.join(tmp, name);
  cpSync(src, d, { recursive: true });
  return d;
};

test('fixture sanity: the two withdrawal logs carry a job id with a leaf, the other files do not', () => {
  assert.match(readFileSync(path.join(RUN, 'raw', 'withdrawal-1.log.txt'), 'utf8'), JOB_ID_LEAF);
  assert.match(readFileSync(path.join(RUN, 'raw', 'withdrawal-2.log.txt'), 'utf8'), JOB_ID_LEAF);
  assert.doesNotMatch(readFileSync(path.join(RUN, 'raw', 'probe-verify-withdrawal-1.log.txt'), 'utf8'), JOB_ID_LEAF);
  assert.match(readFileSync(path.join(LEAKY, 'withdrawal.json'), 'utf8'), JOB_ID_LEAF);
});

test('--out: only the raw logs with a leaf change; every other file is byte-identical; the source is untouched', () => {
  const out = path.join(tmp, 'out-1');
  const src = tree(RUN);
  const { record, target, wrote } = rescrubRun({ inDir: RUN, outDir: out, toolCommit: 'test-commit' });
  assert.equal(wrote, true);
  assert.equal(target, path.resolve(out));
  assert.deepEqual(tree(RUN), src, 'the source run changed');

  const dst = tree(out);
  const changed = Object.keys(src).filter((f) => src[f] !== dst[f]).sort();
  assert.deepEqual(changed, ['raw/withdrawal-1.log.txt', 'raw/withdrawal-2.log.txt']);
  for (const f of ['manifest.json', 'withdrawal.json', 'summary.md', 'signatures.txt', 'raw/probe-verify-withdrawal-1.log.txt'])
    assert.equal(dst[f], src[f], `${f} changed`);
  assert.ok(RECORD_NAME in dst, 'no RESCRUB.json');

  for (const f of ['raw/withdrawal-1.log.txt', 'raw/withdrawal-2.log.txt']) {
    const text = readFileSync(path.join(out, f), 'utf8');
    assert.doesNotMatch(text, JOB_ID_LEAF, `${f} still carries a job-id leaf`);
    for (const n of RESERVED) assert.ok(!text.includes(n), `${f}: ${n} survived`);
    // What the timing parser needs stays: stamps, the route marker, the signature.
    assert.match(text, /^\[bench-t \d{13}\.0\] {3}route: v4 \| job unshield-v4:6NUS4E5PhQLxnYca6mCVGs3HcwXcgF1qEZtzm392jrBS:<omitted>:PayeeXq7mZ1ab2cD3eF4gH5iJ6kL7mN8oP9qR1sT2uV \| float 612000000$/m);
    assert.match(text, /WITHDRAWAL: 2xm8EGkpQ{80}$/m);
  }
  assert.deepEqual(record.files_changed, [
    { name: 'raw/withdrawal-1.log.txt', lines_changed: 1 },
    { name: 'raw/withdrawal-2.log.txt', lines_changed: 2 },
  ]);
  assert.equal(record.raw_logs_scanned, 3);
});

test('RESCRUB.json records counts and hashes, never a line', () => {
  const out = path.join(tmp, 'out-2');
  rescrubRun({ inDir: RUN, outDir: out, toolCommit: 'test-commit' });
  const raw = readFileSync(path.join(out, RECORD_NAME), 'utf8');
  const rec = JSON.parse(raw) as RescrubRecord;
  assert.equal(rec.tool_commit, 'test-commit');
  assert.equal(rec.rule, RULE);
  assert.equal(rec.rule, 'job-id leaf segment');
  assert.equal(rec.mode, 'out');
  assert.match(rec.scrub_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(rec).sort(), [
    'applied', 'files_changed', 'mode', 'other_files_sha256', 'raw_logs_scanned', 'rule', 'scrub_sha256', 'tool_commit',
  ]);
  for (const f of rec.files_changed) assert.deepEqual(Object.keys(f).sort(), ['lines_changed', 'name']);
  // Before and after are the same hashes, one per non-raw-log file, and they match the source.
  assert.deepEqual(rec.other_files_sha256.after, rec.other_files_sha256.before);
  // raw/probe-verify-withdrawal-1.log.txt is a raw log: it may change, so it is not listed here,
  // and the --out test checks that a log the scrub leaves alone keeps its bytes.
  assert.deepEqual(Object.keys(rec.other_files_sha256.before).sort(), ['manifest.json', 'signatures.txt', 'summary.md', 'withdrawal.json']);
  for (const [f, h] of Object.entries(rec.other_files_sha256.before)) assert.equal(h, sha(path.join(RUN, f)), f);
  // No line of any log, changed or not, and no leaf.
  assert.ok(!raw.includes('route:') && !raw.includes('bench-t') && !raw.includes('unshield-v4'), 'a log line reached RESCRUB.json');
  for (const n of RESERVED) assert.ok(!raw.includes(n), `${n} reached RESCRUB.json`);
});

test('--in-place (explicit) scrubs the run itself and leaves every non-raw-log file byte-identical', () => {
  const run = fresh('inplace');
  const before = tree(run);
  const { record } = rescrubRun({ inDir: run, inPlace: true, toolCommit: 'test-commit' });
  const now = tree(run);
  assert.equal(record.mode, 'in-place');
  const changed = Object.keys(now).filter((f) => before[f] !== now[f]).sort();
  assert.deepEqual(changed, [RECORD_NAME, 'raw/withdrawal-1.log.txt', 'raw/withdrawal-2.log.txt']);
  // A second run refuses: it was rescrubbed already.
  assert.throws(() => rescrubRun({ inDir: run, inPlace: true }), (e: unknown) => e instanceof RescrubError && /already exists/.test(e.message));
});

test('a non-raw file that the scrub would change aborts the run and nothing is written', () => {
  const run = fresh('leaky', LEAKY);
  const before = tree(run);
  assert.throws(
    () => rescrubRun({ inDir: run, inPlace: true, toolCommit: 'test-commit' }),
    (e: unknown) => e instanceof RescrubError && /withdrawal\.json/.test(e.message) && /Nothing was written/.test(e.message),
  );
  assert.deepEqual(tree(run), before, 'the leaky run was modified');
  const out = path.join(tmp, 'out-leaky');
  assert.throws(() => rescrubRun({ inDir: LEAKY, outDir: out }), RescrubError);
  assert.ok(!existsSync(out) || readdirSync(out).length === 0, '--out was written for a refused run');
});

test('a non-raw file that changes during the run aborts it, and a --out copy is removed', () => {
  // Simulate a file that moves under the tool's feet: the scrub callback edits a JSON file of the target.
  const run = fresh('moving');
  let poked = false;
  const scrub = (t: string) => {
    if (!poked && t.includes('route: v4')) {
      poked = true;
      writeFileSync(path.join(run, 'summary.md'), '# changed behind the tool\n');
    }
    return t.replace(/:(\d{5}):/g, ':<omitted>:');
  };
  assert.throws(
    () => rescrubRun({ inDir: run, inPlace: true, toolCommit: 't', scrub }),
    (e: unknown) => e instanceof RescrubError && /summary\.md/.test(e.message),
  );
  assert.ok(!existsSync(path.join(run, RECORD_NAME)), 'RESCRUB.json written for an aborted run');

  const src = fresh('moving-src');
  const out = path.join(tmp, 'out-moving');
  let poked2 = false;
  const scrub2 = (t: string) => {
    if (!poked2 && t.includes('route: v4')) {
      poked2 = true;
      writeFileSync(path.join(src, 'withdrawal.json'), '{}\n');
    }
    return t;
  };
  assert.throws(() => rescrubRun({ inDir: src, outDir: out, toolCommit: 't', scrub: scrub2 }), RescrubError);
  assert.ok(!existsSync(out), 'an unverified --out copy was left behind');
});

test('argument guards: one mode only, --out outside the run and empty, --check writes nothing', () => {
  assert.throws(() => rescrubRun({ inDir: RUN }), /exactly one/);
  assert.throws(() => rescrubRun({ inDir: RUN, outDir: path.join(tmp, 'x'), inPlace: true }), /exactly one/);
  assert.throws(() => rescrubRun({ inDir: RUN, outDir: path.join(RUN, 'nested') }), /outside the run/);
  const busy = path.join(tmp, 'busy');
  cpSync(path.join(RUN, 'raw'), busy, { recursive: true });
  assert.throws(() => rescrubRun({ inDir: RUN, outDir: busy }), /not empty/);
  assert.throws(() => rescrubRun({ inDir: path.join(RUN, 'raw'), check: true }), /no raw\//);
  const before = tree(RUN);
  const { record, wrote } = rescrubRun({ inDir: RUN, check: true, toolCommit: 't' });
  assert.equal(wrote, false);
  assert.equal(record.files_changed.length, 2);
  assert.deepEqual(tree(RUN), before);
});

test('the CLI prints names and counts only, never a changed line or a leaf', () => {
  const out = path.join(tmp, 'out-cli');
  const r = spawnSync(process.execPath, ['--import', 'tsx', path.join(HERE, 'rescrub.mts'), '--in', RUN, '--out', out], {
    cwd: REPO,
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const all = r.stdout + r.stderr;
  assert.match(all, /3 raw log\(s\) scanned, 2 changed, 3 line\(s\) changed/);
  assert.match(all, /raw\/withdrawal-1\.log\.txt: 1 line\(s\)/);
  assert.ok(!all.includes('route:') && !all.includes('unshield-v4') && !all.includes('bench-t'), 'a log line was printed');
  for (const n of RESERVED) assert.ok(!all.includes(n), `${n} was printed`);
  assert.ok(existsSync(path.join(out, RECORD_NAME)));

  const bad = spawnSync(process.execPath, ['--import', 'tsx', path.join(HERE, 'rescrub.mts'), '--in', LEAKY, '--check'], {
    cwd: REPO,
    encoding: 'utf8',
  });
  assert.equal(bad.status, 1);
  assert.ok(!(bad.stdout + bad.stderr).includes('40013'), 'the refusal printed the leaf');
  const none = spawnSync(process.execPath, ['--import', 'tsx', path.join(HERE, 'rescrub.mts'), '--in', RUN], { cwd: REPO, encoding: 'utf8' });
  assert.equal(none.status, 1, 'no mode given must refuse');
});
