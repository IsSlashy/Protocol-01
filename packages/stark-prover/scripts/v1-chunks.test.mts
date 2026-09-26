/**
 * v1-chunks.test.mts -- the 429 retry loop of the tx-v1 chunk uploader and the
 * per-sample fields live-timing.ts writes. node:test through tsx (the package's
 * vitest config only includes src/**):
 *
 *   node --import tsx --test packages/stark-prover/scripts/v1-chunks.test.mts
 *
 * No network: the kit RPC is a fake passed through `rpc`, the web3.js
 * connection is a fake whose getSignatureStatuses answers 'confirmed', and the
 * keys are generated in memory and never printed. The retry waits (2.5 s, 5 s)
 * run on node:test mock timers, so the suite takes well under a second of
 * waiting; a per-test timeout catches a wait that escaped the mock.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Keypair, type Connection } from '@solana/web3.js';
import { makeV1ChunkUploader } from './v1-chunks.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

/** 32 zero bytes in base58: a well-formed blockhash that no cluster will ever hand out. */
const FAKE_BLOCKHASH = '11111111111111111111111111111111';
/** Never contacted: every request goes to the fake `rpc`. Port 9 is on fetch's blocked-port list, so a bypassed seam fails locally with 'bad port'. */
const UNUSED_URL = 'http://127.0.0.1:9';

/** A kit-shaped RPC whose sendTransaction(...).send() throws the queued errors in turn, then resolves. */
function fakeRpc(failures: Error[]) {
  let sends = 0;
  const rpc = {
    getLatestBlockhash: () => ({
      send: async () => ({ context: { slot: 1n }, value: { blockhash: FAKE_BLOCKHASH, lastValidBlockHeight: 1_000n } }),
    }),
    sendTransaction: () => ({
      send: async () => {
        sends++;
        const e = failures.shift();
        if (e) throw e;
        return 'unused-signature';
      },
    }),
  };
  return { rpc, sends: () => sends };
}

/** A web3.js-shaped connection that reports every signature confirmed. */
const fakeConn = {
  getSignatureStatuses: async (sigs: string[]) => ({
    context: { slot: 1 },
    value: sigs.map(() => ({ slot: 1, confirmations: 1, err: null, confirmationStatus: 'confirmed' as const })),
  }),
} as unknown as Connection;

/** Drive the upload while advancing the mocked clock; setImmediate is left real so async work settles between ticks. */
async function drive<T>(t: TestContext, p: Promise<T>, tickMs: number, maxTicks = 40): Promise<T> {
  let settled = false;
  const tracked = p.finally(() => { settled = true; });
  tracked.catch(() => {});
  for (let i = 0; i < maxTicks && !settled; i++) {
    for (let k = 0; k < 20 && !settled; k++) await new Promise((r) => setImmediate(r));
    if (!settled) t.mock.timers.tick(tickMs);
  }
  return tracked;
}

function uploadArgs() {
  const payer = Keypair.generate();
  const buffer = Keypair.generate().publicKey;
  const programId = Keypair.generate().publicKey;
  // 100 bytes: one chunk, one transaction, so every send in the fake is a retry of the same chunk.
  const proof = new Uint8Array(100).fill(7);
  return { payer, buffer, programId, proof };
}

test('two 429 rejections: counted, waited 2,500 + 5,000 ms, one line each, then the chunk lands', { timeout: 5_000 }, async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeRpc([new Error('HTTP 429 Too many requests'), new Error('HTTP 429 Too many requests')]);
  const up = makeV1ChunkUploader({ rpcUrl: UNUSED_URL, rpc: f.rpc as never });
  const { payer, buffer, programId, proof } = uploadArgs();
  const lines: string[] = [];
  await drive(t, up.upload(fakeConn, proof, buffer, payer.publicKey, payer, programId, (s) => lines.push(s)), 2_500);
  assert.equal(f.sends(), 3, 'two rejected sends and one that resolved');
  assert.equal(up.stats.retries429, 2);
  assert.equal(up.stats.retryWaitMs, 7_500);
  const retryLines = lines.filter((l) => l.startsWith('retry 429'));
  assert.deepEqual(retryLines, ['retry 429 (attempt 1, wait 2500 ms)', 'retry 429 (attempt 2, wait 5000 ms)']);
  assert.equal(up.stats.resends, 0);
});

test('the waits themselves are unchanged: 2,500 ms of clock before the second send, 5,000 ms more before the third', { timeout: 5_000 }, async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeRpc([new Error('HTTP 429 Too many requests'), new Error('HTTP 429 Too many requests')]);
  const up = makeV1ChunkUploader({ rpcUrl: UNUSED_URL, rpc: f.rpc as never });
  const { payer, buffer, programId, proof } = uploadArgs();
  let done = false;
  const p = up.upload(fakeConn, proof, buffer, payer.publicKey, payer, programId, () => {}).finally(() => { done = true; });
  // Signing runs on real WebCrypto, so the opening send takes an unknown number of turns: wait for it, bounded.
  for (let k = 0; k < 5_000 && f.sends() === 0; k++) await new Promise((r) => setImmediate(r));
  const settle = async () => { for (let k = 0; k < 200; k++) await new Promise((r) => setImmediate(r)); };
  await settle();
  assert.equal(f.sends(), 1);
  t.mock.timers.tick(2_499); await settle();
  assert.equal(f.sends(), 1, 'second send before 2,500 ms');
  t.mock.timers.tick(1); await settle();
  assert.equal(f.sends(), 2);
  t.mock.timers.tick(4_999); await settle();
  assert.equal(f.sends(), 2, 'third send before 5,000 more ms');
  t.mock.timers.tick(1); await settle();
  assert.equal(f.sends(), 3);
  await p;
  assert.ok(done);
});

test('without onProgress the retry line goes to the console', { timeout: 5_000 }, async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const logged: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
  const f = fakeRpc([new Error('429 Too Many Requests')]);
  const up = makeV1ChunkUploader({ rpcUrl: UNUSED_URL, rpc: f.rpc as never });
  const { payer, buffer, programId, proof } = uploadArgs();
  await drive(t, up.upload(fakeConn, proof, buffer, payer.publicKey, payer, programId), 2_500);
  assert.equal(up.stats.retries429, 1);
  assert.equal(up.stats.retryWaitMs, 2_500);
  assert.deepEqual(logged.filter((l) => l.includes('retry 429')), ['retry 429 (attempt 1, wait 2500 ms)']);
});

test('four 429 rejections: same four attempts, same waits, then the last error is thrown', { timeout: 5_000 }, async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const errs = [1, 2, 3, 4].map((i) => new Error(`HTTP 429 Too many requests #${i}`));
  const f = fakeRpc([...errs]);
  const up = makeV1ChunkUploader({ rpcUrl: UNUSED_URL, rpc: f.rpc as never });
  const { payer, buffer, programId, proof } = uploadArgs();
  const lines: string[] = [];
  await assert.rejects(
    drive(t, up.upload(fakeConn, proof, buffer, payer.publicKey, payer, programId, (s) => lines.push(s)), 2_500),
    (e: unknown) => e === errs[3],
  );
  assert.equal(f.sends(), 4);
  assert.equal(up.stats.retries429, 4);
  assert.equal(up.stats.retryWaitMs, 2_500 + 5_000 + 7_500 + 10_000);
  assert.equal(lines.filter((l) => l.startsWith('retry 429')).length, 4);
});

test('a non-429 error is thrown at once: no wait, no retry, no line', { timeout: 5_000 }, async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const boom = new Error('HTTP 500 Internal Server Error');
  const f = fakeRpc([boom]);
  const up = makeV1ChunkUploader({ rpcUrl: UNUSED_URL, rpc: f.rpc as never });
  const { payer, buffer, programId, proof } = uploadArgs();
  const lines: string[] = [];
  // The clock is never advanced: a retry wait would hang until the test timeout.
  await assert.rejects(up.upload(fakeConn, proof, buffer, payer.publicKey, payer, programId, (s) => lines.push(s)), (e: unknown) => e === boom);
  assert.equal(f.sends(), 1);
  assert.equal(up.stats.retries429, 0);
  assert.equal(up.stats.retryWaitMs, 0);
  assert.equal(lines.filter((l) => l.startsWith('retry 429')).length, 0);
});

test('live-timing --dry-run lists the per-sample epoch window and the two 429 counters', { timeout: 120_000 }, () => {
  // Proves one C6 proof locally with the shipped blob; --dry-run sends nothing and opens no connection.
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'packages/stark-prover/scripts/live-timing.ts', '--dry-run', '--circuit', '6'], {
    cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' },
  });
  assert.equal(r.status, 0, `live-timing --dry-run exited ${r.status}: ${r.stderr}`);
  const line = r.stdout.split('\n').find((l) => l.trim().startsWith('sample fields'));
  assert.ok(line, `no 'sample fields' line in:\n${r.stdout}`);
  const fields = line.trim().replace(/^sample fields\s+/, '').split(/,\s*/);
  for (const k of ['start_epoch_ms', 'stop_epoch_ms', 'retries_429', 'retry_wait_ms', 'pipeline_ms', 'prove_ms', 'v1']) {
    assert.ok(fields.includes(k), `sample fields lack ${k}: ${line}`);
  }
  assert.match(r.stdout, /epoch clock\s+performance\.timeOrigin \+ performance\.now\(\)/);
});
