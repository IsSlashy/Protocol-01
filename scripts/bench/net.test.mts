/**
 * node --import tsx --test scripts/bench/net.test.mts
 *
 * The rate-limit observer (flows/net-observer.mjs) and the stall definition
 * (net.mts) are ports of the two ad-hoc scripts that produced the published
 * 429 stall figures of 2026-09-23 (tmp/bench-live/obs429.mjs and
 * analyze429.mjs). These tests pin that the port gives the SAME numbers on the
 * same records, so a new run compares with the published ones.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  flowStallStats,
  observerImportOption,
  rateLimitForWindow,
  readNetEvents,
  stallIntervalsForProcess,
  type NetEvent,
} from './net.mts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const fixtures = path.join(here, 'fixtures', 'net');

// ---------------------------------------------------------------------------
// The published withdrawal run, sample run 1
// ---------------------------------------------------------------------------

test('published withdrawal run 1: rateLimitForWindow gives the stall_ms rpc-429-stall.json lists', () => {
  const run1 = JSON.parse(readFileSync(path.join(fixtures, 'withdrawal-run1.json'), 'utf8'));
  const byProcess = readNetEvents(path.join(fixtures, 'r2-withdrawal-run1'));
  assert.equal(byProcess.size, 3, 'one entry per pid file');
  const rl = rateLimitForWindow(byProcess, { start: run1.start_epoch_ms, stop: run1.stop_epoch_ms });
  assert.equal(Math.round(rl.stall_ms), run1.published_stall_ms);
  assert.equal(run1.published_stall_ms, 18272);
  // Counts inside the window come only from the overlapping process.
  const only = new Map([...byProcess].filter(([k]) => k.startsWith('48428')));
  const rlOnly = rateLimitForWindow(only, { start: run1.start_epoch_ms, stop: run1.stop_epoch_ms });
  assert.deepEqual(rl, rlOnly);
  assert.ok(rl.requests > 0 && rl.limited > 0, 'the window holds requests and rate-limited answers');
  assert.equal(rl.fetch_errors, 0);
});

test('readNetEvents: one entry per pid file, each sorted by t0', () => {
  const byProcess = readNetEvents(path.join(fixtures, 'r2-withdrawal-run1'));
  assert.deepEqual([...byProcess.keys()].sort(), ['43676', '44624', '48428']);
  for (const evs of byProcess.values()) {
    for (let i = 1; i < evs.length; i++) assert.ok(evs[i - 1].t0 <= evs[i].t0);
  }
  assert.equal(byProcess.get('48428')!.length, 85);
});

test('flowStallStats on the published per-sample rows gives the published flow figures', () => {
  const j = JSON.parse(readFileSync(path.join(fixtures, 'withdrawal-per-sample.json'), 'utf8'));
  const st = flowStallStats(j.per_sample);
  assert.equal(st.counted_samples, j.published.counted_samples);
  assert.equal(st.samples_with_stall, j.published.samples_with_stall);
  // p90 and max are observed values, so the rounded rows give them exactly.
  assert.equal(st.stall_ms_p90, j.published.stall_ms_per_sample_p90);
  assert.equal(st.stall_ms_max, j.published.stall_ms_per_sample_max);
  // The rows were rounded before publication: the median may move by 1 ms.
  assert.ok(Math.abs((st.stall_ms_median as number) - j.published.stall_ms_per_sample_median) <= 1);
  assert.equal(st.stall_share_of_product_time, j.published.stall_share_of_product_time);
});

// ---------------------------------------------------------------------------
// Synthetic cases of the stall definition
// ---------------------------------------------------------------------------

const ok = (id: number, t0: number, t1: number): NetEvent => ({ id, t0, t1, s: 200, rl: 0 });
const lim = (id: number, t0: number, t1: number, s = 429): NetEvent => ({ id, t0, t1, s, rl: 1 });
const err = (id: number, t0: number, t1: number): NetEvent => ({ id, t0, t1, err: 1 });

test('one 429 then an OK: [t0 of the 429, t0 of the OK]', () => {
  assert.deepEqual(stallIntervalsForProcess([lim(1, 100, 150), ok(2, 400, 450)]), [[100, 400]]);
});

test('a 429 with no later OK request closes at its own t1', () => {
  assert.deepEqual(stallIntervalsForProcess([ok(1, 0, 10), lim(2, 100, 150)]), [[100, 150]]);
});

test('an OK sent before the 429 returned does not close it', () => {
  // ok(2) was sent at 120, while the limited request (100..150) was in flight.
  assert.deepEqual(stallIntervalsForProcess([lim(1, 100, 150), ok(2, 120, 130), ok(3, 300, 310)]), [[100, 300]]);
});

test('parallel waves merge into one interval inside a process', () => {
  const evs = [lim(1, 100, 150), lim(2, 110, 160), lim(3, 120, 170), ok(4, 500, 520)];
  assert.deepEqual(stallIntervalsForProcess(evs), [[100, 500]]);
  // Two separate episodes stay separate.
  const two = [lim(1, 100, 150), ok(2, 200, 210), lim(3, 1000, 1050), ok(4, 1300, 1310)];
  assert.deepEqual(stallIntervalsForProcess(two), [[100, 200], [1000, 1300]]);
});

test('input order does not matter (events are sorted by t0 before use)', () => {
  const evs = [ok(4, 500, 520), lim(2, 110, 160), lim(1, 100, 150)];
  assert.deepEqual(stallIntervalsForProcess(evs), [[100, 500]]);
});

test('HTTP 200 carrying rl 1 (JSON-RPC -32429) counts as rate limited', () => {
  const evs = [lim(1, 100, 150, 200), ok(2, 400, 450)];
  assert.deepEqual(stallIntervalsForProcess(evs), [[100, 400]]);
  const rl = rateLimitForWindow(new Map([['1', evs]]), { start: 0, stop: 1000 });
  assert.deepEqual(rl, { requests: 2, limited: 1, fetch_errors: 0, stall_ms: 300 });
});

test('err events never close an interval', () => {
  const evs = [lim(1, 100, 150), err(2, 200, 210), err(3, 300, 310), ok(4, 700, 710)];
  assert.deepEqual(stallIntervalsForProcess(evs), [[100, 700]]);
  const rl = rateLimitForWindow(new Map([['1', evs]]), { start: 0, stop: 1000 });
  assert.deepEqual(rl, { requests: 4, limited: 1, fetch_errors: 2, stall_ms: 600 });
});

test('clipping at both ends of the window', () => {
  const byProcess = new Map([['1', [lim(1, 100, 150), ok(2, 400, 450), lim(3, 900, 950), ok(4, 1200, 1210)]]]);
  // Interval [100,400] clipped at the start to [200,400] = 200;
  // interval [900,1200] clipped at the stop to [900,1000] = 100.
  const rl = rateLimitForWindow(byProcess, { start: 200, stop: 1000 });
  assert.equal(rl.stall_ms, 300);
  // Counts are over events whose t0 is in the window: ok(2) and lim(3).
  assert.equal(rl.requests, 2);
  assert.equal(rl.limited, 1);
  // A window outside every interval: no stall.
  assert.equal(rateLimitForWindow(byProcess, { start: 450, stop: 900 }).stall_ms, 0);
});

test('stall is the sum over processes, not a cross-process union', () => {
  const byProcess = new Map([
    ['1', [lim(1, 100, 150), ok(2, 400, 450)]],
    ['2', [lim(1, 100, 150), ok(2, 400, 450)]],
  ]);
  assert.equal(rateLimitForWindow(byProcess, { start: 0, stop: 1000 }).stall_ms, 600);
});

test('flowStallStats on known arrays: counted samples only, median, nearest-rank p90, share', () => {
  const rows = [
    { counted: false, product_ms: 1000, stall_ms: 999 },
    { counted: true, product_ms: 1000, stall_ms: 0 },
    { counted: true, product_ms: 1000, stall_ms: 100 },
    { counted: true, product_ms: 1000, stall_ms: 200 },
    { counted: true, product_ms: 1000, stall_ms: 300 },
  ];
  assert.deepEqual(flowStallStats(rows), {
    counted_samples: 4,
    samples_with_stall: 3,
    stall_ms_median: 150,
    stall_ms_p90: 300,
    stall_ms_max: 300,
    stall_share_of_product_time: 0.15,
  });
  // 1..10 x 100: nearest-rank p90 is the 9th value, 900.
  const ten = Array.from({ length: 10 }, (_, i) => ({ counted: true, product_ms: 10_000, stall_ms: (i + 1) * 100 }));
  const st = flowStallStats(ten);
  assert.equal(st.stall_ms_p90, 900);
  assert.equal(st.stall_ms_median, 550);
  assert.equal(st.stall_share_of_product_time, 0.055);
});

test('flowStallStats with no counted sample gives nulls, not a crash', () => {
  assert.deepEqual(flowStallStats([{ counted: false, product_ms: 1, stall_ms: 1 }]), {
    counted_samples: 0,
    samples_with_stall: 0,
    stall_ms_median: null,
    stall_ms_p90: null,
    stall_ms_max: null,
    stall_share_of_product_time: null,
  });
});

test('observerImportOption names the observer as a file URL', () => {
  const opt = observerImportOption(repoRoot);
  const expected = pathToFileURL(path.join(repoRoot, 'scripts', 'bench', 'flows', 'net-observer.mjs')).href;
  assert.equal(opt, `--import=${expected}`);
});

// ---------------------------------------------------------------------------
// The observer itself, preloaded in a real node child
// ---------------------------------------------------------------------------

type ServerReply = { status: number; body: string };

async function withServer<T>(replies: ServerReply[], fn: (port: number) => Promise<T>): Promise<T> {
  let i = 0;
  const server = createServer((_req, res) => {
    const r = replies[Math.min(i++, replies.length - 1)];
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(r.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    return await fn(port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function runChild(args: string[], env: Record<string, string | undefined>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, NODE_OPTIONS: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function readRecords(dir: string): { files: string[]; lines: string[]; raw: string } {
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  const raw = files.map((f) => readFileSync(path.join(dir, f), 'utf8')).join('');
  return { files, lines: raw.split('\n').filter(Boolean), raw };
}

const observerUrl = pathToFileURL(path.join(here, 'flows', 'net-observer.mjs')).href;

test('observer preloaded: a 429 then a 200 are written as exactly the recorded fields, no URL', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'p01-netobs-'));
  try {
    await withServer(
      [
        { status: 429, body: '{"jsonrpc":"2.0","error":{"code":429,"message":"Too many requests"}}' },
        { status: 200, body: '{"jsonrpc":"2.0","result":{"value":1},"id":1}' },
      ],
      async (port) => {
        const script = `
          const u = 'http://127.0.0.1:${port}/rpc?api-key=SECRETKEY';
          const a = await fetch(u, { method: 'POST', headers: { authorization: 'Bearer HEADERSECRET' }, body: 'BODYSECRET' });
          await a.text();
          const b = await fetch(u, { method: 'POST', body: 'BODYSECRET' });
          console.log(JSON.stringify({ a: a.status, b: b.status, body: await b.text() }));
        `;
        const r = await runChild([`--import=${observerUrl}`, '--input-type=module', '-e', script], { P01_NET_OBS_DIR: dir });
        assert.equal(r.code, 0, r.stderr);
        const seen = JSON.parse(r.stdout.trim());
        assert.equal(seen.a, 429);
        assert.equal(seen.b, 200);
        assert.match(seen.body, /"result"/, 'the caller still reads the original body');
      },
    );
    const { files, lines, raw } = readRecords(dir);
    assert.equal(files.length, 1, 'one file per pid');
    assert.match(files[0], /^\d+\.jsonl$/);
    assert.equal(lines.length, 2);
    const recs = lines.map((l) => JSON.parse(l)).sort((x, y) => x.id - y.id);
    assert.deepEqual(Object.keys(recs[0]), ['id', 't0', 't1', 's', 'rl']);
    assert.deepEqual(Object.keys(recs[1]), ['id', 't0', 't1', 's', 'rl']);
    assert.deepEqual([recs[0].id, recs[0].s, recs[0].rl], [1, 429, 1]);
    assert.deepEqual([recs[1].id, recs[1].s, recs[1].rl], [2, 200, 0]);
    for (const r of recs) {
      assert.ok(typeof r.t0 === 'number' && typeof r.t1 === 'number' && r.t1 >= r.t0);
      assert.ok(r.t0 > 1.7e12, 't0 is an epoch time in ms');
    }
    for (const secret of ['127.0.0.1', 'http', 'api-key', 'SECRETKEY', 'HEADERSECRET', 'BODYSECRET', 'rpc', 'Too many']) {
      assert.ok(!raw.includes(secret), `the record file must not contain ${secret}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('observer: HTTP 200 with a JSON-RPC -32429 body is rate limited; a body of 4000+ characters is not read as one', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'p01-netobs-'));
  try {
    const big = JSON.stringify({ jsonrpc: '2.0', error: { code: -32429 }, pad: 'x'.repeat(4000) });
    await withServer(
      [
        { status: 200, body: '{"jsonrpc":"2.0","error":{"code": -32429,"message":"rate limited"},"id":1}' },
        { status: 200, body: big },
        { status: 500, body: 'oops' },
      ],
      async (port) => {
        const script = `
          const u = 'http://127.0.0.1:${port}/';
          for (let i = 0; i < 3; i++) { const r = await fetch(u); await r.text(); }
        `;
        const r = await runChild([`--import=${observerUrl}`, '--input-type=module', '-e', script], { P01_NET_OBS_DIR: dir });
        assert.equal(r.code, 0, r.stderr);
      },
    );
    const recs = readRecords(dir).lines.map((l) => JSON.parse(l)).sort((x, y) => x.id - y.id);
    assert.deepEqual(recs.map((r) => [r.id, r.s, r.rl]), [[1, 200, 1], [2, 200, 0], [3, 500, 0]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('observer: a failed fetch is recorded as {id,t0,t1,err:1} and the error still reaches the caller', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'p01-netobs-'));
  try {
    // A port nobody listens on: take one from a server, then close it.
    const port = await withServer([{ status: 200, body: '' }], async (p) => p);
    const script = `
      try { await fetch('http://127.0.0.1:${port}/'); console.log('no-error'); }
      catch (e) { console.log('caught'); }
    `;
    const r = await runChild([`--import=${observerUrl}`, '--input-type=module', '-e', script], { P01_NET_OBS_DIR: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'caught');
    const recs = readRecords(dir).lines.map((l) => JSON.parse(l));
    assert.equal(recs.length, 1);
    assert.deepEqual(Object.keys(recs[0]), ['id', 't0', 't1', 'err']);
    assert.equal(recs[0].err, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('observer: the caller gets the original response object', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'p01-netobs-'));
  try {
    const script = `
      const original = new Response('{"result":1}', { status: 200 });
      globalThis.fetch = async () => original;
      await import(${JSON.stringify(observerUrl)});
      const got = await fetch('http://example.invalid/');
      console.log(got === original ? 'same' : 'different', globalThis.__p01obs429 === true);
    `;
    const r = await runChild(['--input-type=module', '-e', script], { P01_NET_OBS_DIR: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'same true');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('observer: two preloads never double-wrap (global guard __p01obs429)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'p01-netobs-'));
  try {
    await withServer([{ status: 200, body: '{}' }], async (port) => {
      const script = `const r = await fetch('http://127.0.0.1:${port}/'); await r.text();`;
      // The second URL carries a query, so Node loads the module a second time.
      const r = await runChild(
        [`--import=${observerUrl}`, `--import=${observerUrl}?again`, '--input-type=module', '-e', script],
        { P01_NET_OBS_DIR: dir },
      );
      assert.equal(r.code, 0, r.stderr);
    });
    assert.equal(readRecords(dir).lines.length, 1, 'one request, one record');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('observer: without P01_NET_OBS_DIR, fetch is not wrapped', async () => {
  const script = `
    const before = globalThis.fetch;
    await import(${JSON.stringify(observerUrl)});
    console.log(globalThis.fetch === before, globalThis.__p01obs429 === undefined);
  `;
  const r = await runChild(['--input-type=module', '-e', script], { P01_NET_OBS_DIR: undefined, P01_OBS429_DIR: undefined });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'true true');
});

test('observer: the old P01_OBS429_DIR name is not read (the directory comes from P01_NET_OBS_DIR)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'p01-netobs-'));
  try {
    const script = `
      const before = globalThis.fetch;
      await import(${JSON.stringify(observerUrl)});
      console.log(globalThis.fetch === before);
    `;
    const r = await runChild(['--input-type=module', '-e', script], { P01_NET_OBS_DIR: undefined, P01_OBS429_DIR: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'true');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Why (2026-09-26 verifier, w1-method-doc): flowStallStats keeps counted
// samples only, and BENCHMARK-METHOD.md 6c did not say so; its opening quoted
// the deposit, subscription and purchase stall shares with a date but no
// source. The org rule: every figure names its source and its date.
test('BENCHMARK-METHOD.md 6c: says the flow stall covers counted samples only, and names the source of every 2026-09-23 share', () => {
  const doc = readFileSync(path.join(repoRoot, 'docs', 'BENCHMARK-METHOD.md'), 'utf8').replace(/\r\n/g, '\n');
  const start = doc.indexOf('### 6c. The rate-limit stall');
  assert.ok(start >= 0, '6c exists');
  const end = doc.indexOf('\n## ', start);
  const sec = doc.slice(start, end).replace(/\s+/g, ' ');
  // The counted-only rule, with the code that applies it.
  assert.match(sec, /cover the counted samples only/);
  assert.match(sec, /`flowStallStats` in `scripts\/bench\/net\.mts`/);
  assert.match(sec, /stall of a failed sample is left out of them/);
  // Each 2026-09-23 share, next to the file it comes from.
  const opening = sec.slice(0, sec.indexOf('The harness records it:'));
  const sources: Array<[RegExp, RegExp]> = [
    [/about 79 %/, /`docs\/bench\/2026-09-23\/run-20260923T032635Z\/rpc-429-stall\.json`/],
    [/63\.2 %/, /`docs\/bench\/2026-09-23\/run-20260923T042841Z\/rpc-429-stall\.json`/],
    [/68\.7 %/, /`tmp\/bench-live\/r3-deposit\.429\.json`/],
    [/62\.0 %/, /`tmp\/bench-live\/r4-subscription\.429\.json`/],
    [/about 40 %/, /`tmp\/bench-live\/FINAL-REPORT\.json`/],
  ];
  for (const [figure, source] of sources) {
    assert.match(opening, figure);
    assert.match(opening, source);
  }
  assert.match(opening, /`tmp\/bench-live\/analyze429\.mjs`/);
  assert.match(opening, /not committed/);
  assert.match(opening, /2026-09-23/);
});
