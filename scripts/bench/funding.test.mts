/**
 * node --test scripts/bench/funding.test.mts
 *
 * 1. Every constant funding.mts uses is re-read from the file it cites, so a
 *    harness or app change that moves one fails here before a founder funds a
 *    key from a stale figure.
 * 2. The arithmetic: the rent formula, the order-dependent minimum balance,
 *    and the largest-N search at its boundary.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { K, depositNet, rentExempt, need, planNeed, maxN, samplesFor, runsFor, recoverablePlan, fundingReport } from './funding.mts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p: string) => readFileSync(path.join(ROOT, p), 'utf8');
const num = (s: string) => Number(s.replace(/_/g, ''));
const pick = (src: string, re: RegExp, what: string) => {
  const m = re.exec(src);
  assert.ok(m, `${what}: pattern not found, the source moved`);
  return m[1]!;
};

test('constants match the sources they cite', () => {
  const sf = read('apps/web/lib/privacy/pool/subscribeFloat.ts');
  assert.equal(num(pick(sf, /export const NULLIFIER_RENT = ([\d_]+);/, 'NULLIFIER_RENT')), K.nullifierRent);
  assert.equal(num(pick(sf, /export const E_TX_FEE_BUDGET = ([\d_]+);/, 'E_TX_FEE_BUDGET')), K.spendFeeBudget);
  assert.equal(num(pick(sf, /export const SUBSCRIPTION_VAULT_LEN = ([\d_]+);/, 'SUBSCRIPTION_VAULT_LEN')), K.vaultLen);
  assert.equal(num(pick(sf, /export const PROOF_BUFFER_HEADER_BYTES = ([\d_]+);/, 'PROOF_BUFFER_HEADER_BYTES')), K.proofHeader);
  assert.equal(num(pick(sf, /\n\s*c7: ([\d_]+),/, 'MEASURED_PROOF_BYTES.c7')), K.proofBytes[7]);
  assert.equal(num(pick(sf, /RENT_ACCOUNT_OVERHEAD_BYTES = ([\d_]+);/, 'overhead')), 128);
  assert.equal(num(pick(sf, /RENT_LAMPORTS_PER_BYTE_YEAR = ([\d_]+);/, 'per byte-year')), 3_480);
  assert.equal(num(pick(sf, /RENT_EXEMPTION_YEARS = ([\d_]+);/, 'years')), 2);

  const se = read('apps/web/lib/privacy/pool/shieldEphemeral.ts');
  const m = /([\d_]{9,}) − ([\d_]{9,}) = ([\d_]{9,})/.exec(se);
  assert.ok(m, 'the measured deposit arithmetic in shieldEphemeral.ts moved');
  assert.equal(num(m[1]!), K.depositPrefundMeasured);
  assert.equal(num(m[2]!), K.depositReturnedMeasured);
  assert.equal(num(m[3]!), depositNet);

  const pf = read('apps/web/lib/privacy/pool/prefundAmount.ts');
  const step = num(pick(pf, /const STEP_LAMPORTS = ([\d_]+);/, 'STEP_LAMPORTS'));
  const extra = num(pick(pf, /const MAX_EXTRA_STEPS = ([\d_]+);/, 'MAX_EXTRA_STEPS'));
  assert.equal(step * extra, K.prefundJitterMax);

  assert.match(read('apps/web/lib/privacy/pool/liveDevnetUnshieldV4.test.ts'), /expect\(balance\)\.toBeGreaterThan\(1\.8e9\)/);
  assert.equal(K.withdrawalBalanceFloor, 1.8e9);
  assert.match(read('apps/web/lib/privacy/pool/liveDevnetShield.test.ts'), /expect\(balance\)\.toBeGreaterThan\(0\.5e9\)/);
  assert.equal(K.depositBalanceFloor, 0.5e9);
  assert.equal(num(pick(read('apps/web/lib/privacy/pool/liveNoteInExchange.test.ts'), /EXPECTED_TILL_CREDIT = ([\d_]+);/, 'till credit')), K.spendPayout);
  assert.match(read('docs/BENCHMARK-2026-09-13.md'), /cost per run 0\.000855 SOL of fees/);
  assert.equal(K.pipelineFeePerRun, 855_000);
});

test('deposit and withdrawal share one identity; subscription and purchase each have their own', () => {
  const metas = [
    ['liveDevnetShield', /const meta = 'live-devnet-shield'/],
    ['liveDevnetUnshieldV4', /const meta = 'live-devnet-unshield-v4'/],
    ['liveDevnetSubscribeV4', /const meta = 'live-devnet-subscribe-v4'/],
    ['liveNoteInExchange', /P01_EXCHANGE_META \?\? 'live-note-in-exchange'/],
  ] as const;
  for (const [f, re] of metas) assert.match(read(`apps/web/lib/privacy/pool/${f}.test.ts`), re, f);

  // Deposit and withdrawal sign the SAME page message with the SAME key, so the
  // derived seed is the same: the meta string above is only a map key.
  for (const f of ['liveDevnetShield', 'liveDevnetUnshieldV4']) {
    const src = read(`apps/web/lib/privacy/pool/${f}.test.ts`);
    assert.match(src, /buildDerivationMessage\(\{/, `${f}: buildDerivationMessage`);
    assert.match(src, /origin: 'http:\/\/localhost:3000'/, `${f}: origin`);
    assert.match(src, /chainTag: 'solana:devnet'/, `${f}: chainTag`);
    assert.match(src, /nacl\.sign\.detached\(/, `${f}: nacl.sign.detached`);
  }
  const ph = read('apps/web/lib/privacy/worker/poolHandlers.ts');
  assert.match(
    ph,
    /export function setPoolSeed\(meta: string, signature: Uint8Array, passphrase\?: string \| null\): void \{[^}]*poolSeeds\.set\(meta, derivePoolSeeds\(signature, passphrase \?\? armedPassphrase\)\);/,
    'setPoolSeed must derive the seed from the signature (and passphrase) only; meta is the map key',
  );
  const calls = [...ph.matchAll(/derivePoolSeeds\(([^)]*)\)/g)].map((m) => m[1]!.trim());
  assert.ok(calls.length > 0, 'derivePoolSeeds call not found in poolHandlers.ts');
  for (const args of calls) assert.doesNotMatch(args, /\bmeta\b/, `derivePoolSeeds(${args}) must not take meta`);

  // Subscription and purchase derive their own signature from the key and their meta.
  for (const f of ['liveDevnetSubscribeV4', 'liveNoteInExchange']) {
    assert.match(
      read(`apps/web/lib/privacy/pool/${f}.test.ts`),
      /sha256\(concatBytes\(wallet\.secretKey\.slice\(0, 32\), utf8ToBytes\(meta\)\)\)/,
      `${f}: sha256(secret[0..32] || meta)`,
    );
  }
});

test('rent formula matches the known C7 buffer figure (~0.55 SOL)', () => {
  assert.equal(rentExempt(83 + 79_405), 554_127_360);
});

test('the deposit flow has no warm-up; the spend flows add one only with a warm cache', () => {
  assert.equal(runsFor('deposit', 30, 'warm'), 30);
  assert.equal(runsFor('withdrawal', 30, 'warm'), 31);
  assert.equal(runsFor('withdrawal', 30, 'cold'), 30);
  assert.equal(runsFor('stark-pipeline', 30, 'warm'), 30);
});

test('minimum starting balance is order-dependent: max of (spent before) + (needed at start)', () => {
  const s = [
    { flow: 'deposit' as const, net: 10, start: 15, sweepable: 0, stockNotes: 0 },
    { flow: 'deposit' as const, net: 10, start: 15, sweepable: 0, stockNotes: 0 },
    { flow: 'withdrawal' as const, net: 1, start: 18, sweepable: 0, stockNotes: 0 },
  ];
  assert.deepEqual(need(s), { samples: 3, net: 21, minStart: 38, sweepable: 0, stockNotes: 0 });
});

test('purchase best case deposits once, worst case every sample', () => {
  const base = { n: 5, flows: ['purchase' as const], cache: 'cold' as const, circuits: [7] };
  const worst = samplesFor('purchase', base).filter((x) => x.net > depositNet).length;
  const best = samplesFor('purchase', { ...base, purchaseReusesNote: true }).filter((x) => x.net > depositNet).length;
  assert.equal(worst, 5);
  assert.equal(best, 1);
});

test('maxN returns the boundary exactly', () => {
  const o = { flows: ['deposit' as const, 'withdrawal' as const], cache: 'warm' as const, circuits: [7] };
  const at = planNeed({ ...o, n: 12 }).minStart;
  assert.equal(maxN(at, o), 12);
  assert.equal(maxN(at - 1, o), 11);
  assert.equal(maxN(0, o), 0);
});

test('the funding table in docs/BENCHMARK-METHOD.md is the one this module computes', () => {
  const doc = read('docs/BENCHMARK-METHOD.md');
  const p = planNeed({ n: 30, flows: ['stark-pipeline', 'deposit', 'withdrawal', 'subscription', 'purchase'], cache: 'warm', circuits: [0, 1, 3, 6, 7] });
  const f = (l: number) => (l / 1e9).toFixed(3);
  assert.ok(doc.includes(`| **all five flows in one run** | ${p.samples} | ${f(p.net)} | **${f(p.minStart)}** | ${f(p.sweepable)} |`), 'the all-flows row of §3 is stale: re-run funding.mts and copy the table');
  for (const [flow, x] of Object.entries(p.perFlow)) {
    assert.ok(doc.includes(`| ${f(x.net)} | ${f(x.minStart)} |`), `the ${flow} row of §3 is stale`);
  }
});

test('recoverablePlan: deposit notes come back through recover.mts', () => {
  const r = recoverablePlan({ n: 30, flows: ['deposit'], cache: 'warm', circuits: [0, 1, 3, 6, 7] });
  assert.equal(K.spendPayout - (K.nullifierRent + K.spendFeeBudget + K.txFee), 988_995_000);
  assert.equal(r.perFlow.deposit!.lamports, 29_669_850_000);
  assert.match(r.perFlow.deposit!.how, /recover\.mts/);
  assert.equal(r.total, 29_669_850_000);
});

test('recoverablePlan: each subscription vault pays a derived retailer, swept back once used up', () => {
  const r = recoverablePlan({ n: 30, flows: ['subscription'], cache: 'warm', circuits: [0, 1, 3, 6, 7] });
  assert.equal(r.perFlow.subscription!.lamports, 31 * 999_995_000);
  assert.match(r.perFlow.subscription!.how, /recover-subscription\.mts/);
  assert.match(r.perFlow.subscription!.how, /used up/);
  assert.equal(r.total, 31 * 999_995_000);
});

test('recoverablePlan: withdrawal is not counted here (sweepable), purchase and stark-pipeline recover nothing', () => {
  const r = recoverablePlan({ n: 30, flows: ['stark-pipeline', 'withdrawal', 'purchase'], cache: 'warm', circuits: [0, 1, 3, 6, 7] });
  assert.equal(r.perFlow.withdrawal, undefined);
  assert.equal(r.perFlow['stark-pipeline']!.lamports, 0);
  assert.equal(r.perFlow.purchase!.lamports, 0);
  assert.equal(r.total, 0);
});

test('recoverablePlan: a withdrawal run after the deposit run spends the deposit notes before depositing (shared identity)', () => {
  const both = recoverablePlan({ n: 30, flows: ['deposit', 'withdrawal'], cache: 'warm', circuits: [7] });
  assert.equal(both.perFlow.deposit!.lamports, 0);
  assert.match(both.perFlow.deposit!.how, /withdrawal/);
  assert.equal(both.total, 0);
});

// The funding table printed before 2026-09-23 (N 30, all flows, warm, circuits
// 0,1,3,6,7), byte for byte: the recoverable table is added AFTER it, never into it.
const OLD_TABLE = [
  '| flow | samples (warm-up incl.) | spent SOL | min. starting balance, flow alone | sweepable by hand | deployment stock notes |',
  '|---|---|---|---|---|---|',
  '| stark-pipeline | 150 | 0.128 | 0.788 | 0.000 | 0 |',
  '| deposit | 30 | 30.104 | 30.714 | 0.000 | 0 |',
  '| withdrawal | 31 | 31.294 | 32.085 | 30.845 | 0 |',
  '| subscription | 31 | 31.400 | 32.000 | 0.000 | 0 |',
  '| purchase | 31 | 31.294 | 31.898 | 0.000 | 31 |',
  '| **all, in run order** | 273 | 124.220 | **124.824** | 30.845 | 31 |',
].join('\n');

test('fundingReport keeps the funding table unchanged and adds the recoverable table after it', () => {
  const o = { n: 30, flows: ['stark-pipeline', 'deposit', 'withdrawal', 'subscription', 'purchase'] as const, cache: 'warm' as const, circuits: [0, 1, 3, 6, 7] };
  const rep = fundingReport({ ...o, flows: [...o.flows] });
  assert.ok(rep.includes(OLD_TABLE), 'the funding table changed');
  const at = rep.indexOf('recoverable after the run, by the recovery tools');
  assert.ok(at > rep.indexOf(OLD_TABLE) + OLD_TABLE.length - 1, 'the recoverable table must come after the funding table');

  const dep = fundingReport({ n: 30, flows: ['deposit'], cache: 'warm', circuits: [0, 1, 3, 6, 7] });
  assert.match(dep, /recoverable after the run, by the recovery tools/);
  assert.ok(dep.includes('| deposit | 29.670 |'), 'deposit recoverable row');
  const sub = fundingReport({ n: 30, flows: ['subscription'], cache: 'warm', circuits: [0, 1, 3, 6, 7] });
  assert.ok(sub.includes(`| subscription | ${((31 * 999_995_000) / 1e9).toFixed(3)} |`), 'subscription recoverable row');
});
