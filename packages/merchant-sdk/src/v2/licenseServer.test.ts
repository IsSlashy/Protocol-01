// The license server's authority and draw-source checks (verify r1 targeted mutants: ls-envelope-auth,
// ls-status-auth, ls-register-offer, ls-paid-only, ls-not-spent). Each test has its positive control.
import { describe, expect, it } from 'vitest';
import {
  SLOTS_PER_DAY as DAY, WalletChains, aRhash, b3hex, bytesToHex, envelopeCm, envelopeNf, offerHash, openingMessage, randomBytes, randomFelts,
  sealOpening, type D4, type EnvelopeOpening,
} from '../../../pay-core/src/subs-v2/index';
import { LicenseServer } from './licenseServer';
import { createMerchantPlan } from './plan';

const P = 1_000_000_000n;
const T = 30 * DAY;
const mkPlan = (planId = 'p') =>
  createMerchantPlan({ merchantId: 'm', planId, P, T_days: 30, url: 'https://lic.test', nk_D: randomFelts(4) as unknown as D4, expiryUnix: 4e9 });

function setup() {
  const plan = mkPlan();
  const clock = { slot: 1_000 };
  const ls = new LicenseServer({ offer: plan.offer, receiptSk: plan.receiptSk, xwingSk: plan.xwingSk, a: 0n, now: () => clock.slot, storage: { writeOpening: async () => {} } });
  const sid = randomBytes(32);
  const a_r = randomBytes(32);
  const { hc, hd } = new WalletChains(randomBytes(32), 0, 16).heads();
  const reg = { sid: bytesToHex(sid), bK: b3hex(randomBytes(32)), bAr: aRhash(bytesToHex(a_r)), hc: bytesToHex(hc), hd: bytesToHex(hd), offerHash: offerHash(plan.offer.body) };
  const oM = plan.offer.body.o_M.map((x) => BigInt(x)) as unknown as D4;
  const opening = (m: number, tDue: number): EnvelopeOpening => ({
    run: 0, m, P, tDue, oS: randomFelts(4) as unknown as D4, oM, psi: randomFelts(8), r: randomFelts(8), rho: randomFelts(4) as unknown as D4, a: 0n,
  });
  const send = async (o: EnvelopeOpening, ar = a_r) => ls.envelope(bytesToHex(await sealOpening(hexOf(plan.offer.body.xwingPk), openingMessage(sid, ar, o))));
  return { plan, clock, ls, sid, a_r, reg, opening, send };
}
const hexOf = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));

describe('license server: who may act on a subscription', () => {
  it('an opening sealed with a wrong a_r is refused with auth (ls-envelope-auth)', async () => {
    const x = setup();
    expect(x.ls.register(x.reg)).not.toHaveProperty('error');
    expect(await x.send(x.opening(0, 1_000), randomBytes(32))).toEqual({ error: 'auth' });
    expect(x.ls.status({ sid: x.reg.sid, a_r: bytesToHex(x.a_r) })).toMatchObject({ envelopes: [] });
    // control: the right a_r gets a receipt
    expect(await x.send(x.opening(0, 1_000))).toHaveProperty('body');
  });
  it('a status request with a wrong a_r is refused (ls-status-auth)', () => {
    const x = setup();
    x.ls.register(x.reg);
    expect(x.ls.status({ sid: x.reg.sid, a_r: bytesToHex(randomBytes(32)) })).toEqual({ error: 'auth' });
    expect(x.ls.status({ sid: x.reg.sid, a_r: x.reg.bAr })).toEqual({ error: 'auth' });
    expect(x.ls.status({ sid: x.reg.sid, a_r: bytesToHex(x.a_r) })).toHaveProperty('ledger');
  });
  it('a registration against another or a stale offer hash is refused (ls-register-offer)', () => {
    const x = setup();
    expect(x.ls.register({ ...x.reg, offerHash: offerHash(mkPlan('other').offer.body) })).toEqual({ error: 'offer' });
    expect(x.ls.register({ ...x.reg, offerHash: offerHash({ ...x.plan.offer.body, expiry: x.plan.offer.body.expiry - 1 }) })).toEqual({ error: 'offer' });
    expect(x.ls.status({ sid: x.reg.sid, a_r: bytesToHex(x.a_r) })).toEqual({ error: 'auth' });
    expect(x.ls.register(x.reg)).toHaveProperty('body');
  });
});

describe('license server: what the draw service may draw', () => {
  async function landedThree() {
    const x = setup();
    x.ls.register(x.reg);
    const o0 = x.opening(0, 1_000); // the run's first, due at registration: paid
    const o1 = x.opening(1, 1_000 + T + 1); // off the anchor + m T schedule: never paid
    const o2 = x.opening(2, 1_000 + 2 * T); // on schedule, not yet due: undecided
    for (const o of [o0, o1, o2]) expect(await x.send(o)).toHaveProperty('body');
    x.ls.sync(1_100, [o0, o1, o2].map((o, i) => ({ cm: envelopeCm(o), slot: 1_100, idx: i, g: 0, era: 0 })), []);
    x.ls.sync(1_000 + T + 10, [], []);
    return { x, o0, o1, o2 };
  }
  it('only envelopes the ledger credited are listed: not an off-schedule one, not an undecided one (ls-paid-only)', async () => {
    const { x, o0 } = await landedThree();
    expect(x.ls.paidOpenings().map((p) => p.cm)).toEqual([envelopeCm(o0)]);
  });
  it('an envelope whose nullifier was synced (drawn or taken back) is not listed (ls-not-spent)', async () => {
    const { x, o0 } = await landedThree();
    const nf = envelopeNf(o0, 0, 0, 0);
    expect(x.ls.paidOpenings().map((p) => p.nf)).toEqual([nf]);
    x.ls.sync(1_000 + T + 20, [], [{ nf, slot: 1_000 + T + 20 }]);
    expect(x.ls.paidOpenings()).toEqual([]);
  });
});
