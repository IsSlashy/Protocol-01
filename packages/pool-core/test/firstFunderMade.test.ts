/**
 * Part 5 of the hold lane (2026-11-27), the evidence behind one decision: D60's funder half is NOT built, and the
 * founder decided on this evidence that the funder of a deposit wallet stays held (D61, 2026-11-27).
 *
 * D60 exempts from the hold a withdrawal to the wallet that made the deposit, "or to the wallet that funded that
 * deposit wallet". The first funder of a wallet is read by the mirror from the wallet's oldest transactions
 * (mirror/rpcSource.ts firstFunder: the source of the first SOL transfer into it, among its first FUNDER_TXS
 * successful transactions). This file shows on that very read that a third party can MAKE itself the first funder of
 * a wallet nobody funded yet: it sends the address a small amount before its owner does. A receiver who learns such
 * an address (the owner connects a new, empty wallet to the receiver's site, or gives the address to be paid) would
 * then be "the first funder of the deposit wallet" for every later deposit from it, and a payout to the receiver's
 * address would leave outside the hold, within the exit guard's minutes of the deposit: the link by time the hold
 * exists to prevent, bought with one transfer. A wallet that already has a funder cannot be given another one.
 * The wallet's own read at deposit time (apps/web fundersOf: every source of a transfer into the wallet in its last
 * 50 transactions) is wider still: any transfer before the next deposit puts its sender on that list.
 *
 * No hold is involved here: the read alone. The hold's side is test/holdExempt.test.ts (a funder is held).
 */
import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { connectionMirrorRpc, FUNDER_TXS } from '../src/mirror/rpcSource.js';

const key = () => Keypair.generate().publicKey.toBase58();

/** a raw JSON-RPC double (as in test/mirrorFunder.test.ts): the signatures of one wallet, index 0 the oldest */
function rawOf(o: { address: string; n: number; txOf: (i: number) => unknown }) {
  return async (method: string, params: unknown[]) => {
    if (method === 'getSignaturesForAddress') {
      const [addr, opt] = params as [string, { limit: number; before?: string }];
      if (addr !== o.address) return [];
      const all = Array.from({ length: o.n }, (_, k) => o.n - 1 - k);
      const start = opt.before ? all.indexOf(Number(opt.before.slice(1))) + 1 : 0;
      return all.slice(start, start + opt.limit).map((i) => ({ signature: `t${i}`, slot: i, err: null }));
    }
    if (method === 'getTransaction') return o.txOf(Number((params[0] as string).slice(1)));
    throw new Error(method);
  };
}
const transfer = (source: string, destination: string, lamports = 890_880) => ({ meta: { err: null, innerInstructions: [] }, transaction: { message: { instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source, destination, lamports } } }] } } });
const firstFunder = (address: string, n: number, txOf: (i: number) => unknown) => connectionMirrorRpc({ rpcEndpoint: 'x' }, rawOf({ address, n, txOf })).firstFunder!(address);

describe('D60, the funder half: who the first funder of a deposit wallet is can be chosen by a third party', () => {
  it('a transfer sent first to an address nobody funded yet makes its sender the first funder, whatever its owner sends after', async () => {
    // A: a wallet its owner just made, or a one-time deposit address, with no transaction yet. R sends it the smallest
    // amount an empty account can take; the owner then funds it from their own wallet O (1 SOL) and deposits
    const [A, R, O] = [key(), key(), key()];
    expect(await firstFunder(A, 3, (i) => (i === 0 ? transfer(R, A) : i === 1 ? transfer(O, A, 1_000_000_000) : transfer(A, key())))).toBe(R);
  });

  it('the same when R\'s transfer is not the first transaction but the first that brings SOL in, within the transactions read', async () => {
    const [A, R, O] = [key(), key(), key()];
    expect(FUNDER_TXS).toBeGreaterThanOrEqual(2);
    expect(await firstFunder(A, 4, (i) => (i === 0 ? transfer(A, key()) : i === 1 ? transfer(R, A) : transfer(O, A, 1_000_000_000)))).toBe(R);
  });

  it('a wallet that already has a funder cannot be given another one: a later transfer changes nothing', async () => {
    const [A, R, O] = [key(), key(), key()];
    expect(await firstFunder(A, 3, (i) => (i === 0 ? transfer(O, A, 1_000_000_000) : transfer(R, A)))).toBe(O);
  });
});
