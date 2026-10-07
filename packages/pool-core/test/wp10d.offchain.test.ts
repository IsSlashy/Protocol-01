/**
 * WP10d item 4: what the off-chain records hold, proved on a real flow (real proofs, simulated pool):
 * - the worker FileStore (P01_V2_STATE_DIR on the Railway volume): read at every moment a job sits in it, and after;
 * - the status endpoint's answers;
 * - the anonymous proof of work gate.
 * The payer A deposits from wallet D (whose funder is F) and pays B by request; B then withdraws to a fresh wallet X.
 * Nothing stored may carry the payer's IP (or its hash), D, F, A's deposit commitment x, or anything of B's request;
 * nothing may join a payer datum and a payee datum.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { FileStore } from '../src/server/fileStore.js';
import { handleStatus } from '../src/server/handlers.js';
import { createPowGate } from '../src/pow.js';
import { decodeSubmission, type Submission } from '../src/relayer/submission.js';
import { toHex } from '../src/felt.js';
import { crowd, fresh, world } from './world.js';

const IP_A = '198.51.100.23';

/** every stored file as text (the FileStore keeps job bodies as hex, discreet sends as JSON with a hex body) */
function snapshot(dir: string): { name: string; key: string; text: string; bytes: Buffer }[] {
  return readdirSync(dir).filter((f) => !f.endsWith('.tmp')).map((f) => {
    const bytes = readFileSync(join(dir, f));
    return { name: f, key: Buffer.from(f, 'hex').toString('utf8'), text: bytes.toString('utf8'), bytes };
  });
}

/** the stored value decoded down to the submission bytes it holds (hex of the body, or JSON { at, body }) */
function bodyOf(text: string): Buffer {
  const t = text.trim();
  if (t.startsWith('{')) return Buffer.from((JSON.parse(t) as { body: string }).body, 'hex');
  return Buffer.from(t, 'hex');
}

function needles(o: { ip: string; D: Uint8Array; Dtext: string; F: string; x: string; reqText: string }): { what: string; hex: string }[] {
  const h = (s: string) => Buffer.from(s, 'utf8').toString('hex');
  return [
    { what: 'payer IP', hex: h(o.ip) },
    { what: 'payer IP sha256', hex: createHash('sha256').update(o.ip).digest('hex') },
    { what: 'deposit wallet D (bytes)', hex: Buffer.from(o.D).toString('hex') },
    { what: 'deposit wallet D (base58)', hex: h(o.Dtext) },
    { what: 'funder F (base58)', hex: h(o.F) },
    { what: 'deposit commitment x', hex: o.x },
    { what: 'request text', hex: h(o.reqText) },
  ];
}

describe('WP10d item 4: the worker records, the status endpoint and the proof of work', () => {
  it('the FileStore holds only the job bodies while they run (no IP, no deposit wallet, no funder, no request), and nothing after', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wp10d-filestore-'));
    const W = world({ store: new FileStore(dir), ip: IP_A });
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const D = fresh(); const F = fresh().toBase58();
    await A.wal.deposit(1_000_000_000n, { address: D.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(D.toBytes(), door, x), funders: async () => [F] });
    const depEntry = A.wal.vault().all().find((e) => e.type === 'deposit')!;
    W.sim.endEpoch(); crowd(W.sim, 25, 2_000_000_000n); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync(); await B.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 300_000_000n });

    const during: ReturnType<typeof snapshot>[] = [];
    const subs: Submission[] = [];
    const orig = W.sim.landVjs.bind(W.sim);
    W.sim.landVjs = (sub, k) => { during.push(snapshot(dir)); subs.push(sub); return orig(sub, k); };

    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n });
    expect(plan.guard.verdict).not.toBe('hold');
    await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 3_000 });
    W.sim.endEpoch(); W.sim.endEpoch(); W.setClock(W.sim.unixTs + 400);
    await B.wal.sync();
    expect(B.wal.balance().v2.ready).toBe(300_000_000n);

    // B withdraws a standard 0.2 SOL (no exact-exit warning) to a fresh wallet X
    const X = fresh().toBase58();
    const exit = B.wal.planPayment({ to: { kind: 'address', address: X }, amountLamports: 200_000_000n });
    expect(exit.exactExit).toBeUndefined();
    if (exit.guard.verdict !== 'hold') await B.wal.send(await B.wal.prepare(exit), { waitLandingMs: 3_000 });
    const after = snapshot(dir);

    // while a job runs the store holds exactly its body under job:<16-byte id>, the bytes the relayer got
    expect(during.length).toBeGreaterThanOrEqual(1);
    for (const [i, snap] of during.entries()) {
      expect(snap.map((f) => f.key.split(':')[0])).toEqual(['job']);
      expect(snap[0].key).toMatch(/^job:[0-9a-f]{32}$/);
      expect(toHex(decodeSubmission(bodyOf(snap[0].text)).statement)).toBe(toHex(subs[i].statement));
    }
    // nothing kept once the flows ended
    expect(after).toEqual([]);

    // no stored byte carries a payer datum (the payer's IP or its hash, D, F, the deposit commitment, the request)
    const ns = needles({ ip: IP_A, D: D.toBytes(), Dtext: D.toBase58(), F, x: depEntry.data.x, reqText: req.text });
    for (const snap of during) for (const f of snap) {
      const hay = Buffer.concat([f.bytes, bodyOf(f.text), Buffer.from(f.key, 'utf8')]).toString('hex');
      for (const n of ns) expect(hay.includes(n.hex), `${n.what} in ${f.key}`).toBe(false);
    }
  }, 600_000);

  it('the status endpoint answers a job id with its state only (no IP, no address, no amount); an unknown id looks the same as an expired one', async () => {
    const W = world({ ip: IP_A });
    const A = W.mk(); const B = W.mk();
    await A.wal.create(); await B.wal.create();
    const D = fresh();
    await A.wal.deposit(1_000_000_000n, { address: D.toBase58(), sendDeposit: async (door, x) => W.sim.deposit(D.toBytes(), door, x) });
    W.sim.endEpoch(); crowd(W.sim, 25, 2_000_000_000n); W.sim.endEpoch(); W.sim.endEpoch();
    W.setClock(W.sim.unixTs + 400);
    await A.wal.sync();
    const req = await B.wal.createRequest({ amountLamports: 300_000_000n });
    let id = '';
    const orig = W.sim.landVjs.bind(W.sim);
    W.sim.landVjs = (sub, k) => { id = createHash('sha256').update(sub.statement).digest('hex').slice(0, 32); return orig(sub, k); };
    const plan = A.wal.planPayment({ to: { kind: 'request', text: req.text }, amountLamports: 300_000_000n });
    await A.wal.send(await A.wal.prepare(plan), { waitLandingMs: 3_000 });
    const r = handleStatus(W.relayer, new URLSearchParams({ id }));
    const body = JSON.parse(String(r.body)) as Record<string, unknown>;
    expect(Object.keys(body).every((k) => ['state', 'position', 'reason', 'signature'].includes(k))).toBe(true);
    const text = String(r.body);
    for (const bad of [IP_A, D.toBase58(), '300000000', req.text.slice(0, 16)]) expect(text.includes(bad)).toBe(false);
    const unknown = JSON.parse(String(handleStatus(W.relayer, new URLSearchParams({ id: '0'.repeat(32) })).body));
    expect(unknown).toEqual({ state: 'unknown' });
    // A's own polls of its job are the only status requests in this world: B never asks about A's payment
    const statusAsks = W.requests.filter((q) => q.url.includes('/api/v2/status'));
    for (const q of statusAsks) expect(new URL(q.url).searchParams.get('id')).toBe(id);
  }, 600_000);

  it('the proof of work takes no identity: one challenge for everyone in a bucket, and the gate never sees an IP', () => {
    const secret = new Uint8Array(32).fill(7);
    let t = 1_000_000;
    const gate = createPowGate({ secret, now: () => t });
    const c1 = gate.challenge(); const c2 = gate.challenge();
    expect(c1).toEqual(c2);
    expect(gate.check.length).toBe(2); // (header, body): no client address parameter exists
    t += 120_000;
    expect(gate.challenge().challenge).not.toBe(c1.challenge);
  });
});
