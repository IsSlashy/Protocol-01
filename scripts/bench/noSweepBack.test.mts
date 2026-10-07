/**
 * WP10d point 54: the bench and test scripts never sweep an exit, a claim key or a payee back to our keys.
 *   node --import tsx --test scripts/bench/noSweepBack.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { assertNoSweepBack, OUR_KEYS, SweepBackError } from './noSweepBack.mts';
import { sweep } from './recover-common.mts';

const BENCH = '5ZyYaB8r29K1Mjm8nuEYy7AkNQREwyAsHpb8HSHLcoS9';

test('the pass-1 sweep J5nB -> bench is refused; a fresh wallet is not', () => {
  assert.throws(() => assertNoSweepBack(BENCH, 'sweep'), SweepBackError);
  assert.doesNotThrow(() => assertNoSweepBack(Keypair.generate().publicKey.toBase58(), 'exit'));
});

test('a sender wallet of the run is refused too', () => {
  const s = Keypair.generate().publicKey.toBase58();
  assert.throws(() => assertNoSweepBack(s, 'exit', [s]), SweepBackError);
});

test('every listed key is a valid address', () => {
  for (const k of OUR_KEYS) assert.equal(new PublicKey(k).toBase58(), k);
});

test('recover-common sweep refuses to send to the bench before any RPC call', async () => {
  let rpc = 0;
  const conn = new Proxy({}, { get: () => { rpc++; return async () => 1_000_000_000; } }) as unknown as Connection;
  await assert.rejects(sweep(conn, Keypair.generate(), new PublicKey(BENCH), { send: true }), SweepBackError);
  assert.equal(rpc, 0);
});
