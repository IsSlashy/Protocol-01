/**
 * Regenerates vaults.json: SubscriptionVault account bodies encoded in the
 * layout packages/merchant-sdk/src/vaults.ts decodes (private mode, native SOL,
 * 361 bytes). The bench key of the fixture is a throwaway derived from a fixed
 * public string; it holds nothing on any cluster.
 *
 *   node --import tsx scripts/bench/fixtures/recover/gen-vaults.mts
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Keypair, PublicKey, SystemProgram } from '@solana/web3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';

import { deriveHarnessKeypair, SUBSCRIBE_RETAILER_TAG, FIXTURE_BENCH_SEED_TEXT } from '../../recover-common.mts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DISC = [96, 90, 247, 202, 157, 16, 86, 190];

function encode(v: { retailer: PublicKey; total: bigint; rate: bigint; interval: bigint; start: bigint; claimed: bigint; paused: boolean; pauseSlot: bigint | null; totalPaused: bigint; tag: string }): Buffer {
  const b = Buffer.alloc(361);
  let o = 0;
  const u8 = (x: number) => { b.writeUInt8(x, o); o += 1; };
  const u64 = (x: bigint) => { b.writeBigUInt64LE(x, o); o += 8; };
  const i64 = (x: bigint) => { b.writeBigInt64LE(x, o); o += 8; };
  const bytes = (x: Uint8Array) => { Buffer.from(x).copy(b, o); o += x.length; };
  bytes(Uint8Array.from(DISC));
  u8(0); // subscriber_pubkey: None (private mode)
  u8(1); bytes(sha256(utf8ToBytes(`fixture-commitment:${v.tag}`))); // subscriber_commitment: Some
  bytes(v.retailer.toBytes());
  bytes(SystemProgram.programId.toBytes()); // token_mint: native SOL
  u64(v.total); u64(v.rate); u64(v.interval); i64(v.start); u64(v.claimed);
  u8(1); // is_active
  u8(v.paused ? 1 : 0);
  if (v.pauseSlot === null) u8(0); else { u8(1); i64(v.pauseSlot); }
  i64(v.totalPaused);
  bytes(new Uint8Array(32)); // vk_hash_subscriber
  u8(0); // source_pool: None
  u8(254); // bump
  u8(0); // client_stealth_meta: None
  u8(0); // license_commitment: None
  return b;
}

const bench = Keypair.fromSeed(sha256(utf8ToBytes(FIXTURE_BENCH_SEED_TEXT)));
const retailer = deriveHarnessKeypair(bench.secretKey, SUBSCRIBE_RETAILER_TAG).publicKey;
const pda = (tag: string) => Keypair.fromSeed(sha256(utf8ToBytes(`fixture-vault:${tag}`))).publicKey.toBase58();
const base = { retailer, total: 1_000_000_000n, rate: 100_000_000n, interval: 1_500n, claimed: 0n, totalPaused: 0n };
const vaults = [
  { tag: 'bench-last', ...base, start: 502_798_238n, paused: false, pauseSlot: null },
  { tag: 'bench-early', ...base, start: 502_790_000n, paused: false, pauseSlot: null },
  { tag: 'paused-early', ...base, start: 502_798_238n, paused: true, pauseSlot: 502_800_000n, totalPaused: 3_000n },
];
writeFileSync(path.join(HERE, 'vaults.json'), JSON.stringify({
  note: 'SubscriptionVault bodies encoded by gen-vaults.mts in the merchant-sdk layout; the retailer is derived (p01:v4-subscribe-retailer:v1) from a throwaway key seeded by sha256(utf8(FIXTURE_BENCH_SEED_TEXT)).',
  lamports: 1_002_484_120,
  vaults: vaults.map((v) => ({ name: v.tag, pubkey: pda(v.tag), base64: encode(v).toString('base64') })),
}, null, 2) + '\n');
console.log('wrote vaults.json');
