/**
 * [2026-10-09] The wallet deposit signer flags a deposit that failed before its broadcast (the wallet refused, often
 * for lack of SOL), so pool-core's deposit() does not hold the next one for an hour. Seen live on styx.cash with
 * Phantom refusing a 2 SOL door. A failure after the broadcast is not flagged: that deposit may still land.
 */
import { describe, it, expect, vi } from 'vitest';
import { Keypair, Transaction, type Connection } from '@solana/web3.js';

// __tests__/setup.tsx stubs web3.js; the deposit transaction is really built here.
vi.unmock('@solana/web3.js');
vi.mock('@protocol-01/pool-core/chain', async (importOriginal) => {
  const { Keypair: K, TransactionInstruction } = await vi.importActual<typeof import('@solana/web3.js')>('@solana/web3.js');
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    readPoolAccounts: vi.fn(async () => ({ depositFeeBps: 100n })),
    vpDeposit: vi.fn(() => [new TransactionInstruction({ keys: [], programId: K.generate().publicKey, data: Buffer.alloc(0) })]),
    vpDepositEnvelope: vi.fn(() => [new TransactionInstruction({ keys: [], programId: K.generate().publicKey, data: Buffer.alloc(0) })]),
  };
});

import { markNotSent, walletDepositSigner } from '@/lib/v2/live/PayV2Live';
import { vpDepositEnvelope } from '@protocol-01/pool-core/chain';

const owner = Keypair.generate().publicKey;
const connection = (send: () => Promise<string>) =>
  ({
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }),
    sendRawTransaction: send,
    confirmTransaction: async () => ({ value: { err: null } }),
  }) as unknown as Connection;

describe('walletDepositSigner.sendDeposit', () => {
  it('refuses an obsolete envelope fee before wallet approval or broadcast', async () => {
    const signOne = vi.fn(async (tx: Transaction) => tx);
    const send = vi.fn(async () => 'sig');
    const signer = walletDepositSigner({ connection: connection(send), owner, era: 0n, signOne });
    await expect(signer.sendDeposit(1_000_000_000n, new Uint8Array(32), 0n)).rejects.toMatchObject({depositNotSent: true});
    expect(signOne).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it('passes the face and quoted fee to the connected wallet for signature', async () => {
    const face = 1_000_000_000n, fee = 10_000_000n;
    const signOne = vi.fn(async () => ({ serialize: () => new Uint8Array([1]) }) as unknown as Transaction);
    const signer = walletDepositSigner({ connection: connection(async () => 'sig'), owner, era: 0n, signOne });
    await expect(signer.sendDeposit(face, new Uint8Array(32), fee)).resolves.toBe('sig');
    expect(vpDepositEnvelope).toHaveBeenCalledWith(owner, { depositFeeBps: 100n }, face, fee, [0n, 0n, 0n, 0n]);
    expect(signOne).toHaveBeenCalledTimes(1);
  });
  it('a refused signature is flagged as never sent, with its message kept', async () => {
    const send = vi.fn(async () => 'sig');
    const signer = walletDepositSigner({ connection: connection(send), owner, era: 0n, signOne: async () => { throw new Error('User rejected the request.'); } });
    const err = await signer.sendDeposit(10_000_000n, new Uint8Array(32)).catch((e) => e);
    expect(err).toMatchObject({ depositNotSent: true, message: 'User rejected the request.' });
    expect(send).not.toHaveBeenCalled();
  });

  it('a failure after the broadcast is not flagged', async () => {
    const signer = walletDepositSigner({ connection: connection(async () => { throw new Error('blockhash expired'); }), owner, era: 0n, signOne: async () => ({ serialize: () => new Uint8Array([1]) }) as unknown as Transaction });
    const err = await signer.sendDeposit(10_000_000n, new Uint8Array(32)).catch((e) => e);
    expect(err.message).toBe('blockhash expired');
    expect(err.depositNotSent).toBeUndefined();
  });
});

describe('markNotSent', () => {
  it('wraps a frozen error and keeps its message', () => {
    const frozen = Object.freeze(new Error('frozen'));
    const out = markNotSent(frozen) as Error & { depositNotSent?: boolean };
    expect(out.depositNotSent).toBe(true);
    expect(out.message).toBe('frozen');
  });

  it('turns a thrown string into a flagged error', () => {
    expect(markNotSent('no')).toMatchObject({ depositNotSent: true, message: 'no' });
  });
});
