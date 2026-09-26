/**
 * node --test verify/p01-crowd.test.mjs
 *
 * p01-crowd.mjs run as a child against a fake RPC (a preload that replaces
 * fetch; scripts/bench/fixtures/probes/fake-rpc-preload.mjs), so the tool under
 * test is the file itself, exit codes included. Nothing reaches a network.
 *
 * The scenario is synthetic and small: a 1 SOL pool, its tree with three
 * LeafInserted transactions (one version-1, two legacy), two nullifier records
 * and three spends. Pinned (2026-09-23 bench fixes):
 *   - a version-1 tree transaction is read (the bench's crowd probes exited 1 on
 *     -32015 because every getTransaction asked for version 0);
 *   - a rate-limited answer is retried, paced and counted, never an exit 1;
 *   - a null tree transaction is UNREAD (exit 2), never a smaller crowd;
 *   - --spends walks the tree and the nullifiers ONCE for every spend, and each
 *     k equals the k of a single-spend run;
 *   - a nullifier record is dated by its OLDEST signature (its creation), not
 *     by whatever touched it last.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, 'p01-crowd.mjs');
const PRELOAD = pathToFileURL(join(HERE, '..', 'scripts', 'bench', 'fixtures', 'probes', 'fake-rpc-preload.mjs')).href;

const POOL = '6NUS4E5PhQLxnYca6mCVGs3HcwXcgF1qEZtzm392jrBS';
const TREE = 'GGJQwEigkoSk3pzg6eiLtt1cu2kYfCtV5JewNJsMkNdi';
const ZK_SHIELDED = 'GbVM5yvetrSD194Hnn1BXnR56F8ZWNKnij7DoVP9j27c';
const PAYER = 'Payer11111111111111111111111111111111111111';

const leafLog = (i) => {
  const d = Buffer.alloc(144);
  createHash('sha256').update('event:LeafInserted').digest().subarray(0, 8).copy(d, 0);
  d.writeBigUInt64LE(BigInt(i), 40);
  return `Program data: ${d.toString('base64')}`;
};
const txOf = (slot, blockTime, keys, logs = []) => ({
  slot,
  blockTime,
  meta: { err: null, logMessages: logs },
  transaction: { message: { accountKeys: keys, instructions: [] } },
});

/** Three spends at slots 1000, 985 and 1010; leaves at 970, 980 (legacy) and 990 (version 1). */
function scenario(over = {}) {
  const s = {
    txs: {
      SPEND1: { version: 'legacy', result: txOf(1000, 5000, [PAYER, POOL, TREE, ZK_SHIELDED]) },
      SPEND2: { version: 1, result: txOf(985, 4994, [PAYER, POOL, TREE, ZK_SHIELDED]) },
      SPEND3: { version: 'legacy', result: txOf(1010, 5004, [PAYER, POOL, TREE, ZK_SHIELDED]) },
      LEAF1: { version: 'legacy', result: txOf(970, 4988, [PAYER, TREE], [leafLog(0)]) },
      LEAF2: { version: 'legacy', result: txOf(980, 4992, [PAYER, TREE], [leafLog(1)]) },
      LEAF3: { version: 1, result: txOf(990, 4996, [PAYER, TREE], [leafLog(2)]) },
    },
    sigs: {
      [TREE]: [
        { signature: 'LEAF3', slot: 990, blockTime: 4996, err: null },
        { signature: 'LEAF2', slot: 980, blockTime: 4992, err: null },
        { signature: 'LEAF1', slot: 970, blockTime: 4988, err: null },
      ],
      // Created at 975 (its oldest signature); touched again at 1003, after SPEND1.
      NULL1: [
        { signature: 'n1-touch', slot: 1003, blockTime: 5001, err: null },
        { signature: 'n1-create', slot: 975, blockTime: 4990, err: null },
      ],
      NULL2: [{ signature: 'n2-create', slot: 1005, blockTime: 5002, err: null }],
    },
    programAccounts: [
      { pubkey: 'NULL1', account: {} },
      { pubkey: 'NULL2', account: {} },
    ],
    ...over,
  };
  return s;
}

function runCrowd(args, scen) {
  const dir = mkdtempSync(join(tmpdir(), 'p01-crowd-test-'));
  try {
    const scenFile = join(dir, 'scenario.json');
    const logFile = join(dir, 'calls.jsonl');
    writeFileSync(scenFile, JSON.stringify(scen));
    const extra = [];
    const withFiles = args.map((a) => (a === '<spends>' ? join(dir, 'spends.txt') : a === '<json>' ? join(dir, 'out.json') : a));
    if (args.includes('<spends>')) writeFileSync(join(dir, 'spends.txt'), 'SPEND1\nSPEND2\n\nSPEND3\n');
    const out = spawnSync(
      process.execPath,
      ['--import', PRELOAD, TOOL, ...withFiles, ...extra, '--rpc', 'http://127.0.0.1:9/', '--min-interval-ms', '0'],
      { encoding: 'utf8', env: { ...process.env, P01_FAKE_RPC: scenFile, P01_FAKE_RPC_LOG: logFile }, timeout: 60_000 },
    );
    let calls = [];
    try {
      calls = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {}
    let json = null;
    try {
      json = JSON.parse(readFileSync(join(dir, 'out.json'), 'utf8'));
    } catch {}
    return { code: out.status, text: `${out.stdout}${out.stderr}`, calls, json };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const kOf = (text) => Number(/CROWD\s+k =\s+(-?\d+)/.exec(text)?.[1]);

test('a version-1 tree transaction is read and k is computed', () => {
  const r = runCrowd(['--spend', 'SPEND1'], scenario());
  assert.equal(r.code, 0, r.text);
  // leaves at or before 1000: 3; spent at or before 1000: NULL1 (created 975).
  assert.equal(kOf(r.text), 2, r.text);
});

test('a nullifier record is dated by its oldest signature', () => {
  // NULL1 was touched at 1003, after SPEND1, but created at 975: it was spent
  // before SPEND1. Dating it by its newest signature counted it unspent (k = 3).
  const r = runCrowd(['--spend', 'SPEND1'], scenario());
  assert.match(r.text, /already spent\s+1\b/, r.text);
  assert.equal(kOf(r.text), 2, r.text);
});

test('ages come from blockTime, next to slots', () => {
  const r = runCrowd(['--spend', 'SPEND1'], scenario());
  assert.equal(r.code, 0, r.text);
  // youngest leaf: slot 990, blockTime 4996; spend slot 1000, blockTime 5000.
  assert.match(r.text, /youngest note\s+10 slots, 4 s before the spend/, r.text);
});

test('ages come from blockTime, not from a slot-length guess', () => {
  // The scenario above happens to put blockTime 0.4 s apart per slot, so a tool
  // that multiplied slots by 0.4 would pass it. Here the clock and the slot
  // count disagree on purpose: slots x 0.4 gives 4, 2 and 8 s; blockTime gives
  // 7, 3 and 11 s.
  const s = scenario();
  s.txs.LEAF3 = { version: 1, result: txOf(990, 4993, [PAYER, TREE], [leafLog(2)]) };
  s.sigs[TREE][0] = { signature: 'LEAF3', slot: 990, blockTime: 4993, err: null };
  s.txs.SPEND2 = { version: 1, result: txOf(985, 4995, [PAYER, POOL, TREE, ZK_SHIELDED]) };

  const one = runCrowd(['--spend', 'SPEND1'], s);
  assert.equal(one.code, 0, one.text);
  assert.match(one.text, /youngest note\s+10 slots, 7 s before the spend/, one.text);

  const all = runCrowd(['--spends', '<spends>', '--json', '<json>'], s);
  assert.equal(all.code, 0, all.text);
  assert.deepEqual(
    all.json?.spends?.map((r) => [r.sig, r.youngest_age_slots, r.youngest_age_s]),
    [
      ['SPEND1', 10, 7],
      ['SPEND2', 5, 3],
      ['SPEND3', 20, 11],
    ],
    all.text,
  );
});

test('any other error exits 2 (could not measure), never 1, with the counters line', () => {
  // A spend the RPC answers null for reaches main().catch, the generic error
  // path. Until 2026-09-23 that exited 1, which a harness reads as a verdict.
  const s = scenario();
  s.txs.SPEND1 = null;
  const r = runCrowd(['--spend', 'SPEND1'], s);
  assert.equal(r.code, 2, r.text);
  assert.match(r.text, /error: spend not found: SPEND1/, r.text);
  assert.match(r.text, /rpc counters: .*getTransaction calls=1 /, r.text);
  assert.doesNotMatch(r.text, /CROWD\s+k =/, r.text);
});

test("'rate limited' twice then OK: correct k, and the retries are counted", () => {
  const r = runCrowd(
    ['--spend', 'SPEND1'],
    scenario({ failures: [{ method: 'getTransaction', times: 2, kind: 'rpc', message: 'rate limited' }] }),
  );
  assert.equal(r.code, 0, r.text);
  assert.equal(kOf(r.text), 2, r.text);
  assert.match(r.text, /rpc counters: .*getTransaction calls=\d+ http429=0 rpcRateLimited=2 /, r.text);
});

test('HTTP 429 twice then OK: counted as http429', () => {
  const r = runCrowd(['--spend', 'SPEND1'], scenario({ failures: [{ method: 'getProgramAccounts', times: 2, kind: 'http429' }] }));
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /getProgramAccounts calls=3 http429=2 rpcRateLimited=0 fetchErrors=0 backoffMs=\d+ maxAttempt=3/, r.text);
});

test('a null tree transaction is UNREAD: exit 2, never a smaller crowd', () => {
  const s = scenario();
  s.txs.LEAF2 = null;
  const r = runCrowd(['--spend', 'SPEND1'], s);
  assert.equal(r.code, 2, r.text);
  assert.match(r.text, /UNREAD 1\b/, r.text);
  assert.doesNotMatch(r.text, /CROWD\s+k =/, r.text);
});

test('a truncated tree history is UNREAD: exit 2', () => {
  const s = scenario();
  s.sigs[TREE] = Array.from({ length: 12 }, (_, i) => ({ signature: `T${i}`, slot: 900 - i, blockTime: 4000 - i, err: null }));
  for (let i = 0; i < 12; i++) s.txs[`T${i}`] = { version: 'legacy', result: txOf(900 - i, 4000 - i, [PAYER, TREE], [leafLog(i)]) };
  const r = runCrowd(['--spend', 'SPEND1', '--history-cap', '5'], s);
  assert.equal(r.code, 2, r.text);
  assert.match(r.text, /UNREAD/, r.text);
});

test('--spends: one walk, and each k equals the single-spend run', () => {
  const single = {};
  for (const sig of ['SPEND1', 'SPEND2', 'SPEND3']) {
    const r = runCrowd(['--spend', sig], scenario());
    assert.equal(r.code, 0, `${sig}: ${r.text}`);
    single[sig] = kOf(r.text);
  }
  assert.deepEqual(single, { SPEND1: 2, SPEND2: 1, SPEND3: 1 });

  const r = runCrowd(['--spends', '<spends>', '--json', '<json>'], scenario());
  assert.equal(r.code, 0, r.text);
  const treeWalks = r.calls.filter((c) => c.method === 'getSignaturesForAddress' && c.params[0] === 'GGJQwEigkoSk3pzg6eiLtt1cu2kYfCtV5JewNJsMkNdi');
  assert.equal(treeWalks.length, 1, 'the tree history is listed once');
  assert.equal(r.calls.filter((c) => c.method === 'getProgramAccounts').length, 1, 'the nullifiers are listed once');
  for (const leaf of ['LEAF1', 'LEAF2', 'LEAF3']) {
    assert.equal(r.calls.filter((c) => c.method === 'getTransaction' && c.params[0] === leaf).length, 1, `${leaf} read once`);
  }
  assert.ok(r.json, 'the --json file is written');
  assert.equal(r.json.pool, POOL);
  assert.equal(r.json.truncated, false);
  assert.equal(r.json.unread, 0);
  assert.deepEqual(
    r.json.spends.map((s) => [s.sig, s.slot, s.leaves, s.spent, s.k, s.youngest_age_slots, s.youngest_age_s]),
    [
      ['SPEND1', 1000, 3, 1, single.SPEND1, 10, 4],
      ['SPEND2', 985, 2, 1, single.SPEND2, 5, 2],
      ['SPEND3', 1010, 3, 2, single.SPEND3, 20, 8],
    ],
  );
  assert.equal(typeof r.json.rpc?.getTransaction?.calls, 'number');
});

test('--json on a failed read still says why, and exit 2', () => {
  const s = scenario();
  s.txs.LEAF3 = null;
  const r = runCrowd(['--spends', '<spends>', '--json', '<json>'], s);
  assert.equal(r.code, 2, r.text);
  assert.equal(r.json?.unread, 1);
});

test('the RPC URL may come from an environment variable, never printed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'p01-crowd-env-'));
  try {
    const scenFile = join(dir, 'scenario.json');
    writeFileSync(scenFile, JSON.stringify(scenario()));
    const out = spawnSync(
      process.execPath,
      ['--import', PRELOAD, TOOL, '--spend', 'SPEND1', '--rpc-env', 'P01_TEST_RPC', '--min-interval-ms', '0'],
      {
        encoding: 'utf8',
        env: { ...process.env, P01_FAKE_RPC: scenFile, P01_TEST_RPC: 'http://127.0.0.1:9/?api-key=NOTAREALKEY0123' },
        timeout: 60_000,
      },
    );
    assert.equal(out.status, 0, `${out.stdout}${out.stderr}`);
    assert.doesNotMatch(`${out.stdout}${out.stderr}`, /NOTAREALKEY0123/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
