import { Keypair, SystemProgram } from '@solana/web3.js';
import { expect, it } from 'vitest';
import { poolLogsOf } from '../../src/chain/logs.js';
import { EXIT_CROWD_MIN, EXIT_CROWD_SPREAD, GUARD_THRESHOLD } from '../../src/constants.js';
import { toHex } from '../../src/felt.js';
import { fund, makeWallet } from './wallets.js';
import { startWorld } from './world.js';

const SOL = 1_000_000_000n;

it('distinguishes an internal 1 SOL payment from the public withdrawal and its next transfer', async () => {
  const world = await startWorld({ alt: true, claims: true, fixedEnvelopes: true, tvl: 200n * SOL, svc: { requireEnvelopeProfile: true } });
  try {
    async function deposit() {
      const wallet = makeWallet(world);
      await wallet.create();
      const source = await fund(world, 3_000_000_000);
      const payer = Keypair.generate();
      await world.sendWire([SystemProgram.transfer({ fromPubkey: source.publicKey, toPubkey: payer.publicKey, lamports: 2n * SOL })], [source]);
      await world.warp(8);
      const signature = await wallet.deposit(SOL, {
        address: payer.publicKey.toBase58(), funders: async () => [source.publicKey.toBase58()],
        sendDeposit: (door, x, fee) => world.depositAs(payer, door, x, fee),
      });
      return { wallet, payer: payer.publicKey.toBase58(), signature };
    }
    async function observe(wallet: ReturnType<typeof makeWallet>) {
      await world.checkpoint();
      await world.checkpoint();
      await world.checkpoint();
      await wallet.sync();
    }
    function settlement(nf: Uint8Array) {
      const tx = world.shim.landed.find(t => t.ok && poolLogsOf(t.logs).some(log => log.kind === 'vjs' && toHex(log.nf1) === toHex(nf)));
      if (!tx) throw new Error('No successful settlement in the local ledger');
      return tx;
    }
    const sender = await deposit();
    const depositReceipt = world.shim.landed.find(tx => tx.ok && tx.sig === sender.signature);
    if (!depositReceipt) throw new Error('No public receipt for the sender deposit');
    expect(depositReceipt.keys[0]).toBe(sender.payer);
    expect(depositReceipt.postBalances?.length, 'rebuild the LiteSVM bridge to obtain ledger balance metadata').toBe(depositReceipt.keys.length);
    const receiver = makeWallet(world);
    await receiver.create();
    const staticAddress = await receiver.staticAddress();
    const exitAddress = Keypair.generate();
    const finalAddress = Keypair.generate().publicKey;
    // All participants and SOL exist only in LiteSVM. Enough subsequent real deposits and exits
    // must land for the normal wallet and relayer guards, including the last background spender.
    const backgrounds = [];
    for (let i = 0; i < EXIT_CROWD_MIN + EXIT_CROWD_SPREAD; i++) backgrounds.push(await deposit());
    for (let i = 0; i < GUARD_THRESHOLD; i++) await deposit();
    await observe(sender.wallet);
    await sender.wallet.vault().restoreTest();
    const payment = sender.wallet.planPayment({ to: {kind: 'static', text: staticAddress.text}, amountLamports: SOL });
    expect(payment.guard.verdict).toBe('send');
    const paid = await sender.wallet.send(await sender.wallet.prepare(payment), { waitLandingMs: 120_000 });
    await observe(receiver);
    expect(receiver.balance().v2.ready).toBe(SOL);
    const internal = settlement(paid.nf1);
    expect(internal.keys).not.toContain(sender.payer);
    expect(internal.keys).not.toContain(exitAddress.publicKey.toBase58());
    // An observer given the public deposit size can filter the public receipts by size and time.
    // This measures just that filter, on deliberately uniform synthetic traffic.
    const depositLog = poolLogsOf(depositReceipt.logs).find(log => log.kind === 'deposit');
    if (!depositLog || depositLog.kind !== 'deposit') throw new Error('Missing public deposit event');
    const candidates = new Set(world.shim.landed.filter(tx => tx.ok && tx.slot < internal.slot &&
      poolLogsOf(tx.logs).some(log => log.kind === 'deposit' && log.door === depositLog.door)).map(tx => tx.keys[0]));
    expect(candidates.has(sender.payer)).toBe(true);
    expect(candidates.size).toBe(1 + backgrounds.length + GUARD_THRESHOLD);
    const exitPlan = () => receiver.planPayment({ to: {kind: 'address', address: exitAddress.publicKey.toBase58()}, amountLamports: SOL / 2n });
    expect(exitPlan().guard.reasons).toContainEqual(expect.objectContaining({code: 'exit-crowd', blocking: true}));
    for (const background of backgrounds) {
      if (exitPlan().guard.verdict === 'send') break;
      await background.wallet.sync();
      await background.wallet.vault().restoreTest();
      const plan = background.wallet.planPayment({ to: {kind: 'address', address: Keypair.generate().publicKey.toBase58()}, amountLamports: SOL / 2n });
      expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
      await background.wallet.send(await background.wallet.prepare(plan), { waitLandingMs: 120_000 });
      await observe(receiver);
    }
    const plan = exitPlan();
    expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
    await receiver.vault().restoreTest();
    const withdrawn = await receiver.send(await receiver.prepare(plan), { waitLandingMs: 120_000 });
    const withdrawal = settlement(withdrawn.nf1);
    expect(withdrawal.keys).toContain(exitAddress.publicKey.toBase58());
    expect(withdrawal.keys).not.toContain(sender.payer);
    expect((await world.bridge.get(exitAddress.publicKey))?.lamports).toBe(Number(SOL / 2n));
    const forwarded = 490_000_000n;
    const sig = await world.sendWire([SystemProgram.transfer({ fromPubkey: exitAddress.publicKey, toPubkey: finalAddress, lamports: forwarded })], [exitAddress]);
    const publicTransfer = world.shim.landed.find(t => t.sig === sig && t.ok);
    expect(publicTransfer?.keys).toEqual(expect.arrayContaining([exitAddress.publicKey.toBase58(), finalAddress.toBase58()]));
    expect(publicTransfer?.keys).not.toContain(sender.payer);
    expect((await world.bridge.get(finalAddress))?.lamports).toBe(Number(forwarded));
  } finally {
    await world.close();
  }
}, 600_000);
