/**
 * v1-code finding (2026-11-30), the classic pool: a VJS record is chain data that anyone writes. One whose X25519 part
 * is a low-order point made openStaticRecord throw, scanEvents and the sync did not catch it, and the next sync read the
 * same events again: every wallet that scans a Styx address stopped syncing for good. A record that opens for the
 * address but carries note fields the hashes refuse did the same one step later. Each must fail closed for that record
 * only: the wallet keeps syncing and still finds its own later payment. Fails on master 472113ff.
 */
import { describe, expect, it } from 'vitest';
import { RECORD_BYTES } from '../src/constants.js';
import { KEM_BYTES, TAG_BYTES } from '../src/records.js';
import { scanEvents } from '../src/wallet/scan.js';
import { buildStaticRecord, decodeStatic, openStaticRecord, staticKeys } from '../src/staticAddr.js';
import { freshNoteSecrets } from '../src/notes.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { h, makeWallet } from './fixture.js';
import { crowd, fresh, world } from './world.js';

const SOL = 1_000_000_000n;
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

describe('a hostile record never stops a scan (classic pool)', () => {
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
    const W = world();
    const A = W.mk();
    const B = W.mk();
    await A.wal.create();
    await B.wal.create();
    await A.wal.sync();
    await B.wal.sync();
    const text = (await B.wal.staticAddress()).text;
    const addr = decodeStatic(text);
    const ff = new Uint8Array(64).fill(0xff);
    const o = h.owner(makeWallet().nk, 1n, freshNoteSecrets(platformCsprng).beta);
    expect(() => h.noteX(o, ff, ff)).toThrow();
    W.sim.otherVjs(() => [ZERO(), lowOrderRecord(LOW_ORDER[1])], rnd);
    W.sim.otherVjs(() => [lowOrderRecord(LOW_ORDER[2]), lowOrderRecord(LOW_ORDER[0])], rnd);
    W.sim.otherVjs(({ nf1, cm1 }) => [buildStaticRecord(addr, { nf1, j: 0, cm: cm1, pool: W.sim.config, v: SOL, psi: ff, r: ff }, platformCsprng), ZERO()], rnd);
    const { psi, r } = freshNoteSecrets(platformCsprng);
    W.sim.otherVjs(({ nf1, cm2 }) => [ZERO(), buildStaticRecord(addr, { nf1, j: 1, cm: cm2, pool: W.sim.config, v: SOL, psi, r }, platformCsprng)], rnd);

    const payer = fresh();
    await A.wal.deposit(SOL, { address: payer.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => W.sim.deposit(payer.toBytes(), door, x) });
    const settle = async () => {
      W.sim.endEpoch(); crowd(W.sim); W.sim.endEpoch(); W.sim.endEpoch();
      W.setClock(W.sim.unixTs + 400);
      await A.wal.sync();
      await B.wal.sync();
    };
    await settle();
    await B.wal.sync();
    expect(B.wal.notes()).toEqual([]);
    expect(B.wal.vault().all().filter((e) => e.type === 'static-detected')).toEqual([]);

    const plan = A.wal.planPayment({ to: { kind: 'static', text }, amountLamports: 100_000_000n });
    await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 30_000 });
    await settle();
    expect(B.wal.notes().map((n) => n.v)).toEqual([100_000_000n]);
  }, 60_000);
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
