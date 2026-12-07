/**
 * P-2 (audit 2026-12-04, founder decision 2026-12-07 "caution qui double") on the real program (litesvm): the bond of
 * a nullifier reservation doubles with each reservation of that nullifier that ended unused, the account keeps its
 * strikes for sixteen proof windows after its expiry and cannot be closed before, and a takeover after that quiet time
 * starts again from the base bond. Balances are read exactly; a separate fee payer pays the transactions.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, type PublicKey } from '@solana/web3.js';
import { pdas } from '../../src/chain/ix.js';
import { decodeReservation, RES_BOND, RES_QUIET_WINDOWS, RES_RENT, resBondFor, reservationPda, takeoverBond, vpExpireReservation, vpReserve } from '../../src/chain/operator.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { ERA, startWorld, type World } from './world.js';

let W: World;
const payer = Keypair.generate();
const W_SLOTS = 2_250;
const QUIET = Number(RES_QUIET_WINDOWS) * W_SLOTS;
const bal = async (k: PublicKey) => BigInt((await W.bridge.get(k))?.lamports ?? 0);
const exists = async (k: PublicKey) => ((await W.bridge.get(k))?.lamports ?? 0) > 0;
const nf = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
const state = async (n: Uint8Array) => decodeReservation((await W.bridge.get(reservationPda(ERA, n)))!.data)!;
async function fails(p: Promise<unknown>, code: string): Promise<void> {
  const e = await p.then(() => null, (x: Error) => x);
  expect(e, `expected failure ${code}`).not.toBeNull();
  expect(e!.message).toContain(code);
}
async function funded(): Promise<Keypair> {
  const k = Keypair.generate();
  await W.bridge.call('airdrop', { to: k.publicKey.toBase58(), lamports: 20_000_000_000 });
  return k;
}

beforeAll(async () => {
  W = await startWorld();
  await W.bridge.call('airdrop', { to: payer.publicKey.toBase58(), lamports: 100_000_000_000 });
}, 300_000);
afterAll(async () => { await W?.close(); });

describe('P-2 the growing reservation bond (zk_shielded)', () => {
  it('a first reservation holds the base bond and no strike', async () => {
    const who = await funded();
    const [a, b] = [nf(), nf()];
    const w0 = await bal(who.publicKey);
    await W.must([vpReserve(who.publicKey, ERA, a, b)], 'first reservation', payer);
    expect(w0 - (await bal(who.publicKey))).toBe(2n * (RES_RENT + RES_BOND));
    for (const n of [a, b]) expect(await state(n)).toMatchObject({ strikes: 0, bond: RES_BOND });
  }, 300_000);

  it('a stranger who blocks a nullifier window after window pays 2, 4, 8 base bonds; each forfeited bond reaches the fee pot', async () => {
    const owner = await funded();
    const griefer = await funded();
    const [a, b] = [nf(), nf()];
    await W.must([vpReserve(owner.publicKey, ERA, a, b)], 'owner reserves, its flow does not land', payer);
    let prev = owner.publicKey;
    let held = RES_BOND;
    for (const strikes of [1, 2, 3]) {
      await W.warp(W_SLOTS + 1);
      const want = resBondFor(strikes);
      expect(takeoverBond(await state(a), BigInt(W.slot), BigInt(W_SLOTS))).toBe(want);
      const g0 = await bal(griefer.publicKey); const p0 = await bal(prev); const pot0 = await bal(pdas.pot(ERA));
      await W.must([vpReserve(griefer.publicKey, ERA, a, b, [prev, prev])], `block ${strikes}`, payer);
      const paid = g0 - (await bal(griefer.publicKey));
      if (prev.equals(griefer.publicKey)) {
        // its own expired reservation: the rent stays, the old bond is forfeited, the next bond is posted
        expect(paid).toBe(2n * want);
      } else {
        expect(paid).toBe(2n * (RES_RENT + want));
        expect((await bal(prev)) - p0).toBe(2n * RES_RENT);
      }
      expect((await bal(pdas.pot(ERA))) - pot0).toBe(2n * held);
      for (const n of [a, b]) expect(await state(n)).toMatchObject({ strikes, bond: want });
      prev = griefer.publicKey;
      held = want;
    }
    // the owner, after the third block: the fourth bond, all of it back to the owner's side only if its payment lands
    await W.warp(W_SLOTS + 1);
    const o0 = await bal(owner.publicKey);
    await W.must([vpReserve(owner.publicKey, ERA, a, b, [griefer.publicKey, griefer.publicKey])], 'owner reserves after three blocks', payer);
    expect(o0 - (await bal(owner.publicKey))).toBe(2n * (RES_RENT + resBondFor(4)));
    expect(await state(a)).toMatchObject({ strikes: 4, bond: 16_000_000n });
  }, 300_000);

  it('the close is refused during the quiet time and allowed one slot after it; the bond held goes to the fee pot', async () => {
    const who = await funded();
    const [a, b] = [nf(), nf()];
    await W.must([vpReserve(who.publicKey, ERA, a, b)], 'reserve', payer);
    const res = reservationPda(ERA, a);
    await W.warp(W_SLOTS + 1);
    await fails(W.must([vpExpireReservation(payer.publicKey, ERA, res, who.publicKey)], 'close right after the expiry', payer), 'Reservation');
    await W.warp(QUIET - 1);
    await fails(W.must([vpExpireReservation(payer.publicKey, ERA, res, who.publicKey)], 'close at the last quiet slot', payer), 'Reservation');
    expect(await exists(res)).toBe(true);
    await W.warp(1);
    const w0 = await bal(who.publicKey); const pot0 = await bal(pdas.pot(ERA));
    await W.must([vpExpireReservation(payer.publicKey, ERA, res, who.publicKey)], 'close after the quiet time', payer);
    expect((await bal(who.publicKey)) - w0).toBe(RES_RENT);
    expect((await bal(pdas.pot(ERA))) - pot0).toBe(RES_BOND);
    expect(await exists(res)).toBe(false);
  }, 300_000);

  it('a takeover at the last quiet slot still adds a strike; one slot later the base bond is asked again', async () => {
    const first = await funded();
    const second = await funded();
    const [a, b] = [nf(), nf()];
    const [c, d] = [nf(), nf()];
    await W.must([vpReserve(first.publicKey, ERA, a, b)], 'reserve a pair', payer);
    await W.must([vpReserve(first.publicKey, ERA, c, d)], 'reserve another pair, same slot', payer);
    await W.warp(W_SLOTS + QUIET);
    await W.must([vpReserve(second.publicKey, ERA, a, b, [first.publicKey, first.publicKey])], 'takeover at the last quiet slot', payer);
    expect(await state(a)).toMatchObject({ strikes: 1, bond: 2_000_000n });
    await W.warp(1);
    const s0 = await bal(second.publicKey);
    await W.must([vpReserve(second.publicKey, ERA, c, d, [first.publicKey, first.publicKey])], 'takeover one slot after the quiet time', payer);
    expect(s0 - (await bal(second.publicKey))).toBe(2n * (RES_RENT + RES_BOND));
    expect(await state(c)).toMatchObject({ strikes: 0, bond: RES_BOND });
  }, 300_000);

  it('a live reservation is never taken over, whatever its strikes', async () => {
    const owner = await funded();
    const griefer = await funded();
    const [a, b] = [nf(), nf()];
    await W.must([vpReserve(owner.publicKey, ERA, a, b)], 'reserve', payer);
    await W.warp(W_SLOTS + 1);
    await W.must([vpReserve(griefer.publicKey, ERA, a, b, [owner.publicKey, owner.publicKey])], 'block', payer);
    await W.warp(W_SLOTS);
    await fails(W.must([vpReserve(owner.publicKey, ERA, a, b, [griefer.publicKey, griefer.publicKey])], 'takeover at the expiry slot', payer), 'Reserved');
    expect(await state(a)).toMatchObject({ strikes: 1 });
  }, 300_000);
});
