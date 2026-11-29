import { Keypair, SystemProgram } from '@solana/web3.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claimLinkFromFragment, claimShareUrl } from '../../../../apps/web/lib/pay-v2/claimLink.js';
import { openRecipientClaim, sealRecipientClaim } from '../../../../apps/web/lib/pay-v2/recipientClaim.js';
import { createNoteEncryptionAddress } from '../../../../apps/web/lib/privacy/pool/noteCrypto.js';
import { envelopeClaimAmount, isFixedEnvelopePool } from '../../src/fixedEnvelope.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { fund, makeWallet, walletWithNote } from './wallets.js';
import { startWorld, type World } from './world.js';

const SOL = 1_000_000_000n;
let W: World;

async function checkpointAndSync(checkpoints: number, ...wallets: ReturnType<typeof makeWallet>[]) {
  for (let i = 0; i < checkpoints; i++) await W.checkpoint();
  for (const wallet of wallets) await wallet.sync();
}

describe('fixed envelope limits on the real pool', () => {
  beforeAll(async () => {
    W = await startWorld({ alt: true, claims: true, fixedEnvelopes: true, tvl: 4_000n * SOL });
  }, 120_000);
  afterAll(async () => { await W?.close(); });

  it('settles a direct 1 SOL envelope with a single depositor and credits its recipient', async () => {
    const sender = makeWallet(W);
    const receiver = makeWallet(W);
    await sender.create();
    await receiver.create();
    const funder = await fund(W, Number(3n * SOL));
    const signer = Keypair.generate();
    await W.sendWire([SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: signer.publicKey, lamports: 2n * SOL })], [funder]);
    await sender.deposit(SOL, { address: signer.publicKey.toBase58(), funders: async () => [funder.publicKey.toBase58()], sendDeposit: (door, x, fee) => W.depositAs(signer, door, x, fee) });
    await checkpointAndSync(3, sender, receiver);
    await sender.vault().restoreTest();
    const envelope = sender.balance().v2.envelopes!.find(note => note.faceSol === 1)!;
    const payment = sender.planPayment({ to: { kind: 'static', text: (await receiver.staticAddress()).text }, amountLamports: SOL, envelopeNoteId: envelope.id });
    expect(payment.guard).toMatchObject({ verdict: 'send', crowd: 1, notice: true });
    await sender.send(await sender.prepare(payment), { waitLandingMs: 120_000 });
    await checkpointAndSync(3, sender, receiver);
    expect(receiver.balance().v2.ready).toBe(SOL);
    expect(sender.balance().v2.lamports).toBe(0n);
  }, 180_000);

  it('credits 1, 3 and 100 SOL net, pays a fresh public address when eligible and holds a matching received amount', async () => {
    const sender = await walletWithNote(W, 100n * SOL);
    await sender.vault().restoreTest();
    for (const face of [1n, 2n, 3n, 4n, 5n]) {
      await sender.vault().restoreTest();
      const topUp = await fund(W, Number((face + 1n) * SOL));
      await sender.deposit(face * SOL, { address: topUp.publicKey.toBase58(), sendDeposit: (door, x, fee) => W.depositAs(topUp, door, x, fee) });
    }
    const directSender = await walletWithNote(W, 3n * SOL);
    const publicSender = makeWallet(W);
    await publicSender.create();
    const publicFunder = await fund(W, Number(105n * SOL));
    const publicSigner = Keypair.generate();
    await W.sendWire([SystemProgram.transfer({ fromPubkey: publicFunder.publicKey, toPubkey: publicSigner.publicKey, lamports: 102n * SOL })], [publicFunder]);
    await publicSender.deposit(100n * SOL, { address: publicSigner.publicKey.toBase58(), funders: async () => [publicFunder.publicKey.toBase58()], sendDeposit: (door, x, fee) => W.depositAs(publicSigner, door, x, fee) });
    const receiver = makeWallet(W);
    await receiver.create();
    const identitySeed = randomBytes(platformCsprng, 32);
    const receiverAddress = createNoteEncryptionAddress(identitySeed);

    // Independent depositors have enough balance for the largest envelope and its fee.
    for (let i = 0; i < 25; i++) {
      const sponsor = await fund(W, Number(118n * SOL));
      const peer = Keypair.generate();
      await W.sendWire([SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: peer.publicKey, lamports: 116n * SOL })], [sponsor]);
      await W.warp(8);
      for (const door of [100n, 1n, 2n, 3n, 4n, 5n].map(face => face * SOL)) {
        const blind = randomBytes(platformCsprng, 32).map((b, j) => j % 8 === 7 ? b & 0x3f : b);
        await W.depositAs(peer, door, blind, 0n);
      }
    }
    await checkpointAndSync(3, sender, receiver, directSender, publicSender);
    expect(isFixedEnvelopePool(sender.poolParams())).toBe(true);
    expect(receiver.balance().v2.lamports).toBe(0n);
    const publicDestination = Keypair.generate().publicKey;
    await publicSender.vault().restoreTest();
    const eligible = publicSender.planPayment({ to: { kind: 'address', address: publicDestination.toBase58() }, amountLamports: 100n * SOL });
    expect(eligible.guard.verdict, JSON.stringify(eligible.guard.reasons)).toBe('send');
    await publicSender.send(await publicSender.prepare(eligible), { waitLandingMs: 120_000 });
    expect((await W.bridge.get(publicDestination))?.lamports).toBe(Number(100n * SOL));
    await checkpointAndSync(2, sender);

    for (const face of [1, 3, 100]) {
      await sender.vault().restoreTest();
      const before = receiver.balance().v2.lamports;
      const amount = envelopeClaimAmount(face, sender.poolParams());
      const envelope = sender.balance().v2.envelopes!.find(n => n.faceSol === face)!;
      const payment = sender.planPayment({ to: { kind: 'claim' }, amountLamports: amount, envelopeNoteId: envelope.id });
      expect(payment.route.route).toBe('v2');
      expect(payment.guard.verdict, JSON.stringify(payment.guard.reasons)).toBe('send');
      const sent = await sender.send(await sender.prepare(payment), { waitLandingMs: 120_000 });
      expect(sent.claimLink).toMatch(/^styx-claim:/);
      const sealed = sealRecipientClaim(sent.claimLink!, receiverAddress);
      const shared = new URL(claimShareUrl(sealed, 'https://styx.test'));
      expect(shared.pathname).toBe('/claim');
      expect(shared.hash).toMatch(/^#styx-sealed-claim:/);
      const fragment = claimLinkFromFragment(shared.hash);
      const opened = fragment && openRecipientClaim(fragment, identitySeed);
      expect(opened).toBe(sent.claimLink);

      await checkpointAndSync(2, sender, receiver);
      await receiver.vault().restoreTest();
      await receiver.claim(opened!, { waitLandingMs: 120_000 });
      await checkpointAndSync(3, sender, receiver);
      expect(receiver.balance().v2.lamports - before).toBe(BigInt(face) * SOL);
    }

    expect(receiver.balance().v2.lamports).toBe(104n * SOL);
    const directAddress = await receiver.staticAddress();
    await directSender.sync();
    await directSender.vault().restoreTest();
    expect(directSender.balance().v2.ready).toBe(3n * SOL + 650_000n);
    expect(directSender.balance().v2.readyFeeReserve).toBe(650_000n);
    const direct = directSender.planPayment({ to: { kind: 'static', text: directAddress.text }, amountLamports: 3n * SOL });
    expect(direct.guard.verdict).toBe('send');
    const paid = await directSender.send(await directSender.prepare(direct), { waitLandingMs: 120_000 });
    expect(paid.claimLink).toBeUndefined();
    await checkpointAndSync(3, directSender, receiver);
    expect(receiver.balance().v2.lamports).toBe(107n * SOL);
    expect(directSender.balance().v2.lamports).toBe(0n);
    expect(directSender.balance().v2.readyFeeReserve ?? 0n).toBe(0n);
    const destination = Keypair.generate().publicKey;
    expect((await W.bridge.get(destination))?.lamports ?? 0).toBe(0);
    await receiver.vault().restoreTest();
    const exit = receiver.planPayment({ to: { kind: 'address', address: destination.toBase58() }, amountLamports: 100n * SOL });
    expect(exit.guard.verdict).toBe('hold');
    expect(exit.guard.reasons).toContainEqual(expect.objectContaining({ code: 'exact-exit', blocking: true }));
    await expect(receiver.prepare(exit, { confirmExactExit: true })).rejects.toMatchObject({ name: 'GuardHoldError' });
    expect((await W.bridge.get(destination))?.lamports ?? 0).toBe(0);
    expect(receiver.balance().v2.lamports).toBe(107n * SOL);
  }, 900_000);
});
