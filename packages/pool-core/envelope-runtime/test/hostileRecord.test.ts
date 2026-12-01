/**
 * v1-code finding (2026-11-30): a VJS record is chain data that anyone writes. One whose X25519 part is a low-order point
 * made openStaticRecord throw, scanEvents and the sync did not catch it, and the next sync read the same events again:
 * every wallet that scans a Styx address stopped syncing for good. A record that opens for the address but carries note
 * fields the hashes refuse did the same one step later. Each must fail closed for that record only: the wallet keeps
 * syncing and still finds its own later payment. Fails on master 472113ff.
 */
import { describe, expect, it } from 'vitest';
import { F, LAMPORTS_PER_SOL as SOL, RECORD_BYTES } from '../src/constants';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';
import { KEM_BYTES, TAG_BYTES } from '../src/records';
import { scanEvents } from '../src/wallet/scan';
import { buildStaticRecord, decodeStatic, openStaticRecord, staticKeys } from '../src/staticAddr';
import { freshNoteSecrets } from '../src/notes';
import { platformCsprng, randomBytes } from '../../src/rng';
import { h, makeWallet } from './fixture';
import { fresh, world } from './world';

const rnd = () => randomBytes(platformCsprng, 32);
/** X25519 u-coordinates of low order: 0 (the all-zero record), 1, and a point of order 8 */
const LOW_ORDER = [new Uint8Array(32), Uint8Array.of(1, ...new Uint8Array(31)),
  Uint8Array.from(Buffer.from('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800', 'hex'))];
/** a record of random bytes whose X-Wing ciphertext ends with the X25519 point `u` */
function lowOrderRecord(u: Uint8Array) {
  const rec = randomBytes(platformCsprng, RECORD_BYTES);
  rec.set(u, TAG_BYTES + KEM_BYTES - 32);
  return rec;
}
const ZERO = () => new Uint8Array(RECORD_BYTES);
const params = { C_note: ENVELOPE_NOTE_CAP, claimsOn: true, doors: [...ENVELOPE_FUNDING_DOORS], depositFeeBps: 0n };

describe('a hostile record never stops a scan (envelope pool)', () => {
  it('openStaticRecord: an all-zero record and low-order X25519 points are not for this address, and never throw', () => {
    const { sk, pk } = staticKeys(randomBytes(platformCsprng, 32), 1);
    const at = { nf1: rnd(), j: 0, cm: rnd(), pool: rnd() };
    for (const rec of [ZERO(), ...LOW_ORDER.map(lowOrderRecord)]) expect(openStaticRecord(rec, sk, at)).toBeNull();
    // control: a real record to this key still opens
    const { psi, r } = freshNoteSecrets(platformCsprng);
    const real = buildStaticRecord({ d: 1, o: rnd(), pk }, { ...at, v: SOL, psi, r }, platformCsprng);
    expect(openStaticRecord(real, sk, at)).toMatchObject({ v: SOL, d: 1 });
  });

  it('the wallet keeps syncing past hostile records and still finds its own later payment', async () => {
    const w = world({ params });
    const sender = w.mk();
    const receiver = w.mk();
    await sender.wal.create();
    await receiver.wal.create();
    const text = (await receiver.wal.staticAddress()).text;
    const addr = decodeStatic(text);
    const ff = new Uint8Array(64).fill(0xff);
    // the attack: an all-zero record, then low-order points, then records that open for this address but whose note
    // fields do not hash (not field elements) or name a note that is not the landed one
    const o = h.owner(makeWallet().nk, 1n, freshNoteSecrets(platformCsprng).beta);
    expect(() => h.noteX(o, ff, ff)).toThrow();
    w.sim.otherVjs(() => [ZERO(), lowOrderRecord(LOW_ORDER[1])], rnd);
    w.sim.otherVjs(() => [lowOrderRecord(LOW_ORDER[2]), lowOrderRecord(LOW_ORDER[0])], rnd);
    w.sim.otherVjs(({ nf1, cm1 }) => [buildStaticRecord(addr, { nf1, j: 0, cm: cm1, pool: w.sim.config, v: SOL, psi: ff, r: ff }, platformCsprng), ZERO()], rnd);
    const { psi, r } = freshNoteSecrets(platformCsprng);
    w.sim.otherVjs(({ nf1, cm2 }) => [ZERO(), buildStaticRecord(addr, { nf1, j: 1, cm: cm2, pool: w.sim.config, v: SOL, psi, r }, platformCsprng)], rnd);

    const payer = fresh(), funder = fresh();
    await sender.wal.deposit(SOL, { address: payer.toBase58(), funders: async () => [funder.toBase58()],
      sendDeposit: async (door, x) => w.sim.deposit(payer.toBytes(), door + F, x, funder.toBytes()) });
    for (let i = 0; i < 25; i++) w.sim.deposit(fresh().toBytes(), SOL + F, new Uint8Array(32).fill((i % 30) + 1), fresh().toBytes());
    const checkpoint = async () => {
      w.sim.endEpoch();
      w.setClock(w.sim.unixTs);
      await sender.wal.sync();
      await receiver.wal.sync();
    };
    await checkpoint();
    await receiver.wal.sync();
    // nothing of the hostile records is kept: no note, no detection
    expect(receiver.wal.balance().v2.lamports).toBe(0n);
    expect(receiver.wal.vault().all().filter((e) => e.type === 'static-detected' || e.type === 'note')).toEqual([]);

    await sender.wal.vault().restoreTest();
    const plan = sender.wal.planPayment({ to: { kind: 'static', text }, amountLamports: SOL });
    await sender.wal.send(await sender.wal.prepare(plan), { waitLandingMs: 15_000 });
    await checkpoint();
    expect(receiver.wal.balance().v2.envelopes).toEqual([expect.objectContaining({ faceSol: 1 })]);
  }, 45_000);
  it('a detection kept from before the blind was known: with the blind back, junk fields are no note and stop nothing', async () => {
    // a wallet restored from the words keeps a detection with no blind (detection only); once the blind is back, the
    // start of every scan turns those detections into notes. Payer-chosen fields that do not hash made that throw at
    // the start of every scan after, and a note that does not check is no note
    const wal = makeWallet();
    const beta = freshNoteSecrets(platformCsprng).beta;
    const { psi, r } = freshNoteSecrets(platformCsprng);
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
    const det = (o: { psi: Uint8Array; r: Uint8Array; cm: Uint8Array; rho: Uint8Array }) => ({
      v: '1000000000', d: '1', psi: hex(o.psi), r: hex(o.r), rho: hex(o.rho), cm: hex(o.cm), idx: '7', g: '0', era: '0', landedAt: '1800000000',
    });
    const rho = rnd().map((b, k) => (k % 8 === 7 ? b & 0x3f : b));
    const good = h.leaf(SOL, 0n, 0n, rho, h.noteX(h.owner(wal.nk, 1n, beta), psi, r), r);
    const ff = new Uint8Array(64).fill(0xff);
    await wal.vault.writePending([
      { id: 'sdet:junk', type: 'static-detected', value: '1000000000', clear: { kind: 'never' }, data: det({ psi: ff, r: ff, cm: rnd(), rho }) },
      { id: 'sdet:other', type: 'static-detected', value: '1000000000', clear: { kind: 'never' }, data: det({ psi, r, cm: rnd(), rho }) },
    ]);
    const statics = { pool: rnd(), keys: [{ d: 1, sk: new Uint8Array(0), beta }] };
    expect(await scanEvents(h, wal.nk, wal.vault, [], 0n, statics)).toEqual([]);
    expect(wal.vault.all().filter((e) => e.type === 'note')).toEqual([]);
    // control: the detection of a real payment becomes its note
    await wal.vault.writePending([{ id: 'sdet:good', type: 'static-detected', value: '1000000000', clear: { kind: 'never' }, data: det({ psi, r, cm: good, rho }) }]);
    const hits = await scanEvents(h, wal.nk, wal.vault, [], 0n, statics);
    expect(hits.map((x) => [x.kind, x.v])).toEqual([['received', SOL]]);
    expect(wal.vault.all().filter((e) => e.type === 'note').map((e) => e.data.cm)).toEqual([hex(good)]);
  });
});
