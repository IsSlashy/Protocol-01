/**
 * Audit 2026-12-04 (R-2), acceptance on the real programs: a payout to the pool vault (VpError::Recipient in vp_vjs)
 * is refused by the relay's precheck before any transaction, so it costs the relay nothing, and the same body or the
 * same note is not run again. Envelope profile required, door + F era (devnet today).
 * Written 2026-12-04 while the PC was under a RAM diagnostic: it proves (up to MAX_AUTO_RETRIES + 1 proofs), run it
 * with the litesvm suite after the diagnostic (vitest -c vitest.litesvm.config.ts test/litesvm/recipientRefused.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { Keypair, SystemProgram } from '@solana/web3.js';
import { pdas } from '../../src/chain/ix.js';
import { MAX_AUTO_RETRIES } from '../../src/constants.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { fund, makeWallet } from './wallets.js';
import { ERA, startWorld, type World } from './world.js';

const SOL = 1_000_000_000n;
const note = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));

/** a door + F deposit from a fresh payer funded by a public transfer one slot before (the mirror reads that funder) */
async function depositFrom(W: World, door: bigint) {
  const source = await fund(W, Number(door + 2n * SOL));
  const payer = Keypair.generate();
  await W.sendWire([SystemProgram.transfer({ fromPubkey: source.publicKey, toPubkey: payer.publicKey, lamports: door + SOL })], [source]);
  await W.warp(8);
  await W.depositAs(payer, door, note(), 0n);
  await W.warp(8);
}

describe('R-2 on litesvm: a payout to the vault costs the relay nothing', () => {
  it('every attempt is refused by the precheck as "recipient"; the relay key signs nothing and pays nothing', async () => {
    const W = await startWorld({ alt: true, claims: true, fixedEnvelopes: true, tvl: 4_000n * SOL, svc: { requireEnvelopeProfile: true } });
    try {
      const sender = makeWallet(W);
      await sender.create();
      const sponsor = await fund(W, Number(4n * SOL));
      const signer = Keypair.generate();
      await W.sendWire([SystemProgram.transfer({ fromPubkey: sponsor.publicKey, toPubkey: signer.publicKey, lamports: 3n * SOL })], [sponsor]);
      await W.warp(8);
      await sender.deposit(SOL, { address: signer.publicKey.toBase58(), funders: async () => [sponsor.publicKey.toBase58()], sendDeposit: (door, x, fee) => W.depositAs(signer, door, x, fee) });
      // a public payout needs GUARD_THRESHOLD (20) depositor groups
      for (let i = 0; i < 25; i++) await depositFrom(W, SOL);
      for (let i = 0; i < 3; i++) await W.checkpoint();
      await sender.sync();
      await sender.vault().restoreTest();

      const relayBefore = (await W.bridge.get(W.relayerKey.publicKey))!.lamports;
      const vault = pdas.vault(ERA);
      const vaultBefore = (await W.bridge.get(vault))!.lamports;
      const logFrom = W.relayerLog.length;
      const plan = sender.planPayment({ to: { kind: 'address', address: vault.toBase58() }, amountLamports: SOL });
      await expect(sender.send(await sender.prepare(plan), { waitLandingMs: 30_000, statusPollMs: 200 })).rejects.toThrow();

      const lines = W.relayerLog.slice(logFrom);
      const refused = lines.filter((l) => l === 'flow failed: precheck: recipient');
      expect(refused.length, lines.join('\n')).toBeGreaterThanOrEqual(1);
      expect(refused.length).toBeLessThanOrEqual(MAX_AUTO_RETRIES + 1);
      // nothing went past the precheck: no lease, no landing, no program error. The only operator line allowed is the
      // in-memory loan of a buffer (taken before the gate, given back when it refuses, no transaction)
      expect(lines.filter((l) => /^(operator: (?!buffer \w+ taken$)|landed:|flow failed: (?!precheck: recipient))/.test(l)), lines.join('\n')).toEqual([]);
      expect((await W.bridge.get(W.relayerKey.publicKey))!.lamports).toBe(relayBefore);
      expect((await W.bridge.get(vault))!.lamports).toBe(vaultBefore);
    } finally {
      await W.close();
    }
  }, 900_000);
});
