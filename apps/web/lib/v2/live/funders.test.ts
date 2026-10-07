import { describe, expect, it, vi } from 'vitest';
import { fundersOf } from './PayV2Live';

vi.unmock('@solana/web3.js');

/** WP10d point 54: who funded a deposit wallet, read from that wallet's own history (system transfers into it). */
describe('fundersOf', () => {
  it('keeps the sources of system transfers into the wallet, never itself, never transfers out', async () => {
    const { PublicKey } = await import('@solana/web3.js');
    const me = new PublicKey('7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU');
    const F1 = '5ZyYaB8r29K1Mjm8nuEYy7AkNQREwyAsHpb8HSHLcoS9';
    const OUT = '11111111111111111111111111111112';
    const tx = (ixs: unknown[]) => ({ transaction: { message: { instructions: ixs } } });
    const conn = {
      getSignaturesForAddress: vi.fn(async () => [{ signature: 'a' }, { signature: 'b' }, { signature: 'c' }]),
      getParsedTransactions: vi.fn(async () => [
        tx([{ program: 'system', parsed: { type: 'transfer', info: { source: F1, destination: me.toBase58(), lamports: 5 } } }]),
        tx([{ program: 'system', parsed: { type: 'transfer', info: { source: me.toBase58(), destination: OUT, lamports: 5 } } }]),
        null,
      ]),
    };
    expect(await fundersOf(conn as never, me)).toEqual([F1]);
    expect(conn.getSignaturesForAddress).toHaveBeenCalledWith(me, { limit: 50 }, 'confirmed');
  });
});
