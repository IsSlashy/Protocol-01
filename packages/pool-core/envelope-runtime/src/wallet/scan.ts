/**
 * Local matching of synced events against the wallet's own vault (never a
 * query): deposits by their X, VJS outputs by their commitment (own change)
 * or by a request tag (payments received), spends by the nullifier.
 */
import { PublicKey } from '@solana/web3.js';
import { concat, fromHex, toHex, u64le } from '../../../src/felt';
import type { NoteHashes } from '../hashes';
import { depositLeaf, noteLeaf, sliceRequest, type OwnNote } from '../notes';
import { claimOf, matchRequestRecord, requestAmounts, selfValueOf } from '../records';
import { changeSecrets, claimSecrets, selfTag } from '../keys';
import { pkLimbs, type Slot1State } from '../vjs';
import { ed25519 } from '@noble/curves/ed25519.js';
import { TAG_BYTES } from '../records';
import { openStaticRecord } from '../staticAddr';
import { MAX_ATTEMPT_INDEX, REDEEM_ATTEMPTS } from '../constants';
import type { SyncedEvent } from '../sync';
import type { Vault, VaultEntry } from '../vault';

export const ZERO64 = new Uint8Array(64);

/** Whether a deposit event's leaf is the leaf of its own value, queue sequence and X (asset 0: SOL). */
export function depositEventIsConsistent(h: NoteHashes, log: { door: bigint; seq: bigint; x: Uint8Array; leaf: Uint8Array }): boolean {
  try {
    return toHex(depositLeaf(h, log.door, 0n, log.seq, log.x)) === toHex(log.leaf);
  } catch {
    return false; // a field that is not a canonical field element
  }
}

export function noteFromEntry(e: VaultEntry): OwnNote | null {
  const d = e.data;
  if (e.type !== 'note' || d.idx === undefined || d.idx === '') return null;
  return {
    id: e.id, v: BigInt(d.v), a: BigInt(d.a ?? '0'), kind: Number(d.kind ?? '0') as 0 | 1, okind: Number(d.okind ?? '0') as 0 | 1 | 2,
    d: BigInt(d.d ?? '0'), beta: fromHex(d.beta), rho: fromHex(d.rho), psi: fromHex(d.psi), r: fromHex(d.r), s: fromHex(d.s),
    cm: fromHex(d.cm), idx: Number(d.idx), g: BigInt(d.g), era: BigInt(d.era), landedAt: Number(d.landedAt ?? '0'),
    state: d.spent === '1' ? 'spent' : 'maturing', depositAddress: d.address || undefined,
  };
}

/** the vault's entry of the note with commitment `cm` (hex), whatever its id: out:<cm> from a handoff, note:<cm> when found */
export function noteOfCm(vault: Vault, cm: string): VaultEntry | undefined {
  return vault.all().find((e) => e.type === 'note' && e.data.cm === cm);
}

/**
 * dupnote 2026-10-16: the entries of one note (one commitment) that an earlier version wrote twice (out:<cm> at the
 * handoff, note:<cm> at a later scan of its landing) merge into the first one written: spent when either is, and one
 * slot-1 state under its id with the larger attempt counter (R2: no attempt index serves twice). Returns the ids dropped.
 */
export async function mergeNoteCopies(vault: Vault): Promise<string[]> {
  const byCm = new Map<string, VaultEntry[]>();
  for (const e of vault.all()) if (e.type === 'note' && e.data.cm) byCm.set(e.data.cm, [...(byCm.get(e.data.cm) ?? []), e]);
  const dropped: string[] = [];
  for (const es of byCm.values()) {
    if (es.length < 2) continue;
    const [keep, ...rest] = [...es].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    // the first entry's fields, and what only a copy holds (its nf, spent '1' when a sync marked the copy spent).
    // verify4 2026-10-16: a first entry that never saw its landing (the handoff's out:<cm>, a second tab wrote the copy
    // from the landing) holds the input tree and era of its VJS: the leaf, the output tree and era come from the entry
    // that saw the landing
    const landed = (e: VaultEntry) => e.data.idx !== undefined && e.data.idx !== '';
    const seen = landed(keep) ? undefined : es.find(landed);
    const data: Record<string, string> = Object.assign({}, ...rest.map((e) => e.data), keep.data, seen?.data ?? {});
    if (es.some((e) => e.data.spent === '1')) data.spent = '1';
    await vault.update(keep.id, { status: es.some((e) => e.status === 'confirmed') ? 'confirmed' : keep.status, data });
    const states = es.map((e) => vault.get(`slot1:${e.id}`)).filter((s): s is VaultEntry => !!s);
    if (states.some((s) => s.id !== `slot1:${keep.id}`)) {
      const parsed = states.map((s) => JSON.parse(s.data.state) as Slot1State);
      const own = vault.get(`slot1:${keep.id}`) ? (JSON.parse(vault.get(`slot1:${keep.id}`)!.data.state) as Slot1State) : null;
      const state = JSON.stringify({ noteId: keep.id, dummy: own?.dummy ?? parsed.find((p) => p.dummy)?.dummy ?? null, attempts: Math.max(...parsed.map((p) => p.attempts)) });
      if (own) await vault.update(`slot1:${keep.id}`, { data: { state } });
      else await vault.writePending([{ id: `slot1:${keep.id}`, type: 'slot1', value: '0', clear: { kind: 'never' }, data: { state } }]);
    }
    const gone = [...rest.map((e) => e.id), ...rest.map((e) => `slot1:${e.id}`).filter((id) => vault.get(id))];
    await vault.remove(gone);
    dropped.push(...gone);
  }
  return dropped;
}

export interface ScanHit {
  noteId: string; v: bigint; kind: 'deposit' | 'change' | 'received' | 'static-detected'; slot: bigint;
  /** recoverable mode: the index i a note was found under from the words alone */
  index?: bigint;
}

/** Recoverable mode: the derived deposits (by X) and requests (S_i) of a window of indices, found with no vault entry. */
export interface RecoverScan {
  /** Used to recover the deposit signer when the mirror attributes the instruction to this envelope pool. */
  envelopePool?: Uint8Array;
  deposits: Map<string, { i: bigint; beta: Uint8Array; psi: Uint8Array; r: Uint8Array }>;
  requests: { i: bigint; S: Uint8Array; beta: Uint8Array; o: Uint8Array }[];
  /** the seed of change secrets: an own change is found by its self tag, its value read under the self pad (79) */
  self?: Uint8Array;
}

/**
 * recoverable mode: the attempt indices an own output is looked for under (each attempt on one slot-1 note takes the
 * next one, up to MAX_ATTEMPT_INDEX). restore-attempts 2026-10-16: all of them when the VJS spends a note this wallet
 * knows; the first REDEEM_ATTEMPTS otherwise (a link redemption, whose slot-1 note the words do not name)
 */
export const SELF_ATTEMPTS = MAX_ATTEMPT_INDEX + 1;

/** Static addresses to scan: X-Wing secret of each d, and its blind when the vault holds it (else detection only). */
export interface StaticScan { pool: Uint8Array; keys: { d: number; sk: Uint8Array; beta?: Uint8Array }[] }

/**
 * C3 2026-10-19: the amount of a payment to a request, among `amounts` (a fixed amount is the request's own; an open one
 * is read from the body under the record's own pad, then under the raw pad of the records paid before C3), kept only
 * when it rebuilds the landed commitment `cm`. A candidate that is not a field element is not the one.
 */
function requestPayment(h: NoteHashes, amounts: bigint[], o: Uint8Array, S: Uint8Array, nf: Uint8Array, cm: Uint8Array): { v: bigint; cm: Uint8Array } | null {
  const sl = sliceRequest(S);
  const x = h.noteX(o, sl.psi, sl.r);
  for (const v of amounts) {
    let leaf: Uint8Array;
    try { leaf = h.leaf(v, 0n, 0n, nf, x, sl.r); } catch { continue; }
    if (toHex(leaf) === toHex(cm)) return { v, cm: leaf };
  }
  return null;
}

/**
 * The commitment a detected static-address payment opens to under blind beta_d, or null when its fields do not hash.
 * v, d, psi and r come from the record's payload, which the payer chose: a value the hashes refuse (not a field element)
 * is a record without the matching note, and never stops a scan (v1-code finding, 2026-11-30).
 */
function staticCm(h: NoteHashes, nk: Uint8Array, det: Record<string, string>, beta: Uint8Array): string | null {
  try {
    const r = fromHex(det.r);
    const x = h.noteX(h.owner(nk, BigInt(det.d), beta), fromHex(det.psi), r);
    return toHex(h.leaf(BigInt(det.v), 0n, 0n, fromHex(det.rho), x, r));
  } catch {
    return null;
  }
}

/** A detected static-address payment becomes a spendable note once beta_d is known and the commitment checks. */
async function staticNote(h: NoteHashes, nk: Uint8Array, vault: Vault, det: Record<string, string>, beta: Uint8Array): Promise<string | null> {
  if (staticCm(h, nk, det, beta) !== det.cm) return null; // a record without the matching note: ignored
  const psi = fromHex(det.psi);
  const id = `note:${det.cm}`;
  if (vault.get(id)) return id;
  const data = {
    v: det.v, a: '0', kind: '0', okind: '0', d: det.d, beta: toHex(beta), rho: det.rho, psi: det.psi, r: det.r, s: det.r,
    cm: det.cm, idx: det.idx, g: det.g, era: det.era, landedAt: det.landedAt, received: '1',
  };
  await vault.writePending([{ id, type: 'note', value: det.v, clear: { kind: 'never' }, data }]);
  await vault.confirm(id);
  const nf = h.nullifier(nk, beta, fromHex(det.rho), psi, BigInt(det.idx), BigInt(det.g), BigInt(det.era));
  await vault.update(id, { data: { nf: toHex(nf) } });
  return id;
}

/**
 * Apply synced events to the vault: own deposits and outputs become notes
 * (confirmed), own spends are marked. Returns the new notes.
 */
export async function scanEvents(h: NoteHashes, nk: Uint8Array, vault: Vault, events: SyncedEvent[], era: bigint, statics?: StaticScan, recover?: RecoverScan): Promise<ScanHit[]> {
  const hits: ScanHit[] = [];
  // detections made from the words alone become notes once the backed-up blind is back (M19 (iii))
  for (const e of vault.all()) {
    if (e.type !== 'static-detected' || e.data.noteId) continue;
    // D76: one d can have two keys (this pool's own and the words' own): the blind whose note checks is the one
    let id: string | null = null;
    for (const k of statics?.keys ?? []) {
      if (String(k.d) !== e.data.d || !k.beta) continue;
      id = await staticNote(h, nk, vault, e.data, k.beta);
      if (id) break;
    }
    if (id) { await vault.update(e.id, { data: { noteId: id } }); hits.push({ noteId: id, v: BigInt(e.data.v), kind: 'received', slot: 0n }); }
  }
  if (!events.some(ev => ev.kind === 'deposit' || ev.kind === 'vjs')) return hits;
  const byX = new Map<string, VaultEntry>();
  const byCm = new Map<string, VaultEntry>();
  const requests: VaultEntry[] = [];
  const byNf = new Map<string, VaultEntry>();
  for (const e of vault.all()) {
    if ((e.type === 'deposit' || e.type === 'migration') && e.data.x && !e.data.noteId) byX.set(e.data.x, e);
    if (e.type === 'note' && e.data.cm && (e.data.idx === undefined || e.data.idx === '')) byCm.set(e.data.cm, e);
    if (e.type === 'request' && e.data.S) requests.push(e);
    if (e.type === 'note' && e.data.nf && e.data.spent !== '1') byNf.set(e.data.nf, e);
  }
  // restore-attempts 2026-10-16: the nullifiers of every note this wallet knows, spent or not, and of its link payments
  // (their take-back): a VJS that spends one is this wallet's own, its outputs looked for at every attempt index
  const known = new Set<string>();
  for (const e of vault.all()) if ((e.type === 'note' || e.type === 'claim-refund') && e.data.nf) known.add(e.data.nf);
  // verify4 2026-10-16: a link payment made on this device keeps its take-back opening from the handoff, without the
  // claim note's nullifier (vjs.ts writeHandoff). Its landing gives it, so a take-back made on another device restored
  // from the words is known here too
  const refundByCm = new Map<string, VaultEntry>();
  for (const e of vault.all()) if (e.type === 'claim-refund' && !e.data.nf && e.data.cm) refundByCm.set(e.data.cm, e);
  const setNf = async (id: string, n: OwnNote) => {
    const nf = h.nullifier(nk, n.beta, n.rho, n.psi, BigInt(n.idx!), n.g!, n.era!);
    known.add(toHex(nf));
    await vault.update(id, { data: { nf: toHex(nf) } });
  };
  for (const ev of events) {
    if (ev.kind === 'deposit') {
      // audit 2026-12-04 W-1: the value, the sequence and the leaf of a deposit event are the mirror's bytes, and the
      // checkpoint root binds the leaf alone. An event whose leaf is not the one its own value, sequence and X give
      // is not written: its note would carry a wrong value or a wrong rho for good, and never be spendable here. The
      // deposit stays awaited, so a window with the true fields writes it later.
      if (!depositEventIsConsistent(h, ev.log)) continue;
      const found = !byX.has(toHex(ev.log.x)) ? recover?.deposits.get(toHex(ev.log.x)) : undefined;
      if (found && !vault.get(`note:${toHex(ev.log.leaf)}`)) {
        // recoverable mode, from the words alone: the deposit of index i, its secrets derived again
        const id = `note:${toHex(ev.log.leaf)}`;
        const rho = concat(u64le(ev.log.seq), new Uint8Array(24));
        const source = ev.depositor && recover?.envelopePool && toHex(ev.depositor.pool) === toHex(recover.envelopePool)
          ? ev.depositor.signer : ev.meta.feePayer;
        const address = ev.log.migrated ? '' : new PublicKey(source).toBase58();
        const data = {
          v: ev.log.door.toString(), a: '0', kind: '1', okind: '0', d: '0', beta: toHex(found.beta), rho: toHex(rho), psi: toHex(found.psi), r: toHex(found.r),
          s: toHex(ZERO64), cm: toHex(ev.log.leaf), idx: String(ev.log.idx), g: String(ev.log.tree), era: era.toString(),
          landedAt: String(ev.meta.unixTs), address, index: found.i.toString(), x: toHex(ev.log.x), ...(ev.log.migrated ? { migrated: '1' } : { publicDeposit: '1' }),
        };
        await vault.writePending([{ id, type: 'note', value: ev.log.door.toString(), clear: { kind: 'never' }, data }]);
        await vault.confirm(id);
        await setNf(id, noteFromEntry(vault.get(id)!)!);
        hits.push({ noteId: id, v: ev.log.door, kind: 'deposit', slot: ev.meta.slot, index: found.i });
        continue;
      }
      const dep = byX.get(toHex(ev.log.x));
      if (!dep) continue;
      const id = `note:${toHex(ev.log.leaf)}`;
      const rho = concat(u64le(ev.log.seq), new Uint8Array(24));
      const data = {
        v: ev.log.door.toString(), a: '0', kind: '1', okind: '0', d: '0', beta: dep.data.beta, rho: toHex(rho), psi: dep.data.psi, r: dep.data.r,
        s: toHex(ZERO64), cm: toHex(ev.log.leaf), idx: String(ev.log.idx), g: String(ev.log.tree), era: era.toString(),
        landedAt: String(ev.meta.unixTs), address: dep.data.address ?? '', ...(ev.log.migrated ? { migrated: '1' } : { publicDeposit: '1' }),
      };
      await vault.writePending([{ id, type: 'note', value: ev.log.door.toString(), clear: { kind: 'never' }, data }]);
      await vault.confirm(id);
      await vault.update(dep.id, { status: 'confirmed', data: { noteId: id, landedAt: String(ev.meta.unixTs), g: String(ev.log.tree) } });
      await setNf(id, noteFromEntry(vault.get(id)!)!);
      byX.delete(toHex(ev.log.x));
      hits.push({ noteId: id, v: ev.log.door, kind: 'deposit', slot: ev.meta.slot });
    } else if (ev.kind === 'vjs') {
      const l = ev.log;
      const refund = refundByCm.get(toHex(l.cm1));
      if (refund) {
        const nf = toHex(h.nullifierOfLeaf(l.cm1, fromHex(refund.data.rho), fromHex(refund.data.psi), BigInt(l.idx1), BigInt(l.outTree), BigInt(refund.data.era ?? era)));
        await vault.update(refund.id, { data: { nf } });
        known.add(nf);
        refundByCm.delete(toHex(l.cm1));
      }
      const attempts = known.has(toHex(l.nf1)) || known.has(toHex(l.nf2)) ? SELF_ATTEMPTS : REDEEM_ATTEMPTS;
      for (const nf of [l.nf1, l.nf2]) {
        const spent = byNf.get(toHex(nf));
        if (spent) { await vault.update(spent.id, { data: { spent: '1' } }); byNf.delete(toHex(nf)); }
      }
      const cms = [l.cm1, l.cm2];
      const idxs = [l.idx1, l.idx2];
      const nfs = [l.nf1, l.nf2];
      for (let j = 0; j < 2; j++) {
        const own = byCm.get(toHex(cms[j]));
        if (own) {
          const data = { idx: String(idxs[j]), g: String(l.outTree), era: era.toString(), rho: toHex(nfs[j]), s: own.data.r, kind: '0', okind: '0', a: '0', landedAt: String(ev.meta.unixTs), cm: toHex(cms[j]) };
          // audit 2026-12-04 W-1: the note's rho is the nullifier this event names for its slot, the mirror's bytes.
          // The leaf of the note with that rho must be the commitment the wallet wrote before the handoff; otherwise
          // nothing is written and the note stays awaited (a wrong rho would make it unspendable here for good).
          const cand = noteFromEntry({ ...own, data: { ...own.data, ...data } });
          let agrees = false;
          try { agrees = !!cand && toHex(noteLeaf(h, nk, cand)) === toHex(cms[j]); } catch { agrees = false; }
          if (!agrees) continue;
          await vault.update(own.id, { status: 'confirmed', data });
          await setNf(own.id, noteFromEntry(vault.get(own.id)!)!);
          byCm.delete(toHex(cms[j]));
          hits.push({ noteId: own.id, v: BigInt(own.data.v), kind: 'change', slot: ev.meta.slot });
          continue;
        }
        let found = false;
        for (const q of requests) {
          if (q.data.paid === '1') continue;
          const S = fromHex(q.data.S);
          const i = matchRequestRecord(ev.meta.records[j], S, l.nf1, j);
          if (i === null) continue;
          const fixed = BigInt(q.data.amount);
          const paid = requestPayment(h, fixed === 0n ? requestAmounts(ev.meta.records[j], S, l.nf1, j, i) : [fixed], fromHex(q.data.o), S, nfs[j], cms[j]);
          if (!paid) continue; // a tag without the matching note: ignored
          const { v, cm } = paid;
          const sl = sliceRequest(S);
          const id = `note:${toHex(cm)}`;
          const data = {
            v: v.toString(), a: '0', kind: '0', okind: '0', d: '0', beta: q.data.beta, rho: toHex(nfs[j]), psi: toHex(sl.psi), r: toHex(sl.r), s: toHex(sl.r),
            cm: toHex(cm), idx: String(idxs[j]), g: String(l.outTree), era: era.toString(), landedAt: String(ev.meta.unixTs), received: '1',
          };
          await vault.writePending([{ id, type: 'note', value: v.toString(), clear: { kind: 'never' }, data }]);
          await vault.confirm(id);
          await vault.update(q.id, { data: { paid: '1' } });
          await setNf(id, noteFromEntry(vault.get(id)!)!);
          hits.push({ noteId: id, v, kind: 'received', slot: ev.meta.slot });
          found = true;
          break;
        }
        // recoverable mode, from the words alone: a payment to request i (an open amount carries its value)
        for (const q of found ? [] : recover?.requests ?? []) {
          const i = matchRequestRecord(ev.meta.records[j], q.S, l.nf1, j);
          if (i === null) continue;
          const paid = requestPayment(h, requestAmounts(ev.meta.records[j], q.S, l.nf1, j, i), q.o, q.S, nfs[j], cms[j]);
          if (!paid) continue; // a fixed amount paid before decision 79 is not in the record: not found from the words
          const { v, cm } = paid;
          const sl = sliceRequest(q.S);
          const id = `note:${toHex(cm)}`;
          if (!vault.get(id)) {
            const data = {
              v: v.toString(), a: '0', kind: '0', okind: '0', d: '0', beta: toHex(q.beta), rho: toHex(nfs[j]), psi: toHex(sl.psi), r: toHex(sl.r), s: toHex(sl.r),
              cm: toHex(cm), idx: String(idxs[j]), g: String(l.outTree), era: era.toString(), landedAt: String(ev.meta.unixTs), received: '1', index: q.i.toString(),
            };
            await vault.writePending([{ id, type: 'note', value: v.toString(), clear: { kind: 'never' }, data }]);
            await vault.confirm(id);
            await setNf(id, noteFromEntry(vault.get(id)!)!);
            hits.push({ noteId: id, v, kind: 'received', slot: ev.meta.slot, index: q.i });
          }
          found = true;
          break;
        }
        // recoverable mode, from the words alone: an own change (or merge output) by its self tag, value under the pad
        if (!found && recover?.self) {
          for (let i = 0; i < attempts && !found; i++) {
            const tag = selfTag(recover.self, l.nf1, j, i);
            let eq = true;
            for (let k = 0; k < TAG_BYTES; k++) if (tag[k] !== ev.meta.records[j][k]) eq = false;
            if (!eq) continue;
            // restore-record: an own output that spends a link payment of this wallet is its take-back
            for (const c of vault.all()) {
              if (c.type === 'claim-refund' && c.data.nf && c.data.refunded !== '1' && (c.data.nf === toHex(l.nf1) || c.data.nf === toHex(l.nf2))) await vault.update(c.id, { data: { refunded: '1' } });
            }
            const sec = changeSecrets(recover.self, l.nf1, j, i);
            const v = selfValueOf(ev.meta.records[j], recover.self, l.nf1, j, i);
            const o = h.owner(nk, 0n, sec.beta);
            const cm = h.leaf(v, 0n, 0n, nfs[j], h.noteX(o, sec.psi, sec.r), sec.r);
            if (toHex(cm) !== toHex(cms[j])) continue; // a self tag without the matching note: ignored
            const id = `note:${toHex(cm)}`;
            // dupnote 2026-10-16: the change this device handed over is kept as out:<cm> (vjs.ts writeHandoff); a scan of
            // the same landing again (a reopen, a second tab) found it here and wrote it a second time
            if (!noteOfCm(vault, toHex(cm))) {
              const data = {
                v: v.toString(), a: '0', kind: '0', okind: '0', d: '0', beta: toHex(sec.beta), rho: toHex(nfs[j]), psi: toHex(sec.psi), r: toHex(sec.r), s: toHex(sec.r),
                cm: toHex(cm), idx: String(idxs[j]), g: String(l.outTree), era: era.toString(), landedAt: String(ev.meta.unixTs),
              };
              await vault.writePending([{ id, type: 'note', value: v.toString(), clear: { kind: 'never' }, data }]);
              await vault.confirm(id);
              await setNf(id, noteFromEntry(vault.get(id)!)!);
              hits.push({ noteId: id, v, kind: 'change', slot: ev.meta.slot });
            }
            found = true;
          }
        }
        // restore-record 2026-10-15, recoverable mode: a link payment of this wallet (output 0) by its claim tag; its take-back
        // entry is rebuilt from the seed, value and expiry under the claim pad, and checked against the landed leaf
        if (!found && j === 0 && recover?.self) {
          for (let i = 0; i < attempts && !found; i++) {
            const c = claimOf(ev.meta.records[0], recover.self, l.nf1, i);
            if (!c) continue;
            const s = claimSecrets(recover.self, c.seed);
            const pkB = ed25519.getPublicKey(s.linkKey);
            const oRef = h.owner(nk, 0n, s.betaRef);
            const cm = h.leaf(c.v, 0n, 2n, l.nf1, h.noteX(h.claimOwner(pkLimbs(pkB), oRef, c.tExp), s.psi, s.r), s.r);
            if (toHex(cm) !== toHex(cms[0])) continue; // a claim tag without the matching note: ignored
            found = true;
            const id = `refund:${toHex(cm)}`;
            if (vault.get(id)) break;
            const nf = h.nullifierOfLeaf(cm, l.nf1, s.psi, BigInt(idxs[0]), BigInt(l.outTree), era);
            const data = {
              cm: toHex(cm), rho: toHex(l.nf1), v: c.v.toString(), psi: toHex(s.psi), r: toHex(s.r), betaRef: toHex(s.betaRef), oRef: toHex(oRef), pkB: toHex(pkB),
              linkKey: toHex(s.linkKey), tExp: c.tExp.toString(), g: String(l.outTree), era: era.toString(), nf: toHex(nf),
              // verify10-2026-10-18: rebuilt from the words, so an X lock's draft (never on chain) is not known here
              rb: '1',
            };
            // like the entry the handoff writes (vjs.ts writeHandoff), with the claim note's nullifier to see a take-back
            await vault.writePending([{ id, type: 'claim-refund', value: c.v.toString(), clear: { kind: 'never' }, data }]);
            known.add(data.nf);
          }
        }
        if (found || !statics) continue;
        for (const k of statics.keys) {
          const got = openStaticRecord(ev.meta.records[j], k.sk, { nf1: l.nf1, j, cm: cms[j], pool: statics.pool });
          if (!got || got.d !== k.d) continue;
          const det = {
            v: got.v.toString(), d: String(got.d), psi: toHex(got.psi), r: toHex(got.r), rho: toHex(nfs[j]), cm: toHex(cms[j]),
            idx: String(idxs[j]), g: String(l.outTree), era: era.toString(), landedAt: String(ev.meta.unixTs),
          };
          // with the blind at hand, a record whose note does not check is no payment: no detection, no hit
          if (k.beta && staticCm(h, nk, det, k.beta) !== det.cm) continue;
          const did = `sdet:${det.cm}`;
          if (!vault.get(did)) await vault.writePending([{ id: did, type: 'static-detected', value: det.v, clear: { kind: 'never' }, data: det }]);
          const id = k.beta ? await staticNote(h, nk, vault, det, k.beta) : null;
          if (id && vault.get(id)?.data.nf) known.add(vault.get(id)!.data.nf);
          if (id) await vault.update(did, { data: { noteId: id } });
          hits.push({ noteId: id ?? did, v: got.v, kind: id ? 'received' : 'static-detected', slot: ev.meta.slot });
          break;
        }
      }
    }
  }
  return hits;
}
