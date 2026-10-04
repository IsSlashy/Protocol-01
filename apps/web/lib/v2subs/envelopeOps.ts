// Envelope operations of the subscription wallet (SUBS 1.3, 1.4, 1.6, 1.10): set aside and back
// up an envelope before anything leaves the device, hand its creation to the core, send its
// opening sealed to the license server, take envelopes back.
import {
  buildCreation, buildTakeBack, bytesToHex, envelopeCm, envelopeNf, envelopeOwner, freshEnvSecrets, hexToBytes,
  merchantInput, openingMessage, ownerDigest, pairByTree, recoverableEnvSecrets, sealOpening, verifyReceipt,
  type D4, type EnvelopeBody, type EnvelopeOpening, type OwnInput, type Receipt, type WalletEnv,
} from '@protocol-01/pay-core/subs-v2';
import type { MatureNote, SubsCore } from './coreAdapter';
import type { LicenseClient } from './licenseClient';
import { serialize, type EnvRecord, type SubRecord } from './records';

export class SubsError extends Error {
  constructor(readonly code: 'dry' | 'backup' | 'guard' | 'receipt' | 'relay' | 'offer' | 'needs-confirmation' | 'blocked' | 'held') {
    super(code);
  }
}

/** inputs of one tree for P + F: exact, or a change of at least V_min (never abandoned) */
export function selectInputs(notes: MatureNote[], need: bigint, V_min: bigint, reserved: Set<string>): MatureNote[] | null {
  const free = notes.filter((n) => !reserved.has(n.id)).sort((a, b) => (a.v < b.v ? -1 : 1));
  const ok = (v: bigint) => v === need || v >= need + V_min;
  const one = free.find((n) => ok(n.v));
  if (one) return [one];
  for (let i = 0; i < free.length; i++)
    for (let j = i + 1; j < free.length; j++) if (free[i].g === free[j].g && ok(free[i].v + free[j].v)) return [free[i], free[j]];
  return null;
}

export async function prepareEnvelope(
  core: SubsCore,
  rec: SubRecord,
  m: number,
  tDue: number,
  reserved: Set<string>,
  ms?: Uint8Array,
): Promise<EnvRecord> {
  const pool = await core.pool();
  const P = rec.offer.body.P;
  const ins = selectInputs(await core.matureNotes(), P + pool.F, pool.V_min, reserved);
  if (!ins) throw new SubsError('dry');
  const key = `${rec.sched.run}:${m}`;
  const c = rec.creations.get(key) ?? 0;
  const secrets =
    rec.mode === 'recoverable' && ms ? recoverableEnvSecrets(ms, hexToBytes(rec.sid), rec.sched.run, m, c) : freshEnvSecrets();
  const rho = await core.nullifierOf(ins[0].id);
  const opening: EnvelopeOpening = {
    run: rec.sched.run, m, P, tDue, oS: ownerDigest(core.nk(), secrets.d_S, secrets.beta_S),
    oM: rec.offer.body.o_M.map((x) => BigInt(x)) as unknown as D4, psi: secrets.psi, r: secrets.r, rho, a: pool.a,
  };
  const cm = envelopeCm(opening);
  // the full opening before anything leaves the device; a failed write defers the creation
  try {
    await core.backup.writePending(`env:${cm}`, serialize({ sid: rec.sid, opening, secrets, inputs: ins.map((n) => n.id) }));
  } catch {
    throw new SubsError('backup');
  }
  rec.creations.set(key, c + 1);
  for (const n of ins) reserved.add(n.id);
  const env: WalletEnv = { run: rec.sched.run, m, tDue, state: 'created', receipt: false, handoff: -1, tree: ins[0].g, openingSent: false };
  const er: EnvRecord = { opening, secrets, cm, env, inputs: ins.map((n) => n.id) };
  rec.envs.set(cm, er);
  return er;
}

export async function handoffCreation(core: SubsCore, rec: SubRecord, er: EnvRecord, notes: MatureNote[]): Promise<void> {
  const pool = await core.pool();
  const inputs: OwnInput[] = er.inputs.map((id) => {
    const n = notes.find((x) => x.id === id);
    if (!n) throw new SubsError('dry');
    return { kind: 'own', noteId: n.id, v: n.v, tree: n.g };
  });
  const spec = buildCreation({
    envelope: { kind: 'envelope', okind: 2, v: er.opening.P, o: envelopeOwner(er.opening), psi: er.opening.psi, r: er.opening.r },
    inputs, F: pool.F, V_min: pool.V_min,
  });
  const res = await core.sendVjs(spec);
  er.env.handoff = res.landedSlot;
  er.env.state = 'landed';
  er.idx = res.idx[0];
  er.g = res.g;
  er.era = res.era;
  er.nf = envelopeNf(er.opening, res.idx[0], res.g, res.era);
  rec.sched.envs.push(er.env);
  rec.replay.landed(er.cm, res.landedSlot);
}

export async function sendOpening(client: LicenseClient, rec: SubRecord, er: EnvRecord): Promise<boolean> {
  const sealed = await sealOpening(hexToBytes(rec.offer.body.xwingPk), openingMessage(hexToBytes(rec.sid), hexToBytes(rec.a_r), er.opening));
  const r = (await client.envelope(bytesToHex(sealed))) as Receipt<EnvelopeBody> | null;
  er.env.openingSent = true;
  if (!r || !verifyReceipt(r, 'envelope', rec.offer.body.receiptPk)) return false;
  const b = r.body;
  if (b.sid !== rec.sid || b.cm !== er.cm || b.run !== er.opening.run || b.m !== er.opening.m || b.tDue !== er.opening.tDue) return false;
  er.env.receipt = true;
  er.receipt = r as Receipt<unknown>;
  rec.receipts.push(r as Receipt<unknown>);
  rec.replay.addEnvelope({ run: b.run, m: b.m, tDue: b.tDue, cm: b.cm });
  return true;
}

export async function takeBack(core: SubsCore, rec: SubRecord, ers: EnvRecord[]): Promise<number> {
  const pool = await core.pool();
  let n = 0;
  for (const group of pairByTree(ers.map((e) => ({ ...e, tree: e.env.tree })))) {
    const spec = buildTakeBack(
      group.map((e) => ({ kind: 'envelope' as const, opening: e.opening, branch: 'takeback' as const, d: e.secrets.d_S, beta: e.secrets.beta_S, tree: e.env.tree })),
      pool.F,
    );
    await core.sendVjs(spec);
    for (const e of group) rec.envs.get(e.cm)!.env.state = 'takenBack';
    n += 1;
  }
  return n;
}

export const mOf = (rec: SubRecord) => merchantInput(hexToBytes(rec.offer.body.receiptPk), rec.offer.body.merchantId);
