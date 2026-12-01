/**
 * One smoke per path of the envelope runtime (review task 4, 2026-11-30), on a nine-door envelope pool: the deposit
 * plan, the sync, the proof call, the relay request and the claim, each run for real by the wallet against the
 * simulated pool, the relayer behind its HTTP handlers, the mirror, and the prover on the runtime's own blob. Nothing
 * here is a stub of the runtime: the only stand-ins are the chain (SimPool) and the network (an in-process fetch).
 */
import { describe, expect, it } from 'vitest';
import { F, LAMPORTS_PER_SOL as SOL } from '../src/constants';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP, envelopeDepositQuote } from '../src/fixedEnvelope';
import { decodeClaimLink } from '../src/claim';
import { fresh, world } from './world';

const params = { C_note: ENVELOPE_NOTE_CAP, claimsOn: true, doors: [...ENVELOPE_FUNDING_DOORS], depositFeeBps: 0n };

async function setup() {
  const w = world({ params });
  const sender = w.mk();
  const receiver = w.mk();
  await sender.wal.create();
  await receiver.wal.create();
  const payer = fresh(), funder = fresh();
  const sent: { door: bigint; x: Uint8Array }[] = [];
  const signer = {
    address: payer.toBase58(), funders: async () => [funder.toBase58()],
    sendDeposit: async (door: bigint, x: Uint8Array) => { sent.push({ door, x }); return w.sim.deposit(payer.toBytes(), door + F, x, funder.toBytes()); },
  };
  const peers = (face: bigint, count: number) => {
    for (let i = 0; i < count; i++) w.sim.deposit(fresh().toBytes(), face + F, new Uint8Array(32).fill((i % 30) + 1), fresh().toBytes());
  };
  const checkpoint = async () => {
    w.sim.endEpoch();
    w.setClock(w.sim.unixTs);
    await sender.wal.sync();
    await receiver.wal.sync();
  };
  return { w, sender, receiver, signer, sent, peers, checkpoint };
}

describe('the envelope runtime, one smoke per path', () => {
  it('deposit plan: doors only, no spread on the envelope pool, one door per deposit, the note worth face + F', async () => {
    const { sender, signer, sent } = await setup();
    const plan = sender.wal.planDeposit({ targetLamports: 7n * SOL });
    expect(plan.pieces.reduce((s, x) => s + x, 0n)).toBeGreaterThanOrEqual(7n * SOL);
    for (const piece of plan.pieces) expect(ENVELOPE_FUNDING_DOORS).toContain(piece);
    expect(plan.spreadSeconds.every((s) => s === 0)).toBe(true);
    expect(sender.wal.depositSpreadSeconds()).toBe(0);
    await expect(sender.wal.deposit(6n * SOL, signer)).rejects.toMatchObject({ code: 'door' });
    await expect(sender.wal.depositMany([SOL, 2n * SOL], signer)).rejects.toMatchObject({ code: 'deposit-split' });
    expect(sent).toEqual([]);
    expect(envelopeDepositQuote(SOL, sender.wal.poolParams()).noteValue).toBe(SOL + F);
    await sender.wal.deposit(SOL, signer);
    expect(sent.map((s) => s.door)).toEqual([SOL]);
    expect(sent[0].x).toHaveLength(32);
    expect(sender.events.some((e) => e.kind === 'depositSent' && e.door === SOL)).toBe(true);
  });

  it('sync, proof call, relay request and claim: a 1 SOL claim link paid, landed and claimed', async () => {
    const { w, sender, receiver, signer, peers, checkpoint } = await setup();
    await sender.wal.deposit(SOL, signer);
    await sender.wal.vault().restoreTest();
    await sender.wal.deposit(2n * SOL, signer);
    peers(SOL, 25);
    peers(2n * SOL, 25);
    // sync: the mirror's windows and the checkpoint make both envelopes ready
    expect(sender.wal.balance().v2.envelopes ?? []).toEqual([]);
    await checkpoint();
    expect(sender.wal.balance().v2.envelopes!.map((e) => e.faceSol).sort()).toEqual([1, 2]);
    expect(sender.events.filter((e) => e.kind === 'depositConfirmed')).toHaveLength(2);

    // proof call and relay request: one proof on the runtime's blob, one relay request carrying it
    await sender.wal.vault().restoreTest();
    const plan = sender.wal.planPayment({ to: { kind: 'claim' }, amountLamports: SOL + F });
    expect(plan.guard.verdict, JSON.stringify(plan.guard.reasons)).toBe('send');
    const relayBefore = w.requests.filter((r) => new URL(r.url).pathname === '/api/v2/relay' && r.body).length;
    const paid = await sender.wal.send(await sender.wal.prepare(plan), { waitLandingMs: 15_000 });
    expect(sender.events.some((e) => e.kind === 'proofStarted')).toBe(true);
    expect(sender.events.some((e) => e.kind === 'proofComputed')).toBe(true);
    expect(w.requests.filter((r) => new URL(r.url).pathname === '/api/v2/relay' && r.body).length).toBeGreaterThan(relayBefore);
    expect(paid.slot).toBeTruthy();

    // the claim link: the envelope format (F7), worth the face plus the claim fee
    const link = paid.claimLink!;
    expect(link.startsWith('styx-claim:')).toBe(true);
    expect(Buffer.from(link.slice('styx-claim:'.length), 'base64url')[0]).toBe(3);
    expect(decodeClaimLink(link).v).toBe(SOL + F);

    // claim: the payee's wallet proves with the link's own key, the note lands as a 1 SOL envelope
    await checkpoint();
    const claimed = await receiver.wal.claim(link, { waitLandingMs: 15_000 });
    expect(claimed.slot).toBeTruthy();
    await checkpoint();
    expect(receiver.wal.balance().v2.envelopes).toEqual([expect.objectContaining({ faceSol: 1 })]);
    await expect(receiver.wal.claim(link, { waitLandingMs: 15_000 })).rejects.toThrow();
  }, 60_000);
});
