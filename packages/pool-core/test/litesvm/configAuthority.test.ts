import { Keypair } from '@solana/web3.js';
import { expect, it } from 'vitest';
import { vpTransferConfigAuthority } from '../../src/chain/admin.js';
import { pdas } from '../../src/chain/ix.js';
import { ERA, startWorld } from './world.js';

it('preserves all pool fields except the authority and requires both parties to sign', async () => {
  const world = await startWorld({ fixedEnvelopes: true, claims: true, operatorBuffers: 0 });
  try {
    const current = world.operator;
    const next = Keypair.generate();
    const data = async () => Buffer.from((await world.bridge.get(pdas.config(ERA)))!.data);
    const before = await data();
    const handover = () => vpTransferConfigAuthority(current.publicKey, next.publicKey, ERA);
    const noAcceptance = handover();
    noAcceptance.keys[2].isSigner = false;
    await expect(world.sendWire([noAcceptance], [current])).rejects.toThrow();
    expect(await data()).toEqual(before);

    await world.sendWire([handover()], [current, next]);
    const after = Buffer.from(before);
    after.set(next.publicKey.toBytes(), 16);
    expect(await data()).toEqual(after);
    const third = Keypair.generate();
    const stale = vpTransferConfigAuthority(current.publicKey, third.publicKey, ERA);
    await expect(world.sendWire([stale], [current, third])).rejects.toThrow();
    expect(await data()).toEqual(after);
  } finally {
    await world.close();
  }
});
