/**
 * node --test verify/deposit-walk.test.mjs
 *
 * deposit-walk.mjs run as a child against a fake RPC (a preload that replaces
 * fetch; scripts/bench/fixtures/probes/fake-rpc-preload.mjs). Nothing reaches a
 * network.
 *
 * Pinned (2026-09-23 bench fixes): a deposit and a funding transaction of
 * VERSION 1 are read. Before the fix both getTransaction calls asked for
 * version 0, the RPC answered -32015, and the walk died with exit 2 on exactly
 * the transactions the current client sends. Also: the RPC URL is printed as its
 * host only, so a URL carrying an API key never reaches a log.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, 'deposit-walk.mjs');
const PRELOAD = pathToFileURL(join(HERE, '..', 'scripts', 'bench', 'fixtures', 'probes', 'fake-rpc-preload.mjs')).href;

const WALLET = 'Wallet1111111111111111111111111111111111111';
const EPH = 'Ephemeral111111111111111111111111111111111';
const FUNDER = 'Funder11111111111111111111111111111111111111';
const POOL = '6NUS4E5PhQLxnYca6mCVGs3HcwXcgF1qEZtzm392jrBS';

const scenario = {
  txs: {
    DEPOSIT: {
      version: 1,
      result: { slot: 20, meta: { err: null, preBalances: [2e9, 0], postBalances: [1e9, 0] }, transaction: { message: { accountKeys: [EPH, POOL], instructions: [] } } },
    },
    FUND: {
      version: 1,
      result: {
        slot: 10,
        meta: { err: null, preBalances: [5e9, 0, 1], postBalances: [3e9, 2e9, 1] },
        transaction: { message: { accountKeys: [FUNDER, EPH, '11111111111111111111111111111111'], instructions: [] } },
      },
    },
  },
  sigs: {
    [WALLET]: [{ signature: 'W1', slot: 5, err: null }],
    [EPH]: [
      { signature: 'DEPOSIT', slot: 20, err: null },
      { signature: 'FUND', slot: 10, err: null },
    ],
    [FUNDER]: [
      { signature: 'FUND', slot: 10, err: null },
      { signature: 'F0', slot: 2, err: null },
    ],
  },
};

function walk(rpcUrl) {
  const dir = mkdtempSync(join(tmpdir(), 'deposit-walk-test-'));
  try {
    const scenFile = join(dir, 'scenario.json');
    writeFileSync(scenFile, JSON.stringify(scenario));
    const out = spawnSync(
      process.execPath,
      ['--import', PRELOAD, TOOL, '--wallet', WALLET, '--deposit', 'DEPOSIT', '--rpc', rpcUrl, '--pace', '0'],
      { encoding: 'utf8', env: { ...process.env, P01_FAKE_RPC: scenFile }, timeout: 60_000 },
    );
    return { code: out.status, text: `${out.stdout}${out.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a version-1 deposit and a version-1 funding transaction are read', () => {
  const r = walk('http://127.0.0.1:9/');
  assert.doesNotMatch(r.text, /-32015|not supported by the requesting client/, r.text);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /PASS {2}D1 {2}the deposit does not name your wallet/, r.text);
  assert.match(r.text, /funded by Funder1111/, r.text);
  assert.match(r.text, /PASS {2}D3 {2}the address that funded it/, r.text);
});

test('the RPC URL is printed as its host only', () => {
  const r = walk('http://127.0.0.1:9/?api-key=NOTAREALKEY0123');
  assert.doesNotMatch(r.text, /NOTAREALKEY0123/, r.text);
  assert.match(r.text, /deposit-walk — 127\.0\.0\.1:9/, r.text);
});
