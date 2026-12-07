/**
 * Audit 2026-12-04, W-1: a deposit event's value and sequence come from the mirror's bytes and only its leaf is bound
 * by the checkpoint root. The scan recomputes the leaf from the event's own value, sequence and X and writes nothing
 * for an event that does not agree with itself (wallet/scan.ts depositEventIsConsistent).
 */
import { describe, expect, it } from 'vitest';
import { depositEventIsConsistent, noteFromEntry, scanEvents } from '../src/wallet/scan';
import { depositLeaf, depositX, freshNoteSecrets } from '../src/notes';
import { F, LAMPORTS_PER_SOL as SOL } from '../src/constants';
import { toHex } from '../../src/felt';
import { platformCsprng } from '../../src/rng';
import type { SyncedEvent } from '../src/sync';
import { h, makeWallet } from './fixture';

const VALUE = SOL + 3n * F;
const SEQ = 7n;
const meta = { slot: 100n, unixTs: 1_800_000_000, feePayer: new Uint8Array(32).fill(5), recipient: new Uint8Array(32), vOut: 0n, records: [new Uint8Array(0), new Uint8Array(0)] as [Uint8Array, Uint8Array] };

async function awaited() {
  const wal = makeWallet();
  const sec = freshNoteSecrets(platformCsprng);
  const { x } = depositX(h, wal.nk, 0n, sec.beta, sec.psi, sec.r);
  await wal.vault.writePending([{ id: 'deposit:1', type: 'deposit', value: VALUE.toString(), clear: { kind: 'never' }, data: { x: toHex(x), door: SOL.toString(), address: '', beta: toHex(sec.beta), psi: toHex(sec.psi), r: toHex(sec.r) } }]);
  const leaf = depositLeaf(h, VALUE, 0n, SEQ, x);
  const event = (o: { door?: bigint; seq?: bigint; leaf?: Uint8Array } = {}): SyncedEvent => ({
    kind: 'deposit', meta,
    log: { kind: 'deposit', seq: o.seq ?? SEQ, door: o.door ?? VALUE, x, leaf: o.leaf ?? leaf, tree: 0, idx: 3 },
  });
  const notes = () => wal.vault.all().filter((e) => e.type === 'note');
  return { wal, x, leaf, event, notes };
}

describe('a deposit event must agree with its own leaf (W-1)', () => {
  it('the check itself: true for the real fields, false when one of them moves', async () => {
    const { x, leaf } = await awaited();
    expect(depositEventIsConsistent(h, { door: VALUE, seq: SEQ, x, leaf })).toBe(true);
    expect(depositEventIsConsistent(h, { door: VALUE + 1n, seq: SEQ, x, leaf })).toBe(false);
    expect(depositEventIsConsistent(h, { door: VALUE, seq: SEQ + 1n, x, leaf })).toBe(false);
    expect(depositEventIsConsistent(h, { door: VALUE, seq: SEQ, x: new Uint8Array(32).fill(1), leaf })).toBe(false);
    expect(depositEventIsConsistent(h, { door: VALUE, seq: SEQ, x, leaf: new Uint8Array(32) })).toBe(false);
    // a field that is not a field element is refused, not thrown
    expect(depositEventIsConsistent(h, { door: VALUE, seq: SEQ, x: new Uint8Array(32).fill(0xff), leaf })).toBe(false);
  });

  it('a real leaf with a changed value writes no note, and the true event still writes it afterwards', async () => {
    const { wal, leaf, event, notes } = await awaited();
    expect(await scanEvents(h, wal.nk, wal.vault, [event({ door: 100n * SOL })], 0n)).toEqual([]);
    expect(notes()).toEqual([]);
    const hits = await scanEvents(h, wal.nk, wal.vault, [event()], 0n);
    expect(hits.map((x) => [x.kind, x.v])).toEqual([['deposit', VALUE]]);
    const note = noteFromEntry(wal.vault.get(`note:${toHex(leaf)}`)!)!;
    expect(note.v).toBe(VALUE);
    expect(toHex(note.rho.subarray(0, 8))).toBe(toHex(new Uint8Array([7, 0, 0, 0, 0, 0, 0, 0])));
    expect(note.idx).toBe(3);
  });

  it('a real leaf with a changed sequence writes no note', async () => {
    const { wal, event, notes } = await awaited();
    expect(await scanEvents(h, wal.nk, wal.vault, [event({ seq: SEQ + 1n })], 0n)).toEqual([]);
    expect(notes()).toEqual([]);
  });

  it('a tampered event and the true one in the same window: only the true one is written', async () => {
    const { wal, leaf, event, notes } = await awaited();
    const hits = await scanEvents(h, wal.nk, wal.vault, [event({ door: 2n * SOL }), event()], 0n);
    expect(hits.length).toBe(1);
    expect(notes().map((e) => e.id)).toEqual([`note:${toHex(leaf)}`]);
    expect(notes()[0].data.v).toBe(VALUE.toString());
  });
});

describe('an own change note must agree with the commitment written before the handoff (W-1)', () => {
  async function change() {
    const wal = makeWallet();
    const sec = freshNoteSecrets(platformCsprng);
    const { x } = depositX(h, wal.nk, 0n, sec.beta, sec.psi, sec.r);
    // two digests standing for the two nullifiers of the VJS (any canonical digests)
    const nf1 = depositLeaf(h, 11n, 0n, 1n, x);
    const nf2 = depositLeaf(h, 12n, 0n, 2n, x);
    const v = 3n * SOL;
    // the change note of slot 0: rho is nf1, s is r, tag 0
    const cm = h.leaf(v, 0n, 0n, nf1, x, sec.r);
    await wal.vault.writePending([{ id: `out:${toHex(cm)}`, type: 'note', value: v.toString(), clear: { kind: 'never' }, data: { v: v.toString(), d: '0', beta: toHex(sec.beta), psi: toHex(sec.psi), r: toHex(sec.r), cm: toHex(cm) } }]);
    const other = depositLeaf(h, 13n, 0n, 3n, x);
    const event = (n1: Uint8Array): SyncedEvent => ({
      kind: 'vjs', meta,
      log: { kind: 'vjs', g: 0, nf1: n1, nf2, cm1: cm, cm2: other, outTree: 0, idx1: 8, idx2: 9, seq1: 20n, seq2: 21n, recordsHash: new Uint8Array(32), nfNextIndexBefore: 4n },
    });
    const entry = () => wal.vault.get(`out:${toHex(cm)}`)!;
    return { wal, nf1, nf2, event, entry };
  }

  it('the event with the true nullifier confirms the note with that rho', async () => {
    const { wal, nf1, event, entry } = await change();
    const hits = await scanEvents(h, wal.nk, wal.vault, [event(nf1)], 0n);
    expect(hits.map((x) => x.kind)).toEqual(['change']);
    expect(entry().data.rho).toBe(toHex(nf1));
    expect(entry().data.idx).toBe('8');
  });

  it('the same commitment under another nullifier confirms nothing, and the true event still does afterwards', async () => {
    const { wal, nf1, nf2, event, entry } = await change();
    expect((await scanEvents(h, wal.nk, wal.vault, [event(nf2)], 0n)).filter((x) => x.kind === 'change')).toEqual([]);
    expect(entry().data.rho).toBeUndefined();
    expect(entry().data.idx).toBeUndefined();
    const hits = await scanEvents(h, wal.nk, wal.vault, [event(nf1)], 0n);
    expect(hits.map((x) => x.kind)).toEqual(['change']);
    expect(entry().data.rho).toBe(toHex(nf1));
  });
});
