import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { launchParams, queueState, readConfigParams, vpConfigApply, vpConfigPropose } from '../../src/chain/admin.js';
import { pdas, TREASURY_AUTHORITY, ZK_SHIELDED } from '../../src/chain/ix.js';
import { vpInitFeeReserve } from '../../src/chain/feeReserve.js';
import { poolLogsOf } from '../../src/chain/logs.js';
import { readPoolAccounts } from '../../src/relayer/chainView.js';
import { makeWallet } from './wallets.js';
import { ERA, startWorld } from './world.js';

const SOL = 1_000_000_000n;
// The six-door era's on-chain parameter block, with a 20-second timelock in this fixture.
// Keep it independent of the current SDK launch values to exercise existing accounts.
const legacyEnvelopeParams = [
  0n, 650_000n, 100_000_650_000n, 2_250_000n, 1_600_000n, 469n, 10_000_000n, 150n,
  0n, 0n, 0n, 750n, 2_250n, 100_000_650_000n, 13_000_000_000n, 1_000_000_000_000n,
  20n, 1_400_000n, 0n, 100_000_000_000n, 1n, 6n,
  SOL, 5n * SOL, 10n * SOL, 20n * SOL, 50n * SOL, 100n * SOL, 0n, 0n, 0n, 0n,
];
const nineDoors = [1n, 2n, 3n, 4n, 5n, 10n, 20n, 50n, 100n].map(face => face * SOL);

describe('pool configuration proposals', () => {
  it.each([
    { name: 'standard', fixedEnvelopes: false, initialParams: undefined },
    { name: 'six-door envelopes', fixedEnvelopes: true, initialParams: legacyEnvelopeParams },
    { name: 'nine-door envelopes', fixedEnvelopes: true, initialParams: undefined },
  ])('preserves the $name profile in its era', async ({ fixedEnvelopes, initialParams }) => {
    const world = await startWorld({ claims: true, fixedEnvelopes, initialParams, operatorBuffers: 0 });
    try {
      const read = async () => readConfigParams((await world.bridge.get(pdas.config(ERA)))!.data);
      const live = await read();
      if (fixedEnvelopes && !initialParams) expect(live.params.slice(21)).toEqual([9n, ...nineDoors, 0n]);
      else {
        await expect(world.depositAs(world.operator, SOL, new Uint8Array(32), 0n)).rejects.toThrow(/Custom\(9105\)/);
        await expect(world.must([vpInitFeeReserve(world.operator.publicKey, ERA, world.relayerKey.publicKey, SOL)], 'historical profile'))
          .rejects.toThrow(/ConfigInvariant/);
        expect(await world.bridge.get(pdas.feeReserve(ERA))).toBeNull();
      }
      const propose = (params: bigint[]) => world.must([
        vpConfigPropose(world.operator.publicKey, ERA, params, live.treasuryShare, live.depositFeeBps),
      ], 'vp_config_propose');

      // Setting a new TVL limit remains possible. It must survive all refused proposals.
      const allowed = live.params.slice();
      allowed[15] += 1n;
      await propose(allowed);
      const saved = await read();
      expect(saved.params).toEqual(live.params);
      expect(saved.pending).toEqual(allowed);
      expect(saved.pendingSlot).toBeGreaterThan(0n);

      const refused = async (label: string, params: bigint[]) => {
        await expect(propose(params), label).rejects.toThrow(/Custom\(9102\)/); // ConfigInvariant
        expect(await read(), label).toEqual(saved);
      };
      await refused('switch to the other profile', launchParams({ fixedEnvelopes: !fixedEnvelopes, claims: 1n }));
      if (!fixedEnvelopes) await refused('switch to six-door envelopes', legacyEnvelopeParams);

      if (fixedEnvelopes) {
        // Keep the 100-SOL face plus fee relation intact when changing F, so this checks the fee itself.
        const cheaperFee = live.params.slice();
        cheaperFee[1] -= 1n;
        cheaperFee[2] -= 1n;
        await refused('change the envelope fee', cheaperFee);

        const lowerCap = live.params.slice();
        lowerCap[2] -= 1n;
        await refused('change the note limit', lowerCap);

        const claimsOff = live.params.slice();
        claimsOff[20] = 0n;
        await refused('turn off redemption by link', claimsOff);
      }
    } finally {
      await world.close();
    }
  });

  it('retains the six live doors until the migration is due, then mints one note per public deposit', async () => {
    const world = await startWorld({ claims: true, initialParams: legacyEnvelopeParams, depositFeeBps: 100n, operatorBuffers: 0 });
    try {
      const read = async () => readConfigParams((await world.bridge.get(pdas.config(ERA)))!.data);
      const original = await read();
      const extended = [...original.params.slice(0, 21), 9n, ...nineDoors, 0n];
      const propose = (params: bigint[], feeBps = original.depositFeeBps) => world.must([vpConfigPropose(world.operator.publicKey, ERA, params, original.treasuryShare, feeBps)], 'vp_config_propose');
      const apply = () => world.must([vpConfigApply(world.operator.publicKey, ERA)], 'vp_config_apply');
      const { queue } = await readPoolAccounts(world.conn, ERA);
      const tail = async () => queueState((await world.bridge.get(queue))!.data).tail;
      const treasury = async () => BigInt((await world.bridge.get(TREASURY_AUTHORITY))?.lamports ?? 0);
      let nonce = 0;
      const deposit = (door: bigint, expectedEnvelopeFee?: bigint) => {
        const commitment = new Uint8Array(32);
        commitment[0] = ++nonce;
        return world.depositAs(world.operator, door, commitment, expectedEnvelopeFee);
      };
      const balances = async () => ({
        vault: BigInt((await world.bridge.get(pdas.vault(ERA)))!.lamports),
        pot: BigInt((await world.bridge.get(pdas.pot(ERA)))!.lamports),
        treasury: await treasury(),
        totalIn: Buffer.from((await world.bridge.get(pdas.config(ERA)))!.data).readBigUInt64LE(608),
        tail: await tail(),
      });

      await propose(extended);
      const pending = await read();
      expect(pending.params).toEqual(legacyEnvelopeParams);
      expect(pending.pending).toEqual(extended);
      expect(pending.pendingSlot).toBe(BigInt(world.unix) + legacyEnvelopeParams[16]);
      await expect(apply()).rejects.toThrow(/Custom\(9137\)/);
      await expect(deposit(2n * SOL)).rejects.toThrow(/Custom\(9105\)/);
      expect(await tail()).toBe(0n);
      const historicalWallet = makeWallet(world);
      await historicalWallet.create();
      const beforeMigration = await treasury();
      const firstSig = await historicalWallet.deposit(SOL, {
        address: world.operator.publicKey.toBase58(),
        sendDeposit: (face, x, fee) => world.depositAs(world.operator, face, x, fee),
      });
      const first = world.shim.landed.find(tx => tx.sig === firstSig)!;
      expect(poolLogsOf(first.logs)).toEqual([expect.objectContaining({ kind: 'deposit', seq: 0n, door: 990_000_000n })]);
      expect(await treasury() - beforeMigration).toBe(10_000_000n);
      expect(await tail()).toBe(1n);
      const oldQueue = (await world.bridge.get(queue))!.data;
      expect((await read()).params[21]).toBe(6n);

      await world.warp(50); // 20 seconds in the simulated clock.
      await apply();
      const active = await read();
      expect(active.params).toEqual(extended);
      expect(active.depositFeeBps).toBe(100n);
      expect(active.treasuryShare).toBe(original.treasuryShare);
      expect((await world.bridge.get(queue))!.data).toEqual(oldQueue);
      await expect(propose(legacyEnvelopeParams)).rejects.toThrow(/Custom\(9102\)/);
      expect(await read()).toEqual(active);

      const beforeRefusals = await balances();
      // The first transfer to the vault can succeed, but this payer cannot cover the treasury transfer.
      const shortPayer = Keypair.generate();
      await world.bridge.call('airdrop', { to: shortPayer.publicKey.toBase58(), lamports: 1_003_000_000 });
      await expect(world.depositAs(shortPayer, SOL, new Uint8Array(32), 10_000_000n)).rejects.toThrow(/insufficient lamports/i);
      expect(await balances()).toEqual(beforeRefusals);
      await expect(deposit(SOL)).rejects.toThrow(/Custom\(9105\)/);
      await expect(deposit(6n * SOL, 60_000_000n)).rejects.toThrow(/Custom\(9105\)/);
      await propose(extended, 37n);
      await world.warp(50);
      await apply();
      expect((await read()).depositFeeBps).toBe(37n);
      await expect(deposit(SOL, 10_000_000n)).rejects.toThrow(/Custom\(9151\)/);
      expect(await balances()).toEqual(beforeRefusals);

      for (const door of nineDoors) {
        const before = await balances();
        const fee = door * 37n / 10_000n;
        const credit = door + 650_000n;
        const sig = await deposit(door, fee);
        const tx = world.shim.landed.find(entry => entry.sig === sig)!;
        expect(tx.ixs?.filter(ix => ix.p === ZK_SHIELDED.toBase58())).toHaveLength(1);
        expect(poolLogsOf(tx.logs)).toEqual([expect.objectContaining({ kind: 'deposit', seq: before.tail, door: credit })]);
        expect(await balances()).toEqual({
          vault: before.vault + credit, pot: before.pot + 469n, treasury: before.treasury + fee,
          totalIn: before.totalIn + credit, tail: before.tail + 1n,
        });
      }
      await world.checkpoint();
      await world.checkpoint();
      await historicalWallet.sync();
      expect(historicalWallet.balance().v2.ready).toBe(990_000_000n);
      expect(historicalWallet.balance().v2.readyFeeReserve ?? 0n).toBe(0n);
    } finally {
      await world.close();
    }
  });

  it('counts the send fee held in the note against the pool TVL limit', async () => {
    const world = await startWorld({ fixedEnvelopes: true, tvl: SOL, operatorBuffers: 0 });
    try {
      const vault = pdas.vault(ERA);
      const before = (await world.bridge.get(vault))!.lamports;
      await expect(world.depositAs(world.operator, SOL, new Uint8Array(32), 0n)).rejects.toThrow(/Custom\(9108\)/);
      expect((await world.bridge.get(vault))!.lamports).toBe(before);
    } finally {
      await world.close();
    }
  });
});
