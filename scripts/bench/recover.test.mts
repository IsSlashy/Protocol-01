/**
 * node --import tsx --test scripts/bench/recover.test.mts
 *
 * The note-recovery tool (recover.mts + recover-common.mts + the harness
 * apps/web/lib/privacy/pool/liveRecoverNotes.test.ts), with no network: every
 * Connection here is a mock, and the mock THROWS on any send, so a test that
 * reaches a send in report mode fails instead of spending.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Keypair, PublicKey } from '@solana/web3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import nacl from 'tweetnacl';

import {
  HARNESS_PAYEE_TAG,
  FLOOR_MARGIN_LAMPORTS,
  deriveHarnessKeypair,
  floorRefusal,
  loadBenchKey,
  floatModel,
  fundShortfall,
  parseJournal,
  planRecovery,
  publicJournalFields,
  publicLine,
  recoverableNotes,
  expectedReturnLamports,
  type JournalEntry,
} from './recover-common.mts';
import { parseRecoverArgs, parseHarnessOutput, runRecover, type HarnessMode } from './recover.mts';
import { sendRecoveryBatch } from './recover-common.mts';
import { DEVNET_GENESIS_HASH } from './live.mts';
import { buildDerivationMessage } from '../../apps/web/lib/privacy/message.ts';
import { derivePoolSeeds } from '../../apps/web/lib/privacy/pool/seedDerivation.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p: string) => readFileSync(path.join(ROOT, p), 'utf8');
const SHIELD = 'apps/web/lib/privacy/pool/liveDevnetShield.test.ts';
const UNSHIELD = 'apps/web/lib/privacy/pool/liveDevnetUnshieldV4.test.ts';
const RECOVER = 'apps/web/lib/privacy/pool/liveRecoverNotes.test.ts';

/** Every property a leak would take: an api-key query, a 64-number key array, a leaf number, a job id with a leaf. */
function assertPublic(lines: string[], secretKey?: Uint8Array) {
  for (const l of lines) {
    assert.doesNotMatch(l, /api-key=(?!<redacted>)/i, `api key in: ${l}`);
    assert.doesNotMatch(l, /\[\s*\d{1,3}(\s*,\s*\d{1,3}){63}\s*\]/, `64-number array in: ${l}`);
    assert.doesNotMatch(l, /\bleaf(?:\s*index)?\s*[:#=]?\s*\d/i, `leaf number in: ${l}`);
    assert.doesNotMatch(l, /"leaf"\s*:\s*-?\d/, `leaf field in: ${l}`);
    assert.doesNotMatch(l, /\b(?:un)?shield(?:-v\d)?:[1-9A-HJ-NP-Za-km-z]{32,44}:\d+/, `job id with a leaf in: ${l}`);
    assert.doesNotMatch(l, /\bsubscribe(?:-v\d)?:[1-9A-HJ-NP-Za-km-z]{32,44}:\d+/, `job id with a leaf in: ${l}`);
    if (secretKey) assert.ok(!l.includes(Array.from(secretKey).join(',')), 'secret key bytes printed');
  }
}

// ------------------------------------------------------------ mock chain
interface MockOpts { genesis?: string; balances?: Record<string, number> }
function mockConnection(o: MockOpts = {}) {
  const calls: string[] = [];
  const balances = { ...(o.balances ?? {}) };
  const refuse = (what: string) => () => { calls.push(what); throw new Error(`mock: ${what} is not allowed in this test`); };
  const conn = {
    calls,
    balances,
    getGenesisHash: async () => { calls.push('getGenesisHash'); return o.genesis ?? DEVNET_GENESIS_HASH; },
    getBalance: async (pk: PublicKey) => { calls.push('getBalance'); return balances[pk.toBase58()] ?? 0; },
    sendTransaction: refuse('sendTransaction'),
    sendRawTransaction: refuse('sendRawTransaction'),
    sendEncodedTransaction: refuse('sendEncodedTransaction'),
    requestAirdrop: refuse('requestAirdrop'),
  };
  return conn;
}

const walletKp = Keypair.fromSeed(sha256(utf8ToBytes('recover.test wallet, a throwaway')));
const payeeKp = deriveHarnessKeypair(walletKp.secretKey, HARNESS_PAYEE_TAG);
const FLOAT = { raw: 691_000_000, min: 700_000_000, max: 740_000_000 };
function reportOut(count: number, extra = '') {
  return [
    ' RUN  v3 apps/web',
    extra,
    `RECOVER-REPORT ${JSON.stringify({ count, total_lamports: count * 1e9, wallet_lamports: 40e9, float_model: FLOAT, notes: Array.from({ length: count }, (_, i) => ({ ordinal: i + 1, float_min: FLOAT.min, float_max: FLOAT.max })), complete: true })}`,
    ' Test Files  1 passed (1)',
  ].join('\n');
}

// ------------------------------------------------------------ identity
test('the identity message: the same fields and signing both harnesses use', () => {
  const field = (src: string, name: string) => {
    const m = new RegExp(`buildDerivationMessage\\(\\{[\\s\\S]*?${name}:\\s*([^,\\n]+),`).exec(src);
    assert.ok(m, `${name} not found in a buildDerivationMessage call`);
    return m[1]!.trim();
  };
  const srcs = [read(SHIELD), read(UNSHIELD), read(RECOVER)];
  for (const name of ['walletPubkey', 'origin', 'chainTag']) {
    const vals = srcs.map((s) => field(s, name));
    assert.deepEqual(new Set(vals).size, 1, `${name} differs: ${vals.join(' | ')}`);
  }
  assert.equal(field(read(RECOVER), 'origin'), "'http://localhost:3000'");
  assert.equal(field(read(RECOVER), 'chainTag'), "'solana:devnet'");
  const sign = /nacl\.sign\.detached\(\s*new TextEncoder\(\)\.encode\(message\),\s*wallet\.secretKey,?\s*\)/;
  for (const s of srcs) assert.match(s, sign);
  assert.match(read(RECOVER), /kind: 'poolDeriveIdentity', meta, signature: Array\.from\(signature\)/);
  assert.match(read(RECOVER), /const meta = 'live-devnet-recover';/);
});

test('two metas with the same signature reach the same identity (meta is only a map key)', () => {
  const message = buildDerivationMessage({ walletPubkey: walletKp.publicKey.toBase58(), origin: 'http://localhost:3000', chainTag: 'solana:devnet' });
  const sig = nacl.sign.detached(new TextEncoder().encode(message), walletKp.secretKey);
  const a = derivePoolSeeds(sig.slice());
  const b = derivePoolSeeds(sig.slice());
  assert.deepEqual(Buffer.from(a.active), Buffer.from(b.active));
  // The worker's derivation takes no meta: setPoolSeed keys the map by it and derives from the signature alone.
  const handlers = read('apps/web/lib/privacy/worker/poolHandlers.ts');
  assert.match(handlers, /export function setPoolSeed\(meta: string, signature: Uint8Array, passphrase\?: string \| null\): void \{/);
  assert.match(handlers, /poolSeeds\.set\(meta, derivePoolSeeds\(signature, passphrase \?\? armedPassphrase\)\);/);
  assert.match(read('apps/web/lib/privacy/pool/seedDerivation.ts'), /export function derivePoolSeeds\(\s*signature: Uint8Array,\s*passphrase\?: string \| null,\s*\): PoolSeedSet/);
  // And the metas the deposit and withdrawal harnesses use are different strings, which is why this matters.
  assert.match(read(SHIELD), /const meta = 'live-devnet-shield';/);
  assert.match(read(UNSHIELD), /const meta = 'live-devnet-unshield-v4';/);
});

test('the payee is the withdrawal harness payee and is not the wallet', () => {
  const src = read(UNSHIELD);
  const m = /const payeeSeed = sha256\(concatBytes\(\s*wallet\.secretKey\.slice\(0, 32\), utf8ToBytes\('([^']+)'\),?\s*\)\);\s*const payeeKp = Keypair\.fromSeed\(payeeSeed\);/.exec(src);
  assert.ok(m, 'the payee derivation in liveDevnetUnshieldV4.test.ts moved');
  assert.equal(m[1], HARNESS_PAYEE_TAG);
  const independent = Keypair.fromSeed(sha256(concatBytes(walletKp.secretKey.slice(0, 32), utf8ToBytes('p01:v4-harness-payee:v1'))));
  assert.equal(payeeKp.publicKey.toBase58(), independent.publicKey.toBase58());
  assert.notEqual(payeeKp.publicKey.toBase58(), walletKp.publicKey.toBase58());
  assert.match(read(RECOVER), /deriveHarnessKeypair\(wallet\.secretKey, HARNESS_PAYEE_TAG\)/);
  assert.match(read(RECOVER), /recipient: payee\.toBase58\(\),\s*ownerPubkey: wallet\.publicKey\.toBase58\(\),/);
});

// ------------------------------------------------------------ planner
const notes = [
  { leafIndex: 11, spent: false, spentChecked: true },
  { leafIndex: 12, spent: true, spentChecked: true },
  { leafIndex: 13, spent: false, spentChecked: false },
  { leafIndex: 14, spent: false },
  { leafIndex: 15, spent: false, spentChecked: true },
  { leafIndex: 16, spent: false, spentChecked: true },
];

test('the planner keeps only unspent, checked notes and never plans a shield', () => {
  assert.deepEqual(recoverableNotes(notes).map((n) => n.leafIndex), [11, 14, 15, 16]);
  const plan = planRecovery(notes, parseJournal(''), 3);
  assert.deepEqual(plan.map((p) => p.leafIndex), [11, 14, 15]);
  for (const p of plan) assert.equal(p.action, 'unshield');
  assert.deepEqual(planRecovery([], parseJournal(''), 5), []);
  assert.deepEqual(planRecovery(notes, parseJournal(''), 0), []);
});

test('liveRecoverNotes.test.ts never shields, is inert by default, and prints no job id or leaf', () => {
  const src = read(RECOVER);
  assert.ok(!src.includes('poolShieldPrepare'), 'the recovery harness names poolShieldPrepare');
  assert.ok(!src.includes('poolShieldExecute'), 'the recovery harness names poolShieldExecute');
  assert.match(src, /describe\.skipIf\(process\.env\.P01_LIVE_RECOVER !== '1'\)/);
  assert.match(src, /^import '\.\/liveWorkerShim';$/m);
  assert.ok(!/\$\{[^}]*jobId[^}]*\}/.test(src), 'a template prints a job id');
  assert.ok(!/\$\{[^}]*leafIndex[^}]*\}/.test(src), 'a template prints a leaf index');
  assert.ok(!/1\.8e9|1_800_000_000/.test(src), 'the 1.8 SOL floor of the withdrawal harness does not belong here');
  assert.match(src, /expect\(prep\.version\)\.toBe\('v4'\)/);
});

test('shortfall funding: only what the ephemeral lacks', () => {
  assert.equal(fundShortfall(700_000_000, 0), 700_000_000);
  assert.equal(fundShortfall(700_000_000, 250_000_000), 450_000_000);
  assert.equal(fundShortfall(700_000_000, 700_000_000), 0);
  assert.equal(fundShortfall(700_000_000, 900_000_000), 0);
});

test('the journal resumes: a landed note is skipped, a crash between fund and execute never funds twice', () => {
  const landed: JournalEntry = { stage: 'landed', ordinal: 1, spend_sig: 'S1', fund_sig: 'F1', required: 700e6, funded: 700e6, wallet_before: 1, wallet_after: 1, payee_before: 0, payee_after: 995e6, leaf: 11 };
  const fundedOnly: JournalEntry = { stage: 'funded', ordinal: 2, spend_sig: null, fund_sig: 'F2', required: 710e6, funded: 710e6, wallet_before: 1, wallet_after: 1, payee_before: 995e6, payee_after: null, leaf: 14 };
  // A crash mid-write leaves a torn last line: it is ignored, not fatal.
  const text = `${JSON.stringify(landed)}\n${JSON.stringify(fundedOnly)}\n{"stage":"land`;
  const j = parseJournal(text);
  assert.ok(j.landed.has(11));
  assert.equal(j.funded.get(14), 710e6);
  assert.equal(j.largestRequired, 710e6);
  assert.equal(j.torn, 1);
  // The scan may still call leaf 11 unspent (an RPC behind the spend): the journal wins.
  assert.deepEqual(planRecovery(notes, j, 5).map((p) => p.leafIndex), [14, 15, 16]);
  assert.equal(planRecovery(notes, j, 5)[0]!.resumed, true);
  // Resumed: the ephemeral still holds what the crashed run funded, so nothing is sent again,
  // even when the new prepare's jittered float is lower.
  assert.equal(fundShortfall(700e6, 710e6), 0);
  assert.equal(fundShortfall(710e6, 710e6), 0);
  // The public copy of a journal line carries no leaf.
  const pub = publicJournalFields(landed);
  assert.equal('leaf' in pub, false);
  assert.equal(pub.spend_sig, 'S1');
});

test('the float floor: refuse below the largest float seen + 0.01 SOL', () => {
  assert.equal(FLOOR_MARGIN_LAMPORTS, 10_000_000);
  assert.equal(floorRefusal(750_000_000, 740_000_000), null);
  assert.match(floorRefusal(749_999_999, 740_000_000) ?? '', /float/);
  const m = floatModel({ rent: 686_000_000, nullifierRent: 2_000_000, feeBudget: 4_000_000, step: 10_000_000, maxExtraSteps: 4 });
  assert.deepEqual(m, { raw: 692_000_000, min: 700_000_000, max: 740_000_000 });
  assert.equal(floatModel({ rent: 686_000_001, nullifierRent: 2_000_000, feeBudget: 4_000_000, step: 10_000_000, maxExtraSteps: 4 }).min, 700_000_000);
});

test('expected return: 0.995 per note minus the measured key cost per withdrawal', () => {
  assert.equal(expectedReturnLamports(0), 0);
  assert.equal(expectedReturnLamports(28), 28 * (995_000_000 - 1_015_020) - 5_000);
});

// ------------------------------------------------------------ public output
test('no output line holds an api-key query, a 64-number key array, a leaf number or a job id', () => {
  const pool = 'Ha1pRgmNQ4Wm3hTFy7sGjWh5Qm2PyLtMypc3V2A9ZAhz';
  const lines = [
    `job unshield-v4:${pool}:117:3bvsmjw8R9F5LxyEYCpA27mNi6hWJq6rWq115wFUo7Gf`,
    `route: v4 | job unshield-v4:${pool}:117 | float 700000000`,
    `subscribe-v4:${pool}:42 ready`,
    'reusing unspent note at leaf 117',
    'note at leaf index 33 is spent',
    '{"leafIndex":117,"leaf":117}',
    'rpc https://devnet.helius-rpc.com/?api-key=0123456789abcdef failed',
    `key ${JSON.stringify(Array.from(walletKp.secretKey))}`,
  ].map((l) => publicLine(l, ['https://devnet.helius-rpc.com/?api-key=0123456789abcdef']));
  assertPublic(lines, walletKp.secretKey);
  assert.match(lines[0]!, /3bvsmjw8R9F5LxyEYCpA27mNi6hWJq6rWq115wFUo7Gf/, 'a public key is kept');
});

// ------------------------------------------------------------ recover.mts
test('arguments: report by default, batches of 5', () => {
  const a = parseRecoverArgs(['--key', 'k.json', '--cluster', 'devnet', '--rpc-env', 'P01_BENCH_RPC']);
  assert.equal(a.send, false);
  assert.equal(a.batch, 5);
  assert.equal(parseRecoverArgs(['--send', '--batch', '3']).batch, 3);
  assert.equal(parseRecoverArgs(['--send']).send, true);
  assert.throws(() => parseRecoverArgs(['--batch', '0']), /--batch/);
});

test('the harness output parser reads the report and the landed lines', () => {
  const p = parseHarnessOutput(`${reportOut(2)}\nRECOVER-LANDED {"ordinal":1,"spend_sig":"S"}\nRECOVER-DONE {"landed":1,"remaining_in_batch":0}\n`);
  assert.equal(p.report?.count, 2);
  assert.equal(p.landed.length, 1);
  assert.equal(p.done?.landed, 1);
  assert.equal(parseHarnessOutput('garbage').report, null);
});

function recorder() {
  const lines: string[] = [];
  return { lines, log: (s: string) => { for (const l of s.split('\n')) lines.push(l); } };
}

test('report mode: one harness run in report mode and zero sends', async () => {
  const conn = mockConnection({ balances: { [walletKp.publicKey.toBase58()]: 40e9, [payeeKp.publicKey.toBase58()]: 995_000_000 } });
  const modes: HarnessMode[] = [];
  const r = recorder();
  const res = await runRecover({
    connection: conn as never, wallet: walletKp.publicKey, payee: payeeKp, send: false, batch: 5, log: r.log,
    runHarness: async (mode) => { modes.push(mode); return { code: 0, out: reportOut(28, `job unshield-v4:Ha1pRgmNQ4Wm3hTFy7sGjWh5Qm2PyLtMypc3V2A9ZAhz:117 at leaf 117`) }; },
    secrets: [],
  });
  assert.deepEqual(modes, ['report']);
  assert.equal(res.unspent, 28);
  assert.equal(res.sent, false);
  assert.ok(!conn.calls.some((c) => /^send|requestAirdrop/.test(c)), `a send was attempted: ${conn.calls.join(',')}`);
  assert.ok(r.lines.some((l) => /28 unspent/.test(l)));
  assert.ok(r.lines.some((l) => /expected return/i.test(l)));
  assertPublic(r.lines, walletKp.secretKey);
});

test('a non-devnet genesis hash is refused before any harness run', async () => {
  const conn = mockConnection({ genesis: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' });
  let ran = 0;
  await assert.rejects(runRecover({
    connection: conn as never, wallet: walletKp.publicKey, payee: payeeKp, send: true, batch: 5, log: () => {},
    runHarness: async () => { ran++; return { code: 0, out: reportOut(1) }; }, secrets: [],
  }), /genesis/);
  assert.equal(ran, 0);
});

test('--send below the float floor is refused, before any batch', async () => {
  const conn = mockConnection({ balances: { [walletKp.publicKey.toBase58()]: FLOAT.max + FLOOR_MARGIN_LAMPORTS - 1 } });
  const modes: HarnessMode[] = [];
  await assert.rejects(runRecover({
    connection: conn as never, wallet: walletKp.publicKey, payee: payeeKp, send: true, batch: 5, log: () => {},
    runHarness: async (mode) => { modes.push(mode); return { code: 0, out: reportOut(3) }; }, secrets: [],
  }), /float/);
  assert.deepEqual(modes, ['report']);
});

test('send: batches until 0 unspent, a crash costs one batch, then the payee is swept', async () => {
  const conn = mockConnection({ balances: { [walletKp.publicKey.toBase58()]: 40e9, [payeeKp.publicKey.toBase58()]: 0 } });
  let unspent = 7;
  const seq: string[] = [];
  let sendRuns = 0;
  const swept: number[] = [];
  const res = await runRecover({
    connection: conn as never, wallet: walletKp.publicKey, payee: payeeKp, send: true, batch: 5, log: () => {},
    runHarness: async (mode, max) => {
      seq.push(`${mode}:${max}`);
      if (mode === 'report') return { code: 0, out: reportOut(unspent) };
      sendRuns++;
      if (sendRuns === 1) return { code: 3221225477, out: 'native crash' }; // 0xC0000005
      const k = Math.min(max, unspent);
      unspent -= k;
      conn.balances[payeeKp.publicKey.toBase58()] = (7 - unspent) * 995_000_000;
      return { code: 0, out: Array.from({ length: k }, (_, i) => `RECOVER-LANDED {"ordinal":${i + 1},"spend_sig":"sig${i}"}`).join('\n') };
    },
    sweep: async (_c, from, _to, o) => { assert.equal(o.send, true); assert.equal(from.publicKey.toBase58(), payeeKp.publicKey.toBase58()); swept.push(1); return { from: from.publicKey.toBase58(), to: walletKp.publicKey.toBase58(), balance: 7 * 995e6, amount: 7 * 995e6 - 5000, signature: 'SWEEP' }; },
    secrets: [],
  });
  assert.deepEqual(seq, ['report:0', 'send:5', 'report:0', 'send:5', 'report:0', 'send:5', 'report:0']);
  assert.equal(res.unspent, 0);
  assert.equal(res.failedBatches, 1);
  assert.equal(res.landed, 7);
  assert.equal(swept.length, 1);
});

test('send: three failed batches in a row stop the tool (and the payee is still swept)', async () => {
  const conn = mockConnection({ balances: { [walletKp.publicKey.toBase58()]: 40e9 } });
  const seq: string[] = [];
  let swept = 0;
  const res = await runRecover({
    connection: conn as never, wallet: walletKp.publicKey, payee: payeeKp, send: true, batch: 5, log: () => {},
    runHarness: async (mode, max) => { seq.push(`${mode}:${max}`); return mode === 'report' ? { code: 0, out: reportOut(4) } : { code: 1, out: 'test failed' }; },
    sweep: async (_c, from) => { swept++; return { from: from.publicKey.toBase58(), to: '', balance: 0, amount: 0, signature: null }; },
    secrets: [],
  });
  assert.equal(seq.filter((s) => s.startsWith('send')).length, 3);
  assert.equal(res.stoppedAfterFailures, true);
  assert.equal(res.unspent, 4);
  assert.equal(swept, 1);
});

test('a failed report scan in send mode stops without sending', async () => {
  const conn = mockConnection({ balances: { [walletKp.publicKey.toBase58()]: 40e9 } });
  const seq: string[] = [];
  await assert.rejects(runRecover({
    connection: conn as never, wallet: walletKp.publicKey, payee: payeeKp, send: true, batch: 5, log: () => {},
    runHarness: async (mode) => { seq.push(mode); return { code: 1, out: 'scan failed' }; }, secrets: [],
  }), /report/);
  assert.deepEqual(seq, ['report']);
});

// ------------------------------------------------------------ the key main() loads
test('the key main() loads still derives the harness payee and still signs', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'styx-recover-keytest-'));
  try {
    const file = path.join(dir, 'throwaway-key.json');
    writeFileSync(file, JSON.stringify(Array.from(walletKp.secretKey)));
    const fileBytes = Uint8Array.from(JSON.parse(readFileSync(file, 'utf8')) as number[]);
    const loaded = loadBenchKey(file);
    assert.equal(loaded.publicKey.toBase58(), walletKp.publicKey.toBase58());
    // Checked without printing any byte: a failure names public keys only.
    assert.ok(loaded.secretKey.slice(0, 32).some((b) => b !== 0), 'the loaded Keypair holds a zeroed secret');
    assert.equal(deriveHarnessKeypair(loaded.secretKey, HARNESS_PAYEE_TAG).publicKey.toBase58(), deriveHarnessKeypair(fileBytes, HARNESS_PAYEE_TAG).publicKey.toBase58());
    const msg = utf8ToBytes('recover key loading check');
    assert.ok(nacl.sign.detached.verify(msg, nacl.sign.detached(msg, loaded.secretKey), loaded.publicKey.toBytes()), 'the loaded key cannot sign');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recover.mts main() loads the key through loadBenchKey and derives the payee from it', () => {
  const src = read('scripts/bench/recover.mts');
  assert.match(src, /const wallet = loadBenchKey\(ctx\.keyPath\);\s*const payee = deriveHarnessKeypair\(wallet\.secretKey, HARNESS_PAYEE_TAG\);/);
  assert.ok(!/\.fill\(0\)/.test(src), 'recover.mts zeroes a buffer itself: the key buffer belongs to loadBenchKey');
});

test('send: the wallet falls below the float floor between batches, so the next batch is not run (and the payee is still swept)', async () => {
  const conn = mockConnection({ balances: { [walletKp.publicKey.toBase58()]: 40e9 } });
  const seq: string[] = [];
  let unspentLeft = 9;
  let swept = 0;
  const lines: string[] = [];
  const res = await runRecover({
    connection: conn as never, wallet: walletKp.publicKey, payee: payeeKp, send: true, batch: 5, log: (l) => lines.push(l),
    runHarness: async (mode, max) => {
      seq.push(`${mode}:${max}`);
      if (mode === 'report') return { code: 0, out: reportOut(unspentLeft) };
      unspentLeft -= 5;
      // The batch spent the key down: below FLOAT.max + 0.01 SOL.
      conn.balances[walletKp.publicKey.toBase58()] = FLOAT.max + FLOOR_MARGIN_LAMPORTS - 1;
      return { code: 0, out: Array.from({ length: 5 }, (_, i) => `RECOVER-LANDED {"ordinal":${i + 1},"spend_sig":"sig${i}"}`).join('\n') };
    },
    sweep: async (_c, from) => { swept++; return { from: from.publicKey.toBase58(), to: '', balance: 0, amount: 0, signature: null }; },
    secrets: [],
  });
  assert.deepEqual(seq, ['report:0', 'send:5', 'report:0']);
  assert.equal(res.unspent, 4);
  assert.equal(res.landed, 5);
  assert.equal(swept, 1);
  assert.ok(lines.some((l) => /batch 2: .*float/.test(l)), 'the stop is not reported');
});

// ------------------------------------------------------------ the harness send loop
// liveRecoverNotes.test.ts hands its per-note loop to sendRecoveryBatch
// (recover-common.mts) with the worker's handlePoolRequest behind prepare and
// execute. These tests drive that loop with a mocked chain and worker; the
// source pins after them check the harness wires the real ones in.
interface ChainSim {
  balances: Map<string, number>;
  funds: Array<{ to: string; lamports: number }>;
  prepares: number[];
  executes: string[];
  journal: string[];
  lines: string[];
}
const WALLET = walletKp.publicKey.toBase58();
const PAYEE = payeeKp.publicKey.toBase58();
const ephOf = (leaf: number) => Keypair.fromSeed(sha256(utf8ToBytes(`recover.test ephemeral ${leaf}`))).publicKey.toBase58();

function simChain(o: { wallet?: number; eph?: Record<number, number>; required?: (leaf: number) => number; version?: string; executeFails?: (leaf: number) => boolean; onFund?: (s: ChainSim) => void } = {}) {
  const s: ChainSim = { balances: new Map([[WALLET, o.wallet ?? 40e9], [PAYEE, 0]]), funds: [], prepares: [], executes: [], journal: [], lines: [] };
  for (const [leaf, l] of Object.entries(o.eph ?? {})) s.balances.set(ephOf(Number(leaf)), l);
  const jobLeaf = new Map<string, number>();
  const deps = {
    wallet: WALLET,
    payee: PAYEE,
    getBalance: async (addr: string) => s.balances.get(addr) ?? 0,
    prepare: async (leafIndex: number) => {
      s.prepares.push(leafIndex);
      const jobId = `unshield-v4:Ha1pRgmNQ4Wm3hTFy7sGjWh5Qm2PyLtMypc3V2A9ZAhz:${leafIndex}`;
      jobLeaf.set(jobId, leafIndex);
      return { version: o.version ?? 'v4', jobId, ephemeralPubkey: ephOf(leafIndex), requiredLamports: o.required?.(leafIndex) ?? 700_000_000 };
    },
    fund: async (to: string, lamports: number) => {
      s.funds.push({ to, lamports });
      s.balances.set(WALLET, (s.balances.get(WALLET) ?? 0) - lamports - 5_000);
      s.balances.set(to, (s.balances.get(to) ?? 0) + lamports);
      o.onFund?.(s);
      return `FUND${s.funds.length}`;
    },
    execute: async (jobId: string) => {
      const leaf = jobLeaf.get(jobId)!;
      if (o.executeFails?.(leaf)) throw new Error('native crash mid-upload');
      s.executes.push(jobId);
      s.balances.set(PAYEE, (s.balances.get(PAYEE) ?? 0) + 995_000_000);
      s.balances.set(WALLET, (s.balances.get(WALLET) ?? 0) + (s.balances.get(ephOf(leaf)) ?? 0) - 2_000_000);
      s.balances.set(ephOf(leaf), 0);
      return { txSig: `SPEND${leaf}` };
    },
    appendJournal: (line: string) => { s.journal.push(line); },
    log: (line: string) => { for (const l of line.split('\n')) s.lines.push(l); },
  };
  return { s, deps };
}
const unspentNotes = (...leaves: number[]) => leaves.map((leafIndex) => ({ leafIndex, spent: false, spentChecked: true }));

test('send loop: a fresh note is funded the full float, a resumed one only what its ephemeral lacks, a full one not at all', async () => {
  const { s, deps } = simChain({ eph: { 12: 250_000_000, 13: 900_000_000 } });
  const r = await sendRecoveryBatch({ ...deps, notes: unspentNotes(11, 12, 13), journalText: '', max: 5, modelMax: FLOAT.max });
  assert.equal(r.landed, 3);
  assert.deepEqual(s.funds, [{ to: ephOf(11), lamports: 700_000_000 }, { to: ephOf(12), lamports: 450_000_000 }]);
  assert.equal(s.executes.length, 3);
});

test('send loop: a crash between fund and execute, then a resumed run, never funds twice', async () => {
  const crashed = simChain({ executeFails: (leaf) => leaf === 14 });
  await assert.rejects(sendRecoveryBatch({ ...crashed.deps, notes: unspentNotes(14), journalText: '', max: 5, modelMax: FLOAT.max }), /native crash/);
  assert.equal(crashed.s.funds.length, 1);
  const j = parseJournal(crashed.s.journal.join(''));
  assert.equal(j.funded.get(14), 700_000_000);
  // The next batch: the ephemeral still holds what the crashed run sent; its prepare jitters one step higher.
  const second = simChain({ eph: { 14: 700_000_000 }, required: () => 710_000_000 });
  const r = await sendRecoveryBatch({ ...second.deps, notes: unspentNotes(14), journalText: crashed.s.journal.join(''), max: 5, modelMax: FLOAT.max });
  assert.equal(r.landed, 1);
  assert.deepEqual(second.s.funds, [{ to: ephOf(14), lamports: 10_000_000 }]);
});

test('send loop: a note the journal says landed is not planned again, even when the scan still reads it unspent', async () => {
  const landed = { stage: 'landed', ordinal: 1, spend_sig: 'S', fund_sig: 'F', required: 7e8, funded: 7e8, wallet_before: 1, wallet_after: 1, payee_before: 0, payee_after: 1, leaf: 11 };
  const { s, deps } = simChain();
  const r = await sendRecoveryBatch({ ...deps, notes: unspentNotes(11, 15), journalText: `${JSON.stringify(landed)}\n`, max: 5, modelMax: FLOAT.max });
  assert.deepEqual(s.prepares, [15]);
  assert.equal(r.landed, 1);
});

test('send loop: the per-note floor refuses before funding when the wallet falls below the largest float + 0.01 SOL', async () => {
  // The upfront check passes; note 16's prepare asks more than the wallet then holds (1.5 SOL less note 15's fees).
  const big = simChain({ wallet: 1_500_000_000, required: (leaf) => (leaf === 16 ? 1_600_000_000 : 700_000_000) });
  await assert.rejects(sendRecoveryBatch({ ...big.deps, notes: unspentNotes(15, 16), journalText: '', max: 5, modelMax: FLOAT.max }), /float/);
  assert.deepEqual(big.s.funds.map((f) => f.to), [ephOf(15)]);
  assert.equal(big.s.executes.length, 1);
  // A wallet that drains while the batch runs (only note 17's float residue comes back): the second note is refused, not funded.
  const drain = simChain({ wallet: 2e9, onFund: (s) => s.balances.set(WALLET, 0) });
  await assert.rejects(sendRecoveryBatch({ ...drain.deps, notes: unspentNotes(17, 18), journalText: '', max: 5, modelMax: FLOAT.max }), /float/);
  assert.equal(drain.s.funds.length, 1);
});

test('send loop: the upfront floor refuses before any prepare', async () => {
  const { s, deps } = simChain({ wallet: FLOAT.max + FLOOR_MARGIN_LAMPORTS - 1 });
  await assert.rejects(sendRecoveryBatch({ ...deps, notes: unspentNotes(11), journalText: '', max: 5, modelMax: FLOAT.max }), /float/);
  assert.deepEqual(s.prepares, []);
});

test('send loop: a prepare that does not route v4 is refused before funding', async () => {
  const { s, deps } = simChain({ version: 'v1' });
  await assert.rejects(sendRecoveryBatch({ ...deps, notes: unspentNotes(11), journalText: '', max: 5, modelMax: FLOAT.max }), /v4/);
  assert.equal(s.funds.length, 0);
});

test('send loop: at most max notes, unchecked ones skipped, and no leaf or job id in what it prints', async () => {
  const { s, deps } = simChain();
  const notesIn = [...unspentNotes(21, 22, 23), { leafIndex: 24, spent: false, spentChecked: false }];
  const r = await sendRecoveryBatch({ ...deps, notes: notesIn, journalText: '', max: 2, modelMax: FLOAT.max });
  assert.deepEqual(s.prepares, [21, 22]);
  assert.equal(r.planned, 2);
  // Unscrubbed: the loop itself prints no leaf; the private journal is the only place the leaf goes.
  assertPublic(s.lines, walletKp.secretKey);
  assert.ok(s.lines.some((l) => l.startsWith('RECOVER-LANDED ')));
  assert.ok(s.lines.some((l) => l.startsWith('RECOVER-DONE ')));
  const entries = parseJournal(s.journal.join('')).entries;
  assert.deepEqual(entries.map((e) => `${e.stage}:${e.leaf}`), ['funded:21', 'landed:21', 'funded:22', 'landed:22']);
  for (const e of entries.filter((x) => x.stage === 'landed')) assert.ok(e.spend_sig && e.wallet_after !== null && e.payee_after !== null);
});

test('liveRecoverNotes.test.ts wires the real journal, balances, worker calls and transfer into sendRecoveryBatch', () => {
  const src = read(RECOVER);
  assert.match(src, /^const JOURNAL = process\.env\.P01_RECOVER_JOURNAL;$/m);
  assert.match(src, /const journalText = JOURNAL && existsSync\(JOURNAL\) \? readFileSync\(JOURNAL, 'utf8'\) : '';/);
  assert.match(src, /const journal = parseJournal\(journalText\);/);
  const call = /await sendRecoveryBatch\(\{([\s\S]*?)\n {4}\}\);/.exec(src);
  assert.ok(call, 'the harness does not call sendRecoveryBatch');
  const body = call[1]!;
  for (const re of [
    /\bnotes: all,/,
    /\bjournalText,/,
    /\bmax: MAX,/,
    /\bmodelMax: model\.max,/,
    /\bwallet: wallet\.publicKey\.toBase58\(\),/,
    /\bpayee: payee\.toBase58\(\),/,
    /getBalance: \(address\) => connection\.getBalance\(new PublicKey\(address\), 'confirmed'\),/,
    /kind: 'poolUnshieldPrepare',[\s\S]*?leafIndex,[\s\S]*?recipient: payee\.toBase58\(\),\s*ownerPubkey: wallet\.publicKey\.toBase58\(\),/,
    /expect\(prep\.version\)\.toBe\('v4'\);/,
    /SystemProgram\.transfer\(\{ fromPubkey: wallet\.publicKey, toPubkey: new PublicKey\(to\), lamports \}\)/,
    /kind: 'poolUnshieldExecute',\s*jobId,\s*ownerPubkey: wallet\.publicKey\.toBase58\(\),\s*sweepTo: wallet\.publicKey\.toBase58\(\),/,
    /appendJournal: \(line\) => appendFileSync\(JOURNAL!, line\),/,
    /\blog,/,
  ]) assert.match(body, re);
  // The loop's rules live in one tested place: the harness does not compute a funding amount itself.
  assert.ok(!/fundShortfall|prep\.requiredLamports/.test(src), 'the harness computes a funding amount itself');
  assert.equal((src.match(/sendAndConfirmTransaction\(/g) ?? []).length, 1, 'one transfer, inside the fund callback');
  assert.equal((src.match(/handlePoolRequest\(\{\s*kind: 'poolUnshield(?:Prepare|Execute)'/g) ?? []).length, 2);
});
