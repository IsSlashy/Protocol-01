/**
 * node --import tsx --test scripts/bench/preflight.test.mts
 *
 * The checks a live run makes BEFORE any spend:
 *   1. balanceRefusal / remainingNeed: the key holds what the plan needs
 *      (this morning's subscription smoke run started with 1.059 SOL and no check);
 *   2. purchasePreflight: the deployment says the note-in exchange is on
 *      (this morning three withdrawals reached the production till before the
 *      claim answered 403 EXCHANGE_DISABLED); fails closed, never POSTs;
 *   3. serverRefusalCode: the earliest server refusal in a sample log;
 *   4. armedGraphRefusal: the module graph the armed flows load exists.
 * No network: every fetch here is injected.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { planNeed, samplesFor, need, type PlanOptions } from './funding.mts';
import {
  balanceRefusal,
  remainingNeed,
  purchasePreflight,
  serverRefusalCode,
  armedGraphRefusal,
} from './preflight.mts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CIRCUITS = [0, 1, 3, 6, 7];
const SUB: PlanOptions = { n: 30, flows: ['subscription'], cache: 'warm', circuits: CIRCUITS };
const DEP: PlanOptions = { n: 30, flows: ['deposit'], cache: 'warm', circuits: CIRCUITS };

// ------------------------------------------------------------ balance

test('balanceRefusal: this morning\'s subscription balance is refused, with the need and the largest N', () => {
  const r = balanceRefusal(1_059_014_000, SUB);
  assert.ok(r, 'expected a refusal');
  assert.ok(r.includes('32.000'), r);
  assert.ok(r.includes('largest N 0'), r);
  assert.ok(r.includes('1.059'), r);
  assert.ok(/shortfall/.test(r), r);
});

test('balanceRefusal: exactly the subscription need passes', () => {
  assert.equal(planNeed(SUB).minStart, 32_000_153_280);
  assert.equal(balanceRefusal(32_000_153_280, SUB), null);
  assert.ok(balanceRefusal(32_000_153_279, SUB));
});

test('balanceRefusal: deposit N 30 boundary', () => {
  assert.equal(planNeed(DEP).minStart, 30_714_419_780);
  assert.equal(balanceRefusal(30_714_419_780, DEP), null);
  const r = balanceRefusal(30_714_419_779, DEP);
  assert.ok(r);
  assert.ok(r.includes('largest N 29'), r);
});

test('balanceRefusal: a balance that is not a number is refused', () => {
  for (const b of [Number.NaN, -1, Number.POSITIVE_INFINITY]) assert.ok(balanceRefusal(b, SUB), String(b));
});

test('remainingNeed: from run 0 it is the plan need, and it falls as runs complete', () => {
  assert.equal(remainingNeed('subscription', SUB, 0), planNeed(SUB).minStart);
  let prev = remainingNeed('subscription', SUB, 0);
  for (let i = 1; i <= 31; i++) {
    const cur = remainingNeed('subscription', SUB, i);
    assert.ok(cur < prev, `run ${i}: ${cur} !< ${prev}`);
    prev = cur;
  }
  assert.equal(remainingNeed('subscription', SUB, 31), 0);
  assert.equal(remainingNeed('deposit', DEP, 0), planNeed(DEP).minStart);
  assert.equal(
    remainingNeed('deposit', DEP, 7),
    need(samplesFor('deposit', DEP).slice(7)).minStart,
  );
});

test('remainingNeed: stark-pipeline counts runs, not per-circuit samples', () => {
  const o: PlanOptions = { n: 3, flows: ['stark-pipeline'], cache: 'warm', circuits: CIRCUITS };
  assert.equal(remainingNeed('stark-pipeline', o, 1), need(samplesFor('stark-pipeline', o).slice(CIRCUITS.length)).minStart);
});

// ------------------------------------------------------------ purchase

const TILL = 'F6R1sEJNLSCNGA3GXtwpofu55XqukDdn3U9jerLtW8wE';
const goodTerms = () => ({
  ok: true, configured: true, till: TILL, priceLamports: 1_000_000_000,
  withdrawalFloorLamports: 995_000_000, exchange: true, exchangeLegacyCutoff: null, reasons: [],
});
const goodStock = () => ({
  ok: true, configured: true, inventorySize: 318, issuableNow: true, denomination: 1, token: 'SOL', reasons: [],
});

type Answer = { status?: number; body?: unknown; raw?: string; throws?: boolean; hang?: boolean };

function fakeFetch(claim: Answer, issue: Answer) {
  const calls: Array<{ url: string; method: string }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method });
    const a = url.endsWith('/api/claim-for-payment') ? claim : url.endsWith('/api/issue-note') ? issue : { status: 404, body: {} };
    if (a.throws) throw new TypeError('fetch failed');
    if (a.hang) {
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    const text = a.raw ?? JSON.stringify(a.body ?? {});
    return new Response(text, { status: a.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { impl, calls };
}

async function pre(claim: Answer, issue: Answer, n = 30, timeoutMs?: number) {
  const f = fakeFetch(claim, issue);
  const errors = await purchasePreflight('https://example.invalid/', { n, fetchImpl: f.impl, timeoutMs });
  for (const c of f.calls) assert.equal(c.method, 'GET', `the preflight made a ${c.method}`);
  return { errors, calls: f.calls };
}

test('purchasePreflight: good answers -> [] and only two GETs', async () => {
  const { errors, calls } = await pre({ body: goodTerms() }, { body: goodStock() });
  assert.deepEqual(errors, []);
  assert.deepEqual(calls.map((c) => c.url).sort(), [
    'https://example.invalid/api/claim-for-payment',
    'https://example.invalid/api/issue-note',
  ]);
});

test('purchasePreflight: exchange false -> error naming F70', async () => {
  const { errors } = await pre({ body: { ...goodTerms(), exchange: false } }, { body: goodStock() });
  assert.ok(errors.length > 0);
  assert.ok(errors.join('\n').includes('switched off'), errors.join('\n'));
  assert.ok(errors.join('\n').includes('F70'));
});

test('purchasePreflight: exchange flag absent -> error', async () => {
  const t: Record<string, unknown> = goodTerms();
  delete t.exchange;
  const { errors } = await pre({ body: t }, { body: goodStock() });
  assert.ok(errors.length > 0);
});

test('purchasePreflight: claim GET 500 -> error', async () => {
  const { errors } = await pre({ status: 500, body: { ok: false } }, { body: goodStock() });
  assert.ok(errors.some((e) => e.includes('500')), errors.join('\n'));
  // The exact text of the non-2xx branch: a body refusal that merely contains
  // '500' (e.g. 'expected 995000000') must not satisfy this test.
  assert.ok(errors.includes('GET /api/claim-for-payment: HTTP 500'), errors.join('\n'));
});

test('purchasePreflight: claim GET 500 with a valid-looking body -> error (the status alone refuses)', async () => {
  const { errors } = await pre({ status: 500, body: goodTerms() }, { body: goodStock() });
  assert.ok(errors.length > 0, 'a 500 answer with good terms was accepted');
  assert.ok(errors.includes('GET /api/claim-for-payment: HTTP 500'), errors.join('\n'));
});

test('purchasePreflight: issue-note GET non-2xx -> error, also with a valid-looking body', async () => {
  const bad = await pre({ body: goodTerms() }, { status: 503, body: { ok: false } });
  assert.ok(bad.errors.includes('GET /api/issue-note: HTTP 503'), bad.errors.join('\n'));
  const good = await pre({ body: goodTerms() }, { status: 503, body: goodStock() });
  assert.ok(good.errors.length > 0, 'a 503 stock answer with a good body was accepted');
  assert.ok(good.errors.includes('GET /api/issue-note: HTTP 503'), good.errors.join('\n'));
});

test('purchasePreflight: fetch throws -> error (fails closed)', async () => {
  const { errors } = await pre({ throws: true }, { body: goodStock() });
  assert.ok(errors.length > 0);
  const both = await pre({ throws: true }, { throws: true });
  assert.ok(both.errors.length >= 2);
});

test('purchasePreflight: non-JSON body -> error', async () => {
  const { errors } = await pre({ raw: '<html>maintenance</html>' }, { body: goodStock() });
  assert.ok(errors.length > 0);
});

test('purchasePreflight: timeout -> error', async () => {
  const t0 = Date.now();
  const { errors } = await pre({ hang: true }, { body: goodStock() }, 30, 50);
  assert.ok(errors.some((e) => /timed out|timeout/i.test(e)), errors.join('\n'));
  assert.ok(Date.now() - t0 < 5_000);
});

test('purchasePreflight: issue-note ok false -> error', async () => {
  const { errors } = await pre({ body: goodTerms() }, { body: { ...goodStock(), ok: false } });
  assert.ok(errors.length > 0);
});

test('purchasePreflight: stock below n + 1 (warm-up) -> error', async () => {
  const { errors } = await pre({ body: goodTerms() }, { body: { ...goodStock(), inventorySize: 30 } }, 30);
  assert.ok(errors.some((e) => e.includes('inventorySize')), errors.join('\n'));
  const ok = await pre({ body: goodTerms() }, { body: { ...goodStock(), inventorySize: 31 } }, 30);
  assert.deepEqual(ok.errors, []);
});

// ------------------------------------------------------------ server refusal codes

test('serverRefusalCode: a claim refusal line built from the route body -> its code', () => {
  // The body the route returns (claim-for-payment/route.ts, F70), not a log line.
  const body = {
    ok: false,
    error: 'the note-in exchange is disabled on this deployment',
    code: 'EXCHANGE_DISABLED',
    hint: 'A withdrawal to the till names its submitter as fee payer.',
  };
  // The harness prints `claim-for-payment -> ${status} ${JSON.stringify(claim).slice(0, 200)}`.
  const line = `[bench-t 1.0]   claim-for-payment -> 403 ${JSON.stringify(body).slice(0, 200)}`;
  assert.equal(serverRefusalCode(`noise\n${line}\nmore`), 'EXCHANGE_DISABLED');
  assert.equal(serverRefusalCode(`  issue-note -> 409 {"ok":false,"code":"CLAIM_USED"}`), 'CLAIM_USED');
});

test('serverRefusalCode: the harness guard line -> PURCHASE_REFUSED', () => {
  const log = 'Error: PURCHASE REFUSED BEFORE ANY SPEND: the deployment reports the note-in exchange switched off (exchange: false; audit F70)';
  assert.equal(serverRefusalCode(log), 'PURCHASE_REFUSED');
});

test('serverRefusalCode: the earliest refusal wins', () => {
  const log = [
    'Error: PURCHASE REFUSED BEFORE ANY SPEND: x',
    '  claim-for-payment -> 403 {"ok":false,"code":"EXCHANGE_DISABLED"}',
  ].join('\n');
  assert.equal(serverRefusalCode(log), 'PURCHASE_REFUSED');
});

test('serverRefusalCode: success, 404 retries and unrelated lines -> null', () => {
  assert.equal(serverRefusalCode(''), null);
  assert.equal(serverRefusalCode('  claim-for-payment -> 200 {"ok":true,"kind":"pool-withdrawal"}'), null);
  assert.equal(serverRefusalCode('  issue-note -> 200, an older note sealed to the buyer'), null);
  assert.equal(serverRefusalCode('shield-execute: uploading chunk 3/26'), null);
  // `claimCode` is not a server code.
  assert.equal(serverRefusalCode('  claim-for-payment -> 200 {"ok":true,"claimCode":"ABC_DEF"}'), null);
});

test('serverRefusalCode: a 4xx without a code field still reads as a refusal', () => {
  assert.equal(serverRefusalCode('  claim-for-payment -> 402 {"ok":false,"error":"short"}'), 'HTTP_402');
  assert.equal(serverRefusalCode('  issue-note -> 403, an older note sealed to the buyer'), 'HTTP_403');
});

// ------------------------------------------------------------ armed module graph

test('armedGraphRefusal: this worktree has no packages/stark-prover/dist, so it refuses', () => {
  const r = armedGraphRefusal(ROOT);
  // Gate 1 builds dist; until then the armed flows cannot load the prover.
  let built = false;
  try { readFileSync(path.join(ROOT, 'packages/stark-prover/dist/wasm-loader.mjs')); built = true; } catch { /* absent */ }
  if (built) {
    assert.equal(r, null);
  } else {
    assert.ok(r, 'expected a refusal');
    assert.ok(r.includes('dist/wasm-loader.mjs'), r);
  }
});

function fakeRepo(o: { dist?: boolean; wasmData?: boolean; exportsSubpath?: boolean; pkg?: boolean } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'p01-armed-'));
  const web = path.join(dir, 'apps', 'web');
  mkdirSync(path.join(web, 'lib', 'privacy', 'pool'), { recursive: true });
  writeFileSync(path.join(web, 'package.json'), JSON.stringify({ name: 'web', private: true }));
  if (o.wasmData !== false) writeFileSync(path.join(web, 'lib', 'privacy', 'pool', 'starkWasmData.ts'), 'export const STARK_WASM_BASE64 = "";\n');
  if (o.pkg !== false) {
    const pkg = path.join(dir, 'node_modules', '@protocol-01', 'stark-prover');
    mkdirSync(path.join(pkg, 'dist'), { recursive: true });
    const exportsMap: Record<string, unknown> = { '.': { import: './dist/index.mjs' } };
    if (o.exportsSubpath !== false) {
      exportsMap['./wasm-loader'] = { types: './dist/wasm-loader.d.ts', import: './dist/wasm-loader.mjs', require: './dist/wasm-loader.js' };
    }
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@protocol-01/stark-prover', exports: exportsMap }));
    if (o.dist !== false) writeFileSync(path.join(pkg, 'dist', 'wasm-loader.mjs'), 'export {};\n');
    // The CommonJS target exists but the ESM one may not: the check must follow `import`.
    writeFileSync(path.join(pkg, 'dist', 'wasm-loader.js'), 'module.exports = {};\n');
  }
  return dir;
}

test('armedGraphRefusal: a complete fake layout -> null', () => {
  const dir = fakeRepo();
  try {
    assert.equal(armedGraphRefusal(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('armedGraphRefusal: missing pieces are each named', () => {
  const cases: Array<[Parameters<typeof fakeRepo>[0], string]> = [
    [{ dist: false }, 'dist/wasm-loader.mjs'],
    [{ wasmData: false }, 'starkWasmData.ts'],
    [{ exportsSubpath: false }, './wasm-loader'],
    [{ pkg: false }, '@protocol-01/stark-prover'],
  ];
  for (const [o, word] of cases) {
    const dir = fakeRepo(o);
    try {
      const r = armedGraphRefusal(dir);
      assert.ok(r, JSON.stringify(o));
      assert.ok(r.includes(word), `${JSON.stringify(o)}: ${r}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('preflight.mts imports only funding.mts, the guard and node builtins', () => {
  const src = readFileSync(path.join(ROOT, 'scripts/bench/preflight.mts'), 'utf8');
  const specs = [...src.matchAll(/^\s*import\s[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]!);
  assert.ok(specs.length > 0);
  for (const s of specs) {
    assert.ok(
      s.startsWith('node:') || s === './funding.mts' || s === '../../apps/web/lib/privacy/pool/liveExchangeGuard.ts',
      `unexpected import ${s}`,
    );
  }
  assert.ok(!/method:\s*['"]POST['"]/i.test(src), 'the preflight must never POST');
});
