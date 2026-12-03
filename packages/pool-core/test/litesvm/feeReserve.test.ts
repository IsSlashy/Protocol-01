import { Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import { decodeFeeReserve, FEE_RESERVE_BYTES, feeReserveActive, vpInitFeeReserve, vpRefillRelayer } from '../../src/chain/feeReserve.js';
import { DEPOSIT_CU, pdas, TREASURY_AUTHORITY, vpDepositEnvelope } from '../../src/chain/ix.js';
import { createOwned, NFT_BYTES, queueState, vpOpenTree } from '../../src/chain/admin.js';
import { readPoolAccounts } from '../../src/relayer/chainView.js';
import { ERA, startWorld } from './world.js';

const SOL = 1_000_000_000n;

describe('opt-in net-envelope fee reserve', () => {
  it('routes only the agreed fee and funds only the configured relayer up to its target', async () => {
    const world = await startWorld({ claims: true, fixedEnvelopes: true, depositFeeBps: 100n, operatorBuffers: 0 });
    try {
      const authority = world.operator;
      const caller = world.relayerKey;
      const recipient = Keypair.generate().publicKey;
      const cfg = pdas.config(ERA);
      const reserve = pdas.feeReserve(ERA);
      const target = 15_000_000n;
      const balance = async (key: PublicKey) => BigInt((await world.bridge.get(key))?.lamports ?? 0);
      const rent = async (len: number) => BigInt((await world.bridge.call<{ lamports: number }>('rent', { len })).lamports);
      const original = await readPoolAccounts(world.conn, ERA);
      const state = async () => ({
        vault: await balance(pdas.vault(ERA)), pot: await balance(pdas.pot(ERA)), reserve: await balance(reserve),
        treasury: await balance(TREASURY_AUTHORITY), recipient: await balance(recipient),
        tail: queueState((await world.bridge.get(original.queue))!.data).tail,
      });
      const init = (owner: PublicKey, relayer = recipient) => vpInitFeeReserve(owner, ERA, relayer, target);
      const refill = () => world.must([vpRefillRelayer(caller.publicKey, ERA, recipient)], 'third-party refill', caller);
      const legacyDeposit = vpDepositEnvelope(authority.publicKey, original, SOL, 10_000_000n, [1n, 0n, 0n, 0n]);
      const initial = await state();
      await world.sendWire(legacyDeposit, [authority]);
      expect(await balance(TREASURY_AUTHORITY)).toBe(initial.treasury + 10_000_000n);
      expect(original.feeReserveActive).toBe(false);
      await expect(world.must([init(caller.publicKey)], 'unauthorized activation', caller)).rejects.toThrow(/Authority/);
      await expect(world.must([vpInitFeeReserve(authority.publicKey, ERA, recipient, 1n)], 'invalid funding target')).rejects.toThrow(/ConfigInvariant/);
      expect(await world.bridge.get(reserve)).toBeNull();

      await world.sendWire([init(authority.publicKey)], [authority]);
      const installed = (await world.bridge.get(reserve))!;
      expect(decodeFeeReserve(installed.data)).toEqual({ era: ERA, relayer: recipient, targetLamports: target, layout: 2, periodSecs: 86_400n, periodStart: 0n, refilledLamports: 0n });
      expect(installed.lamports).toBe(Number(await rent(FEE_RESERVE_BYTES)));
      const config = (await world.bridge.get(cfg))!;
      expect(feeReserveActive(config.data)).toBe(true);
      expect(BigInt(config.lamports)).toBe(await rent(config.data.length));
      expect((await readPoolAccounts(world.conn, ERA)).feeReserveActive).toBe(true);
      const activated = await state();
      await expect(world.must([init(authority.publicKey, caller.publicKey)], 'cannot redirect reserve')).rejects.toThrow(/ConfigInvariant/);
      await expect(world.must(legacyDeposit, 'old treasury destination')).rejects.toThrow(/Custom\(9100\)/);
      expect(await state()).toEqual(activated);

      await world.depositAs(authority, SOL, new Uint8Array(32).fill(2), 10_000_000n);
      const funded = {
        ...activated, vault: activated.vault + SOL + 650_000n, pot: activated.pot + 469n,
        reserve: activated.reserve + 10_000_000n, tail: activated.tail + 1n,
      };
      expect(await state()).toEqual(funded);
      await expect(world.must([vpRefillRelayer(caller.publicKey, ERA, caller.publicKey)], 'wrong destination', caller)).rejects.toThrow(/Custom\(9100\)/);
      const wrongSource = vpRefillRelayer(caller.publicKey, ERA, recipient);
      wrongSource.keys[2].pubkey = pdas.vault(ERA);
      await expect(world.must([wrongSource], 'reserve identity', caller)).rejects.toThrow(/Custom\(9100\)/);
      expect(await state()).toEqual(funded);
      await refill();
      expect(await state()).toEqual({ ...funded, reserve: activated.reserve, recipient: 10_000_000n });
      await world.depositAs(authority, 2n * SOL, new Uint8Array(32).fill(3), 20_000_000n);
      await refill();
      const capped = await state();
      expect(capped.recipient).toBe(target);
      expect(capped.reserve).toBe(activated.reserve + 15_000_000n);
      expect(capped.vault).toBe(funded.vault + 2n * SOL + 650_000n);
      expect(capped.treasury).toBe(activated.treasury);
      await refill();
      expect(await state()).toEqual(capped);
    } finally {
      await world.close();
    }
  });

  it('accepts pre-activation zero-fee transactions after installation', async () => {
    const world = await startWorld({ claims: true, fixedEnvelopes: true, operatorBuffers: 0 });
    try {
      const owner = world.operator.publicKey;
      const original = await readPoolAccounts(world.conn, ERA);
      const { blockhash } = await world.conn.getLatestBlockhash();
      const signed = new Transaction({ feePayer: owner, recentBlockhash: blockhash })
        .add(...vpDepositEnvelope(owner, original, SOL, 0n, [1n, 0n, 0n, 0n]));
      signed.sign(world.operator);
      await world.sendWire([vpInitFeeReserve(owner, ERA, world.relayerKey.publicKey, SOL)], [world.operator]);
      const before = (await world.bridge.get(pdas.feeReserve(ERA)))!;
      const sig = await world.conn.sendRawTransaction(signed.serialize(), { skipPreflight: true });
      expect((await world.conn.getSignatureStatus(sig)).value?.err).toBeNull();
      const after = (await world.bridge.get(pdas.feeReserve(ERA)))!;
      expect(after.lamports).toBe(before.lamports);
      expect(after.data).toEqual(before.data);
      expect(queueState((await world.bridge.get(original.queue))!.data).tail).toBe(1n);
    } finally {
      await world.close();
    }
  });

  it('waits for enough fees to create a rent-exempt relayer balance', async () => {
    const world = await startWorld({ claims: true, fixedEnvelopes: true, depositFeeBps: 1n, operatorBuffers: 0 });
    try {
      const recipient = Keypair.generate().publicKey;
      const authority = world.operator;
      const refill = vpRefillRelayer(world.relayerKey.publicKey, ERA, recipient);
      await world.sendWire([vpInitFeeReserve(authority.publicKey, ERA, recipient, SOL)], [authority]);
      await world.depositAs(authority, SOL, new Uint8Array(32).fill(4), 100_000n);
      await world.must([refill], 'wait for system account rent', world.relayerKey);
      expect(await world.bridge.get(recipient)).toBeNull();
      await world.depositAs(authority, 10n * SOL, new Uint8Array(32).fill(5), 1_000_000n);
      await world.must([refill], 'fund rent-exempt recipient', world.relayerKey);
      expect((await world.bridge.get(recipient))!.lamports).toBe(1_100_000);
    } finally {
      await world.close();
    }
  });

  it('fits an empty-queue tree rollover with a fee and a one-time key refund in the standard deposit budget', async () => {
    const world = await startWorld({ claims: true, fixedEnvelopes: true, depositFeeBps: 100n, operatorBuffers: 0 });
    try {
      const owner = world.operator.publicKey;
      await world.must([vpInitFeeReserve(owner, ERA, world.relayerKey.publicKey, SOL)], 'install reserve');
      const next = Keypair.generate().publicKey;
      const { lamports } = await world.bridge.call<{ lamports: number }>('rent', { len: NFT_BYTES });
      await world.must([createOwned(owner, next, NFT_BYTES, lamports)], 'create next nullifier tree');
      await world.must([vpOpenTree(owner, ERA, 1, next)], 'open next tree');
      const key = pdas.tree(ERA, 0);
      const tree = (await world.bridge.get(key))!;
      const bytes = Buffer.from(tree.data);
      bytes.writeBigUInt64LE((1n << 22n) - 1n, 56); // last assigned slot of tree 0, like depositCu.test.ts
      await world.bridge.call('set_account', { key: key.toBase58(), owner: tree.owner, lamports: tree.lamports, data: bytes.toString('base64') });
      const pool = await readPoolAccounts(world.conn, ERA);
      const ixs = vpDepositEnvelope(owner, pool, SOL, 10_000_000n, [5n, 0n, 0n, 0n]);
      ixs.push(SystemProgram.transfer({ fromPubkey: owner, toPubkey: world.relayerKey.publicKey, lamports: 1_000_000 }));
      const result = await world.must(ixs, 'rollover with fees and refund');
      expect(result.cu).toBeLessThanOrEqual(DEPOSIT_CU);
      expect((await readPoolAccounts(world.conn, ERA)).currentTree).toBe(1);
    } finally {
      await world.close();
    }
  });
});
