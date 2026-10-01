/**
 * node --import tsx --test scripts/bench/recover-subscription.test.mts
 *
 * The subscription-vault recovery tool, with no network: the vaults are the
 * encoded fixtures in fixtures/recover/vaults.json (gen-vaults.mts), decoded by
 * the merchant SDK's own decoder, and every Connection is a mock that throws
 * on any send.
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

import { decodeSubscriptionVault, type SubscriptionVaultAccount } from '../../packages/merchant-sdk/src/vaults.ts';
import { SUBSCRIBE_RETAILER_TAG, FIXTURE_BENCH_SEED_TEXT, deriveHarnessKeypair, loadBenchKey, sweepAmount, sweep, SWEEP_FEE_LAMPORTS } from './recover-common.mts';
import { usedUpSlot, vaultAction, recoverSubscription, SLOT_SECONDS } from './recover-subscription.mts';
import { DEVNET_GENESIS_HASH } from './live.mts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const read = (p: string) => readFileSync(path.join(ROOT, p), 'utf8');

const fixture = JSON.parse(readFileSync(path.join(HERE, 'fixtures/recover/vaults.json'), 'utf8')) as { lamports: number; vaults: Array<{ name: string; pubkey: string; base64: string }> };
const decoded = Object.fromEntries(fixture.vaults.map((v) => [v.name, decodeSubscriptionVault(Buffer.from(v.base64, 'base64'), new PublicKey(v.pubkey))])) as Record<string, SubscriptionVaultAccount>;
const bench = Keypair.fromSeed(sha256(utf8ToBytes(FIXTURE_BENCH_SEED_TEXT)));
const retailer = deriveHarnessKeypair(bench.secretKey, SUBSCRIBE_RETAILER_TAG);

function mockConnection(o: { genesis?: string; slot?: number; balances?: Record<string, number> } = {}) {
  const calls: string[] = [];
  const refuse = (what: string) => () => { calls.push(what); throw new Error(`mock: ${what} is not allowed in this test`); };
  return {
    calls,
    balances: { ...(o.balances ?? {}) } as Record<string, number>,
    async getGenesisHash() { calls.push('getGenesisHash'); return o.genesis ?? DEVNET_GENESIS_HASH; },
    async getSlot() { calls.push('getSlot'); return o.slot ?? 0; },
    async getBalance(pk: PublicKey) { calls.push('getBalance'); return this.balances[pk.toBase58()] ?? 0; },
    sendTransaction: refuse('sendTransaction'),
    sendRawTransaction: refuse('sendRawTransaction'),
    sendEncodedTransaction: refuse('sendEncodedTransaction'),
  };
}

test('the retailer tag and seed shape are the subscription harness ones', () => {
  const src = read('apps/web/lib/privacy/pool/liveDevnetSubscribeV4.test.ts');
  const m = /const retailerKp = Keypair\.fromSeed\(\s*sha256\(concatBytes\(wallet\.secretKey\.slice\(0, 32\), utf8ToBytes\('([^']+)'\)\)\),?\s*\);/.exec(src);
  assert.ok(m, 'the retailer derivation in liveDevnetSubscribeV4.test.ts moved');
  assert.equal(m[1], SUBSCRIBE_RETAILER_TAG);
  assert.equal(SUBSCRIBE_RETAILER_TAG, 'p01:v4-subscribe-retailer:v1');
  const independent = Keypair.fromSeed(sha256(concatBytes(bench.secretKey.slice(0, 32), utf8ToBytes('p01:v4-subscribe-retailer:v1'))));
  assert.equal(retailer.publicKey.toBase58(), independent.publicKey.toBase58());
  assert.notEqual(retailer.publicKey.toBase58(), bench.publicKey.toBase58());
});

test('usedUpSlot on a decoded fixture: start + (total / rate) x interval + paused', () => {
  const v = decoded['bench-last']!;
  assert.equal(v.retailer.toBase58(), retailer.publicKey.toBase58());
  assert.equal(v.startSlot, 502_798_238n);
  assert.equal(v.rate, 100_000_000n);
  assert.equal(v.totalDeposited, 1_000_000_000n);
  assert.equal(v.intervalSlots, 1_500n);
  assert.equal(usedUpSlot(v), 502_813_238n);
  assert.equal(usedUpSlot(decoded['paused-early']!), 502_813_238n + 3_000n);
});

test('claim at or above the used-up slot, report only below, a paused vault skipped', () => {
  const v = decoded['bench-last']!;
  assert.equal(vaultAction(v, 502_813_238n).action, 'claim');
  assert.equal(vaultAction(v, 502_900_000n).action, 'claim');
  const below = vaultAction(v, 502_813_237n);
  assert.equal(below.action, 'wait');
  assert.equal(below.slotsLeft, 1n);
  assert.equal(below.etaSeconds, SLOT_SECONDS);
  assert.equal(SLOT_SECONDS, 0.166);
  assert.equal(vaultAction(decoded['paused-early']!, 502_801_000n).action, 'skip');
});

test('sweepAmount = balance - 5,000, and 0 when balance <= 5,000', () => {
  assert.equal(SWEEP_FEE_LAMPORTS, 5_000);
  assert.equal(sweepAmount(5_012_420_600), 5_012_415_600);
  assert.equal(sweepAmount(5_001), 1);
  assert.equal(sweepAmount(5_000), 0);
  assert.equal(sweepAmount(0), 0);
  assert.equal(sweepAmount(10_000, 7_000), 3_000);
});

test('sweep in report mode reads a balance and sends nothing', async () => {
  const conn = mockConnection({ balances: { [retailer.publicKey.toBase58()]: 1_002_484_120 } });
  const r = await sweep(conn as never, retailer, bench.publicKey, { send: false });
  assert.equal(r.amount, 1_002_479_120);
  assert.equal(r.signature, null);
  assert.ok(!conn.calls.some((c) => c.startsWith('send')));
});

const allVaults = () => Object.values(decoded);

test('report mode: lists, decodes and plans, but claims and sends nothing', async () => {
  const conn = mockConnection({ slot: 502_805_000 });
  let claims = 0;
  const lines: string[] = [];
  const res = await recoverSubscription({
    connection: conn as never, benchKey: bench, send: false, log: (s) => lines.push(...s.split('\n')),
    listVaults: async () => allVaults(),
    claim: async () => { claims++; throw new Error('no claim in report mode'); },
  });
  assert.equal(claims, 0);
  assert.ok(!conn.calls.some((c) => c.startsWith('send')));
  assert.deepEqual(res.vaults.map((v) => v.action).sort(), ['claim', 'skip', 'wait']);
  // Public keys only: never the key bytes.
  const joined = lines.join('\n');
  assert.ok(!joined.includes(Array.from(bench.secretKey).join(',')));
  assert.ok(!joined.includes(Array.from(retailer.secretKey).join(',')));
  assert.match(joined, new RegExp(retailer.publicKey.toBase58()));
  assert.ok(lines.some((l) => /ETA/.test(l)));
});

test('send mode: claims only used-up vaults, as the bench key paying for the retailer address, then sweeps', async () => {
  const conn = mockConnection({ slot: 502_813_238 });
  const claimed: Array<{ vault: string; retailer: string; payer: string; closeExhausted: boolean }> = [];
  let swept = 0;
  const res = await recoverSubscription({
    connection: conn as never, benchKey: bench, send: true, log: () => {},
    listVaults: async () => allVaults(),
    claim: async (_c, vault, ret, opts) => {
      claimed.push({ vault: vault.toBase58(), retailer: (ret as PublicKey).toBase58(), payer: opts.payer!.publicKey.toBase58(), closeExhausted: opts.closeExhausted === true });
      return { signature: `sig-${claimed.length}`, amountClaimed: 1_000_000_000n, rentReleasedLamports: 2_484_120n, closesVault: true };
    },
    sweepFn: async (_c, from, to, o) => { swept++; assert.equal(o.send, true); assert.equal(from.publicKey.toBase58(), retailer.publicKey.toBase58()); assert.equal(to.toBase58(), bench.publicKey.toBase58()); return { from: from.publicKey.toBase58(), to: to.toBase58(), balance: 2e9, amount: 2e9 - 5000, signature: 'SWEEP' }; },
  });
  // bench-last and bench-early are used up at this slot; the paused one is skipped.
  assert.equal(claimed.length, 2);
  for (const c of claimed) {
    assert.equal(c.retailer, retailer.publicKey.toBase58());
    assert.equal(c.payer, bench.publicKey.toBase58());
    assert.equal(c.closeExhausted, true);
  }
  assert.equal(swept, 1);
  assert.equal(res.claims.length, 2);
});

test('a vault whose retailer is not the derived one is never claimed', async () => {
  const conn = mockConnection({ slot: 600_000_000 });
  const other = { ...decoded['bench-last']!, retailer: bench.publicKey };
  let claims = 0;
  const res = await recoverSubscription({
    connection: conn as never, benchKey: bench, send: true, log: () => {},
    listVaults: async () => [other], claim: async () => { claims++; throw new Error('x'); },
    sweepFn: async (_c, from, to) => ({ from: from.publicKey.toBase58(), to: to.toBase58(), balance: 0, amount: 0, signature: null }),
  });
  assert.equal(claims, 0);
  assert.equal(res.vaults[0]!.action, 'skip');
});

test('a non-devnet genesis hash is refused before any read of the vaults', async () => {
  const conn = mockConnection({ genesis: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' });
  let listed = 0;
  await assert.rejects(recoverSubscription({
    connection: conn as never, benchKey: bench, send: false, log: () => {},
    listVaults: async () => { listed++; return []; },
  }), /genesis/);
  assert.equal(listed, 0);
});

// ------------------------------------------------------------ the key main() loads
/** Write the throwaway fixture key to a temp file, run `fn` on its path, remove the file. */
function withKeyFile<T>(kp: Keypair, fn: (file: string, fileBytes: Uint8Array) => T): T {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'styx-recover-keytest-'));
  try {
    const file = path.join(dir, 'throwaway-key.json');
    writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)));
    return fn(file, Uint8Array.from(JSON.parse(readFileSync(file, 'utf8')) as number[]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the key main() loads still derives the harness retailer and still signs', () => {
  withKeyFile(bench, (file, fileBytes) => {
    const loaded = loadBenchKey(file);
    assert.equal(loaded.publicKey.toBase58(), bench.publicKey.toBase58());
    // Checked without printing any byte: a failure names public keys only.
    assert.ok(loaded.secretKey.slice(0, 32).some((b) => b !== 0), 'the loaded Keypair holds a zeroed secret');
    assert.equal(
      deriveHarnessKeypair(loaded.secretKey, SUBSCRIBE_RETAILER_TAG).publicKey.toBase58(),
      deriveHarnessKeypair(fileBytes, SUBSCRIBE_RETAILER_TAG).publicKey.toBase58(),
      'the retailer derived from the loaded key is not the harness retailer',
    );
    const msg = utf8ToBytes('recover-subscription key loading check');
    assert.ok(nacl.sign.detached.verify(msg, nacl.sign.detached(msg, loaded.secretKey), loaded.publicKey.toBytes()), 'the loaded key cannot sign');
  });
});

test('through the loaded key, recoverSubscription looks up the true retailer', async () => {
  const res = await withKeyFile(bench, (file) => recoverSubscription({
    connection: mockConnection({ slot: 502_805_000 }) as never, benchKey: loadBenchKey(file), send: false, log: () => {},
    listVaults: async (_c, r) => allVaults().filter((v) => v.retailer.equals(r)),
  }));
  assert.equal(res.retailer, retailer.publicKey.toBase58());
  assert.equal(res.vaults.length, allVaults().filter((v) => v.retailer.equals(retailer.publicKey)).length);
  assert.ok(res.vaults.length > 0);
});

test('main() loads the key through loadBenchKey and never zeroes a buffer a Keypair still holds', () => {
  const src = read('scripts/bench/recover-subscription.mts');
  assert.match(src, /const benchKey = loadBenchKey\(ctx\.keyPath\);/);
  for (const f of ['scripts/bench/recover-subscription.mts', 'scripts/bench/recover.mts', 'scripts/bench/recover-common.mts']) {
    const s = read(f);
    for (const m of s.matchAll(/Keypair\.fromSecretKey\(\s*(\w+)\s*\)/g)) {
      assert.ok(!new RegExp(`\\b${m[1]}\\.fill\\(`).test(s), `${f}: ${m[1]} is handed to Keypair.fromSecretKey (kept by reference) and later zeroed`);
    }
  }
});
