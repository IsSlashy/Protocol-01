/**
 * WP10c (founder point 45) on the real programs (litesvm): the operator buffer (only its operator leases it; bond
 * and receipts' rent back on a clean abort, live or expired; never expired to the fee pot; closed back to the
 * operator) and the on-chain nullifier reservation (a rival fails at its own first transaction; a third party's
 * block costs it the bond and ends at expiry, after which the owner reserves again; an unused reservation gives its
 * rent back to its payer and its bond to the fee pot). Balances are read exactly; the transactions are paid by a
 * separate fee payer so the operator's balance moves only by what the programs do.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keypair, PublicKey } from '@solana/web3.js';
import { AGGREGATE_RENT, pdas, receiptsOf } from '../../src/chain/ix.js';
import { closeOperatorBuffer, decodeLease, decodeReservation, initOperatorBuffer, leaseBuffer, LEASE_BOND, OPERATOR_LEASE_MAX_SLOTS, releaseLease, RES_BOND, RES_QUIET_WINDOWS, RES_RENT, resBondFor, reservationPda, vpExpireReservation, vpReserve } from '../../src/chain/operator.js';
import { BUFFER_BYTES } from '../../src/constants.js';
import { platformCsprng, randomBytes } from '../../src/rng.js';
import { ERA, startWorld, type World } from './world.js';
import { PER_FLOW_RECEIPTS_RENT } from '../../src/relayer/service.js';
import { DEFAULT_ABUSE } from '../../src/relayer/guards.js';

let W: World;
const payer = Keypair.generate();
const W_SLOTS = 2_250; // W = 3E (WP10c, founder point 51)
// P-2 (audit 2026-12-04): the slots after an expiry during which the account keeps its strikes and cannot be closed
const QUIET = Number(RES_QUIET_WINDOWS) * W_SLOTS;
const bal = async (k: PublicKey) => BigInt((await W.bridge.get(k))?.lamports ?? 0);
const exists = async (k: PublicKey) => (await W.bridge.get(k)) !== null && ((await W.bridge.get(k))?.lamports ?? 0) > 0;
const nf = () => randomBytes(platformCsprng, 32).map((b, j) => (j % 8 === 7 ? b & 0x3f : b));
async function fails(p: Promise<unknown>, code: string): Promise<void> {
  const e = await p.then(() => null, (x: Error) => x);
  expect(e, `expected failure ${code}`).not.toBeNull();
  expect(e!.message).toContain(code);
}
const potSurplus = async () => new DataView((await W.bridge.get(pdas.pot(ERA)))!.data.buffer).getBigUint64(16, true);

beforeAll(async () => {
  W = await startWorld();
  await W.bridge.call('airdrop', { to: payer.publicKey.toBase58(), lamports: 100_000_000_000 });
}, 300_000);
afterAll(async () => { await W?.close(); });

describe('WP10c operator buffer (verifier v2)', () => {
  it('only the operator leases it; a clean abort gives the bond and the receipts back, live and past expiry; never expired to the pot; closes back to the operator', async () => {
    const op = W.relayerKey;
    const other = Keypair.generate();
    await W.bridge.call('airdrop', { to: other.publicKey.toBase58(), lamports: 10_000_000_000 });
    const buf = Keypair.generate();
    const rent = Number((await W.bridge.call<{ lamports: number }>('rent', { len: BUFFER_BYTES })).lamports);
    const op0 = await bal(op.publicKey);
    await W.must(initOperatorBuffer(op.publicKey, buf.publicKey, rent), 'init_operator_buffer', payer);
    const fixed = (await bal(buf.publicKey)) + (await bal(pdas.lease(buf.publicKey)));
    expect(op0 - (await bal(op.publicKey))).toBe(fixed);
    // a third party cannot lease the operator's buffer (NotAuthority)
    await fails(W.must([leaseBuffer(other.publicKey, buf.publicKey, 1n, 10n)], 'lease by a third party', payer), 'NotAuthority');
    // the operator leases it for the whole proof window, but not one slot more
    await fails(W.must([leaseBuffer(op.publicKey, buf.publicKey, 1n, OPERATOR_LEASE_MAX_SLOTS + 1n)], 'lease too long', payer), 'Duration');
    const before = await bal(op.publicKey);
    await W.must([leaseBuffer(op.publicKey, buf.publicKey, 1n, OPERATOR_LEASE_MAX_SLOTS)], 'lease 1', payer);
    const out = before - (await bal(op.publicKey));
    let receiptRent = 0n;
    for (const k of receiptsOf(buf.publicKey, 1n)) receiptRent += await bal(k);
    expect(out).toBe(LEASE_BOND + receiptRent);
    // clean abort while live: every lamport back
    await fails(W.must([releaseLease(other.publicKey, buf.publicKey, 1n)], 'release by a third party', payer), 'NotLessee');
    await W.must([releaseLease(op.publicKey, buf.publicKey, 1n)], 'release live', payer);
    expect(await bal(op.publicKey)).toBe(before);
    for (const k of receiptsOf(buf.publicKey, 1n)) expect(await exists(k)).toBe(false);
    expect(decodeLease((await W.bridge.get(pdas.lease(buf.publicKey)))!.data)).toMatchObject({ leased: false, nonce: 1n, bond: 0n });
    // a lease left past its expiry (a dead worker): vp_expire_lease refuses it, its operator still gets all back
    await W.must([leaseBuffer(op.publicKey, buf.publicKey, 2n, 10n)], 'lease 2', payer);
    // a leased buffer cannot be closed, even by its operator (a flow may be on it); a third party never closes it
    await fails(W.must([closeOperatorBuffer(op.publicKey, buf.publicKey)], 'close while leased', payer), 'NotFree');
    await W.warp(20);
    const pot0 = await bal(pdas.pot(ERA));
    const { vpExpireLeaseIx } = await import('./expireLease.js');
    await fails(W.must([vpExpireLeaseIx(payer.publicKey, ERA, buf.publicKey, 2n)], 'vp_expire_lease of an operator buffer', payer), 'WrongBuffer');
    expect(await bal(pdas.pot(ERA))).toBe(pot0);
    await W.must([releaseLease(op.publicKey, buf.publicKey, 2n)], 'release expired', payer);
    expect(await bal(op.publicKey)).toBe(before);
    // capacity given back: the free buffer and its record close to the operator, never to anyone else
    await fails(W.must([closeOperatorBuffer(other.publicKey, buf.publicKey)], 'close by a third party', payer), 'NotAuthority');
    await W.must([closeOperatorBuffer(op.publicKey, buf.publicKey)], 'close_operator_buffer', payer);
    expect(await bal(op.publicKey)).toBe(op0);
    expect(await exists(buf.publicKey)).toBe(false);
  }, 300_000);
});

describe('WP10c nullifier reservation (zk_shielded)', () => {
  it('a rival fails at its own first transaction; an unused reservation expires: rent to its payer, bond to the fee pot', async () => {
    const relayer = W.relayerKey;
    const rival = Keypair.generate();
    await W.bridge.call('airdrop', { to: rival.publicKey.toBase58(), lamports: 10_000_000_000 });
    const [a, b] = [nf(), nf()];
    const r0 = await bal(relayer.publicKey);
    const { cu } = await W.must([vpReserve(relayer.publicKey, ERA, a, b)], 'vp_reserve', payer);
    console.log(`[wp10c] vp_reserve cu=${cu}`);
    expect(r0 - (await bal(relayer.publicKey))).toBe(2n * (RES_RENT + RES_BOND));
    const st = decodeReservation((await W.bridge.get(reservationPda(ERA, a)))!.data)!;
    expect(st.payer.toBase58()).toBe(relayer.publicKey.toBase58());
    expect(st.expiry).toBe(BigInt(W.slot + W_SLOTS));
    // the rival flow (same note, the sender's own lease path) fails at its first transaction: nothing of ours moves
    await fails(W.must([vpReserve(rival.publicKey, ERA, a, nf())], 'rival vp_reserve', payer), 'Reserved');
    await fails(W.must([vpReserve(rival.publicKey, ERA, nf(), b)], 'rival vp_reserve 2', payer), 'Reserved');
    await fails(W.must([vpReserve(relayer.publicKey, ERA, a, a)], 'same nullifier twice', payer), 'SameNullifier');
    // not expired yet: refused, at the expiry slot too
    await W.warp(W_SLOTS);
    await fails(W.must([vpExpireReservation(payer.publicKey, ERA, reservationPda(ERA, a), relayer.publicKey)], 'expire at expiry', payer), 'Reservation');
    await W.warp(1);
    // P-2: past the expiry the close still waits for the quiet time
    await fails(W.must([vpExpireReservation(payer.publicKey, ERA, reservationPda(ERA, a), relayer.publicKey)], 'expire inside the quiet time', payer), 'Reservation');
    await W.warp(QUIET);
    await fails(W.must([vpExpireReservation(payer.publicKey, ERA, reservationPda(ERA, a), rival.publicKey)], 'expire to a wrong payer', payer), 'Reservation');
    const pot0 = await bal(pdas.pot(ERA)); const s0 = await potSurplus();
    const r1 = await bal(relayer.publicKey);
    await W.must([vpExpireReservation(payer.publicKey, ERA, reservationPda(ERA, a), relayer.publicKey)], 'expire', payer);
    expect((await bal(relayer.publicKey)) - r1).toBe(RES_RENT);
    expect((await bal(pdas.pot(ERA))) - pot0).toBe(RES_BOND);
    expect((await potSurplus()) - s0).toBe(RES_BOND);
    expect(await exists(reservationPda(ERA, a))).toBe(false);
  }, 300_000);

  it('griefing: a third party who learnt a nullifier blocks it only after expiry, pays the bond for each block, and the owner reserves again after it', async () => {
    const owner = W.relayerKey;
    const griefer = Keypair.generate();
    await W.bridge.call('airdrop', { to: griefer.publicKey.toBase58(), lamports: 10_000_000_000 });
    const [a, b] = [nf(), nf()];
    await W.must([vpReserve(owner.publicKey, ERA, a, b)], 'owner reserves (its flow failed later)', payer);
    // the griefer saw a and b in that landed transaction; it cannot take them while the owner's reservation lives
    await fails(W.must([vpReserve(griefer.publicKey, ERA, a, b, [owner.publicKey, owner.publicKey])], 'griefer while live', payer), 'Reserved');
    // the boundary (repair R07): at exactly the expiry slot the reservation still holds, one slot later it can be taken
    await W.warp(W_SLOTS);
    await fails(W.must([vpReserve(griefer.publicKey, ERA, a, b, [owner.publicKey, owner.publicKey])], 'takeover at the expiry slot', payer), 'Reserved');
    await W.warp(1);
    // after expiry the old payer's rent must go back to the old payer: naming any other account as prev is refused
    await fails(W.must([vpReserve(griefer.publicKey, ERA, a, b, [griefer.publicKey, griefer.publicKey])], 'takeover paying itself the rent', payer), 'Reservation');
    // the forfeited bond must reach the fee pot (repair R06): a takeover naming another zk account as the pot (here a
    // live reservation of the griefer itself) is refused and that account keeps its lamports and data
    const [c, d] = [nf(), nf()];
    await W.must([vpReserve(griefer.publicKey, ERA, c, d)], 'griefer reserves another pair', payer);
    const own = reservationPda(ERA, c);
    const ownBefore = await W.bridge.get(own);
    const wrongPot = vpReserve(griefer.publicKey, ERA, a, b, [owner.publicKey, owner.publicKey]);
    wrongPot.keys[2] = { pubkey: own, isSigner: false, isWritable: true };
    await fails(W.must([wrongPot], 'takeover naming a wrong pot', payer), 'Error Code: Account.');
    const ownAfter = await W.bridge.get(own);
    expect(ownAfter!.lamports).toBe(ownBefore!.lamports);
    expect(Buffer.from(ownAfter!.data).equals(Buffer.from(ownBefore!.data))).toBe(true);
    // after expiry the griefer takes them over: the owner's rent comes back, its bonds go to the pot (its surplus
    // counter too, repair R04), the griefer pays
    const o0 = await bal(owner.publicKey); const g0 = await bal(griefer.publicKey); const pot0 = await bal(pdas.pot(ERA)); const s0 = await potSurplus();
    await W.must([vpReserve(griefer.publicKey, ERA, a, b, [owner.publicKey, owner.publicKey])], 'griefer takes over', payer);
    expect((await bal(owner.publicKey)) - o0).toBe(2n * RES_RENT);
    expect((await bal(pdas.pot(ERA))) - pot0).toBe(2n * RES_BOND);
    expect((await potSurplus()) - s0).toBe(2n * RES_BOND);
    // P-2: the takeover of a reservation that ended unused posts the doubled bond
    expect(g0 - (await bal(griefer.publicKey))).toBe(2n * (RES_RENT + resBondFor(1)));
    // the owner is blocked for at most W slots
    await fails(W.must([vpReserve(owner.publicKey, ERA, a, b, [griefer.publicKey, griefer.publicKey])], 'owner while the block lives', payer), 'Reserved');
    await W.warp(W_SLOTS + 1);
    // after it, the owner reserves again in one transaction; the griefer lost its two bonds to the pot, got its rent back
    const g1 = await bal(griefer.publicKey); const pot1 = await bal(pdas.pot(ERA)); const s1 = await potSurplus();
    await W.must([vpReserve(owner.publicKey, ERA, a, b, [griefer.publicKey, griefer.publicKey])], 'owner takes over after the block', payer);
    expect((await bal(griefer.publicKey)) - g1).toBe(2n * RES_RENT);
    expect((await bal(pdas.pot(ERA))) - pot1).toBe(2n * resBondFor(1));
    expect((await potSurplus()) - s1).toBe(2n * resBondFor(1));
    const st = decodeReservation((await W.bridge.get(reservationPda(ERA, b)))!.data)!;
    expect(st.payer.toBase58()).toBe(owner.publicKey.toBase58());
    // since g0 (taken after its own pair c, d was made): the griefer lost exactly its two forfeited (doubled) bonds
    expect(g0 - (await bal(griefer.publicKey))).toBe(2n * resBondFor(1));
  }, 300_000);

  it('vp_expire_reservation sends the bond only to the fee pot: naming another zk account (a reservation of the caller) as the pot is refused (repair R05)', async () => {
    const who = Keypair.generate();
    await W.bridge.call('airdrop', { to: who.publicKey.toBase58(), lamports: 10_000_000_000 });
    const [a, b] = [nf(), nf()];
    await W.must([vpReserve(who.publicKey, ERA, a, b)], 'reserve a pair that will expire', payer);
    await W.warp(W_SLOTS + 1 + QUIET); // P-2: closable only after the quiet time
    const [c, d] = [nf(), nf()];
    await W.must([vpReserve(who.publicKey, ERA, c, d)], 'reserve a live pair', payer);
    const target = reservationPda(ERA, c);
    const expired = reservationPda(ERA, a);
    const [t0, e0] = [await W.bridge.get(target), await W.bridge.get(expired)];
    const ix = vpExpireReservation(payer.publicKey, ERA, expired, who.publicKey);
    ix.keys[2] = { pubkey: target, isSigner: false, isWritable: true };
    await fails(W.must([ix], 'expire with a wrong pot', payer), 'Error Code: Account.');
    const [t1, e1] = [await W.bridge.get(target), await W.bridge.get(expired)];
    expect(t1!.lamports).toBe(t0!.lamports);
    expect(Buffer.from(t1!.data).equals(Buffer.from(t0!.data))).toBe(true);
    expect(e1!.lamports).toBe(e0!.lamports);
    // control: the real pot takes the bond (and its surplus counter), the rent goes back to its payer
    const pot0 = await bal(pdas.pot(ERA)); const s0 = await potSurplus(); const w0 = await bal(who.publicKey);
    await W.must([vpExpireReservation(payer.publicKey, ERA, expired, who.publicKey)], 'expire to the pot', payer);
    expect((await bal(pdas.pot(ERA))) - pot0).toBe(RES_BOND);
    expect((await potSurplus()) - s0).toBe(RES_BOND);
    expect((await bal(who.publicKey)) - w0).toBe(RES_RENT);
  }, 300_000);

  it('the same payer takes its own expired reservation again (a relayer flow cut by the network, the payment retried)', async () => {
    const owner = W.relayerKey;
    const [a, b] = [nf(), nf()];
    await W.must([vpReserve(owner.publicKey, ERA, a, b)], 'owner reserves, its flow is cut', payer);
    await W.warp(W_SLOTS + 1);
    const o0 = await bal(owner.publicKey); const pot0 = await bal(pdas.pot(ERA)); const s0 = await potSurplus();
    await W.must([vpReserve(owner.publicKey, ERA, a, b, [owner.publicKey, owner.publicKey])], 'owner reserves its own expired reservation again', payer);
    // its rent stays where it is, its two old bonds go to the pot, two new (doubled, P-2) bonds are paid
    expect(o0 - (await bal(owner.publicKey))).toBe(2n * resBondFor(1));
    expect((await bal(pdas.pot(ERA))) - pot0).toBe(2n * RES_BOND);
    expect((await potSurplus()) - s0).toBe(2n * RES_BOND);
    const st = decodeReservation((await W.bridge.get(reservationPda(ERA, a)))!.data)!;
    expect(st.payer.toBase58()).toBe(owner.publicKey.toBase58());
    expect(st.expiry).toBe(BigInt(W.slot + W_SLOTS));
  }, 300_000);
});

describe('WP10c float ledger wiring (Service.canSpend)', () => {
  it('the service gates a spend at its own stop-loss + floor + running flows x per-flow float (repair T13)', async () => {
    const svc = W.newService({ budget: { floorLamports: 1_000_000_000n, stopLossWorthLamports: 500_000_000n } });
    try {
      // D12: + the aggregate's rent, advanced at the aggregation before the receipts' rent comes back
      const perFlow = BigInt(PER_FLOW_RECEIPTS_RENT) + LEASE_BOND + 2n * (RES_RENT + RES_BOND) + BigInt(AGGREGATE_RENT) + DEFAULT_ABUSE.flowCostLamports;
      const line = 1_500_000_000n + BigInt(W.operatorBuffers.length) * perFlow;
      const b = await bal(W.relayerKey.publicKey);
      expect(b).toBeGreaterThan(line);
      expect(await svc.canSpend(b - line)).toBe(true);
      expect(await svc.canSpend(b - line + 1n)).toBe(false);
    } finally { svc.stop(); }
  }, 120_000);
});
