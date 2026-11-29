/** Relayer: principal goal (c), M9, M16 (responses), M18 (pre-upload checks), discreet window. */
import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  ACK_BYTES, ACK_DELAY_MS, coverSubmission, createRelayer, jobIdOf, encodeSubmission, preUploadChecks,
  type RelayerPoolView, type Submission,
} from '../src/relayer/index.js';
import { computeExt, encodeStatement, type Statement } from '../src/vjs.js';
import { F, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { toHex } from '../src/felt.js';
import { MemoryStore } from '../src/vault.js';
import { liveNullifiers, nfModelWithTail, nullifierView } from '../src/relayer/service.js';
import { PoolReplica } from '../src/sync.js';
import { NfModel, nfValue } from '../src/chain/nft.js';
import { h } from './fixture.js';

const POOL = new Uint8Array(32).fill(7);
const rb = (n: number) => randomBytes(platformCsprng, n);

function makeSub(over: Partial<Statement> = {}, mode: 'immediate' | 'discreet' = 'immediate'): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32),
    a: 0n, vOut: 0n, fee: F, cNote: 10_000_000_000n, bDep: 10n, bExit: 10n, tLo: 1_000n, tHi: 3_000n,
    pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: 2_000_000n, g: 0n, era: 0n, ...over,
  };
  st.ext = over.ext ?? computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode, kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
}

function view(over: Partial<RelayerPoolView> = {}): RelayerPoolView {
  return {
    era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 1_000_000_000n },
    inFlight: [], queueFree: 64, currentTreeRoom: 1_000, nextTreeOpen: false, canOpenNextTree: true,
    slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL, ...over,
  };
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

function harness(v: () => RelayerPoolView = () => view(), verify = true, over: Partial<Parameters<typeof createRelayer>[0]> = {}) {
  const flows: Submission[] = [];
  const logs: string[] = [];
  const waits: number[] = [];
  const store = new MemoryStore();
  const relayer = createRelayer({
    endpoints: ['https://a.example', 'https://b.example'],
    transport: { runFlow: async (s) => { flows.push(s); return 'sig' + flows.length; } },
    view: async () => v(), verifyProof: () => verify, rng: platformCsprng, epochSlots: 750n, store,
    now: () => 0, sleep: async (ms) => { waits.push(ms); }, rateWindowMs: 60_000, ratePerWindow: 3,
    log: (l) => logs.push(l), ...over,
  });
  return { relayer, flows, logs, waits, store };
}

describe('relayer: principal goal (c) and M9', () => {
  it.each(['envelope-crowd', 'envelope-profile'] as const)('enforces %s before verifying, including persisted and deferred jobs', async (reason) => {
    let sufficient = false;
    let proofs = 0;
    const H = harness(() => view(reason === 'envelope-profile' ? { envelopeProfileMismatch: !sufficient } : { envelopeCrowd: () => sufficient }), true, {
      requireEnvelopeProfile: reason === 'envelope-profile', verifyProof: () => { proofs++; return true; },
    });
    const statement = reason === 'envelope-crowd' ? { vOut: 1_000_000_000n } : {};
    const sub = makeSub(statement);
    const id = jobIdOf(sub.statement);
    const body = encodeSubmission(sub);
    await H.relayer.submit('test', body); await H.relayer.idle();
    expect(H.relayer.status(id)).toMatchObject({ state: 'refused', reason });
    await H.store.put('job:' + id, new TextEncoder().encode(toHex(body)));
    await H.relayer.resume(); await H.relayer.idle();
    expect(H.relayer.status(id)).toMatchObject({ state: 'refused', reason });
    expect(proofs).toBe(0); expect(H.flows).toHaveLength(0);
    sufficient = true;
    const deferred = makeSub(statement, 'discreet');
    const deferredId = jobIdOf(deferred.statement);
    await H.relayer.submit('test', encodeSubmission(deferred)); await H.relayer.idle();
    expect(H.relayer.status(deferredId).state).toBe('discreet');
    sufficient = false;
    expect(await H.relayer.tick(20_000n)).toEqual([]);
    expect(H.relayer.status(deferredId)).toMatchObject({ state: 'refused', reason });
    expect(H.flows).toHaveLength(0);
  });
  it('no store entry and no log line carries an IP or its hash after a run', async () => {
    const H = harness();
    const ips = ['203.0.113.7', '198.51.100.23', '2001:db8::1'];
    for (const ip of ips) {
      await H.relayer.submit(ip, encodeSubmission(makeSub()));
      await H.relayer.submit(ip, encodeSubmission(makeSub({}, 'discreet')));
      await H.relayer.submit(ip, coverSubmission(platformCsprng));
    }
    await settle();
    expect(H.flows.length).toBe(3);
    const needles = ips.flatMap((ip) => [ip, toHex(sha256(new TextEncoder().encode(ip)))]);
    const dump: string[] = [...H.logs];
    for (const k of await H.store.keys()) {
      dump.push(k, new TextDecoder().decode((await H.store.get(k))!));
    }
    expect(dump.length).toBeGreaterThan(3);
    for (const n of needles) for (const line of dump) expect(line.includes(n)).toBe(false);
    // stored discreet entries carry no time finer than the window: only the release slot and the body
    for (const k of await H.store.keys()) {
      expect(Object.keys(JSON.parse(new TextDecoder().decode((await H.store.get(k))!))).sort()).toEqual(['at', 'body']);
    }
  });

  it('M9: the fields received are listed by name; the IP is not a stored field', async () => {
    const H = harness();
    await H.relayer.submit('203.0.113.7', encodeSubmission(makeSub()));
    await settle();
    expect([...H.relayer.receivedFields()].sort()).toEqual(['kind', 'mode', 'proof', 'recipient', 'record_1', 'record_2', 'statement']);
  });
});

describe('relayer: M16 responses', () => {
  it('real, refused, cover, malformed and rate-limited submissions get one size after one fixed delay', async () => {
    const H = harness(() => view(), true);
    const bad = harness(() => view(), false);
    const answers = [
      await H.relayer.submit('ip1', encodeSubmission(makeSub())),
      await bad.relayer.submit('ip1', encodeSubmission(makeSub())),
      await H.relayer.submit('ip1', coverSubmission(platformCsprng)),
      await H.relayer.submit('ip1', new Uint8Array(17)),
      await H.relayer.submit('ip1', encodeSubmission(makeSub())), // over the 3-per-window limit
    ];
    await settle();
    for (const a of answers) expect(a.length).toBe(ACK_BYTES);
    expect([...H.waits, ...bad.waits]).toEqual(Array(5).fill(ACK_DELAY_MS));
    expect(H.flows.length).toBe(1);
    expect(bad.flows.length).toBe(0);
    expect(H.logs).toContain('refused: rate');
  });
});

describe('relayer: M18 pre-upload checks refuse before any upload', () => {
  const cases: [string, () => Submission, Partial<RelayerPoolView>, string][] = [
    ['limiter (payouts)', () => makeSub({ vOut: 5_000_000_000n }), { epoch: { payouts: 99_000_000_000n, fees: 0n, L_out: 100_000_000_000n, L_fee: 1_000_000_000n } }, 'limiter'],
    ['limiter (in flight counted)', () => makeSub({ vOut: 1_000_000_000n }), { inFlight: [{ vOut: 99_500_000_000n, fee: F }] }, 'limiter'],
    ['queue', () => makeSub(), { queueFree: 1 }, 'queue'],
    ['tree room, next tree not open, cannot open', () => makeSub(), { currentTreeRoom: 1, canOpenNextTree: false }, 'tree-room'],
    ['era', () => makeSub({ era: 1n }), {}, 'era'],
    ['t_hi margin', () => makeSub({ tHi: 1_120n }), {}, 'thi-margin'],
    ['fee', () => makeSub({ fee: F - 1n }), {}, 'fee'],
    ['fee above F (verify:wp10:r3 V3)', () => makeSub({ fee: F + 1n }), {}, 'fee'],
    ['ext (record swapped)', () => { const s = makeSub(); s.records = [s.records[1], s.records[0]]; return s; }, {}, 'ext'],
    ['ext (recipient swapped)', () => { const s = makeSub(); s.recipient = new Uint8Array(32).fill(3); return s; }, {}, 'ext'],
  ];
  for (const [name, mk, v, fail] of cases) {
    it(name, async () => {
      const sub = mk();
      const res = preUploadChecks(sub, view(v), () => true);
      expect(res.ok).toBe(false);
      expect(res.failures).toContain(fail);
      const H = harness(() => view(v));
      await H.relayer.submit('ip', encodeSubmission(sub));
      await settle();
      expect(H.flows.length).toBe(0);
    });
  }
  it('a known nullifier (spent or in flight) is refused', () => {
    const sub = makeSub();
    const nf = toHex(sub.statement.slice(32, 64));
    expect(preUploadChecks(sub, view({ nullifiers: new Set([nf]) }), () => true).failures).toContain('nullifier');
  });
  it('an invalid proof is refused', () => {
    expect(preUploadChecks(makeSub(), view(), () => false).failures).toContain('proof');
  });
  it('a full current tree with the next one closed: the relayer opens it itself', () => {
    const r = preUploadChecks(makeSub(), view({ currentTreeRoom: 1 }), () => true);
    expect(r.ok).toBe(true);
    expect(r.openNextTree).toBe(true);
  });
});

describe('relayer: discreet send window', () => {
  it('releases at a slot of [t_lo + E, t_hi - margin - stages], never before', async () => {
    const H = harness();
    for (let n = 0; n < 12; n++) await H.relayer.submit('ip' + n, encodeSubmission(makeSub({}, 'discreet')));
    await settle();
    expect(H.flows.length).toBe(0);
    const ats: bigint[] = [];
    for (const k of await H.store.keys()) ats.push(BigInt(JSON.parse(new TextDecoder().decode((await H.store.get(k))!)).at));
    expect(ats.length).toBe(12);
    for (const a of ats) { expect(a >= 1_750n).toBe(true); expect(a <= 3_000n - 30n).toBe(true); }
    expect(await H.relayer.tick(1_749n)).toEqual([]);
    await H.relayer.tick(3_000n);
    expect(H.flows.length).toBe(12);
  });
  it('WP10c: with the precheck headroom set, every release slot leaves that headroom before t_hi (200 sends)', async () => {
    const H = harness(() => view(), true, { discreetHeadroomSlots: 150n, abuse: { maxDiscreetStored: 512, maxQueued: 512 } });
    for (let n = 0; n < 200; n++) await H.relayer.submit('ip' + n, encodeSubmission(makeSub({}, 'discreet')));
    await settle();
    const ats: bigint[] = [];
    for (const k of await H.store.keys()) if (k.startsWith('discreet:')) ats.push(BigInt(JSON.parse(new TextDecoder().decode((await H.store.get(k))!)).at));
    expect(ats.length).toBe(200);
    for (const a of ats) { expect(a >= 1_750n).toBe(true); expect(a <= 3_000n - 150n).toBe(true); }
  });
  it('a discreet submission after t_lo + E is refused', async () => {
    const H = harness(() => view({ slot: 1_800n }));
    await H.relayer.submit('ip', encodeSubmission(makeSub({}, 'discreet')));
    await settle();
    expect((await H.store.keys()).length).toBe(0);
    // I1 2026-10-19: counted, never logged (a line would date the hand-over)
    expect(H.relayer.counters().discreet.late).toBe(1);
    expect(H.logs).toEqual([]);
  });
});

describe('relayer: double spend checks on both nullifiers (X23, X24, X29)', () => {
  it('nf_2 already landed or in flight is refused; nf_1 equal to nf_2 is refused; a fresh pair passes', () => {
    const ok = makeSub();
    expect(preUploadChecks(ok, view(), () => true).ok).toBe(true);
    const nf2 = ok.statement.slice(64, 96);
    expect(preUploadChecks(ok, view({ nullifiers: new Set([toHex(nf2)]) }), () => true).failures).toContain('nullifier');
    const same = rb(32);
    expect(preUploadChecks(makeSub({ nf1: same, nf2: same }), view(), () => true).failures).toContain('nullifier');
  });
  it('the service view holds both nullifiers of every flow in flight, so a second VJS spending either is refused', () => {
    const a = makeSub();
    const inFlight = new Map([[toHex(a.statement.slice(32, 64)), { nf2: toHex(a.statement.slice(64, 96)) }]]);
    const nfs = nullifierView(['00'.repeat(32)], inFlight);
    expect(nfs.size).toBe(3);
    // another submission whose nf_1 is the in-flight nf_2
    const b = makeSub({ nf1: a.statement.slice(64, 96) });
    expect(preUploadChecks(b, view({ nullifiers: nfs }), () => true).failures).toContain('nullifier');
    const c = makeSub({ nf2: a.statement.slice(32, 64) });
    expect(preUploadChecks(c, view({ nullifiers: nfs }), () => true).failures).toContain('nullifier');
  });
  it('WP10 devnet finding (claim diagnosis F4): the view reads the live sets, so once a failed flow leaves, its retry with the same nullifiers is not refused', () => {
    const a = makeSub();
    const landed = new Set(['00'.repeat(32)]);
    const inFlight = new Map([[toHex(a.statement.slice(32, 64)), { nf2: toHex(a.statement.slice(64, 96)) }]]);
    const nfs = liveNullifiers(landed, inFlight);
    const v = view({ nullifiers: nfs });
    expect(preUploadChecks(makeSub({ nf1: a.statement.slice(64, 96) }), v, () => true).failures).toContain('nullifier');
    inFlight.clear(); // the flow failed and left
    expect(preUploadChecks(a, v, () => true).ok).toBe(true);
    landed.add(toHex(a.statement.slice(32, 64))); // it landed after all
    expect(preUploadChecks(a, v, () => true).failures).toContain('nullifier');
  });
});

describe('relayer nullifier view: landed through this relayer, and in flight (verify:wp10:r3 V23, V24)', () => {
  it('an nf1 landed through this relayer but not yet in the synced view is refused', async () => {
    const H = harness();
    const a = makeSub();
    await H.relayer.submit('ip-a', encodeSubmission(a));
    await settle();
    expect(H.flows.length).toBe(1);
    // the replica (the view) has not seen the landing yet; a second VJS with the same nf1 and a fresh nf2
    const b = makeSub({ nf1: a.statement.slice(32, 64) });
    await H.relayer.submit('ip-b', encodeSubmission(b));
    await settle();
    expect(H.flows.length).toBe(1);
  });
  it('the live view refuses an nf1 that is in flight', () => {
    const a = makeSub();
    const inFlight = new Map([[toHex(a.statement.slice(32, 64)), { nf2: toHex(a.statement.slice(64, 96)) }]]);
    const v = view({ nullifiers: liveNullifiers(new Set(), inFlight) });
    expect(preUploadChecks(makeSub({ nf1: a.statement.slice(32, 64) }), v, () => true).failures).toContain('nullifier');
    expect(preUploadChecks(makeSub({ nf2: a.statement.slice(32, 64) }), v, () => true).failures).toContain('nullifier');
  });
});

describe('the relayer nullifier model with the confirmed tail (WP10 devnet finding, 9123)', () => {
  const vjsLog = (nfNextIndexBefore: bigint) => ({
    kind: 'vjs' as const, g: 0, nf1: rb(32).map((b, i) => (i === 0 ? b & 0x0f : b)), nf2: rb(32).map((b, i) => (i === 0 ? b & 0x0f : b)), cm1: rb(32), cm2: rb(32), outTree: 0,
    idx1: 0, idx2: 1, seq1: 0n, seq2: 0n, recordsHash: rb(32), nfNextIndexBefore,
  });
  it('applies the tail in nullifier-index order and stops at a hole, never past it', () => {
    const rep = new PoolReplica(h);
    const a = vjsLog(1n); const b = vjsLog(3n); const hole = vjsLog(7n);
    const m = nfModelWithTail(rep, 0, [hole, b, a]);
    expect(m.leaves.length).toBe(5); // the sentinel, then a and b (two leaves each); the entry after the hole is left out
    const ref = new NfModel(); ref.insertPair(nfValue(a.nf1), nfValue(a.nf2)); ref.insertPair(nfValue(b.nf1), nfValue(b.nf2));
    expect(toHex(m.root())).toBe(toHex(ref.root()));
    // another tree's entries are not this tree's
    expect(nfModelWithTail(rep, 1, [a, b]).leaves.length).toBe(1);
  });
  it('a tail entry the replica already holds is skipped, so the fresh entry behind it is still applied (verify:wp10:r3 V10)', () => {
    const rep = new PoolReplica(h);
    const a = vjsLog(1n); const b = vjsLog(3n);
    // the replica's completed epochs already hold a
    rep.events.push({ kind: 'vjs', log: a, meta: undefined as never });
    rep.nullifiers.add(toHex(a.nf1)); rep.nullifiers.add(toHex(a.nf2));
    const m = nfModelWithTail(rep, 0, [a, b]);
    expect(m.leaves.length).toBe(5);
    const ref = new NfModel(); ref.insertPair(nfValue(a.nf1), nfValue(a.nf2)); ref.insertPair(nfValue(b.nf1), nfValue(b.nf2));
    expect(toHex(m.root())).toBe(toHex(ref.root()));
  });
});

describe('WP10c: the status of a job the worker retries (live flood 2026-10-06, S80)', () => {
  it('a transient failure followed by the retry keeps the job running (never failed in between), then landed', async () => {
    const seen: string[] = [];
    let calls = 0;
    let relayer!: ReturnType<typeof createRelayer>;
    const sub = makeSub();
    const id = jobIdOf(sub.statement);
    relayer = createRelayer({
      endpoints: ['https://a.example'],
      transport: { runFlow: async () => { calls++; seen.push(relayer.status(id).state); if (calls === 1) throw new Error('fetch failed'); return 'sig'; } },
      view: async () => view(), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(),
      now: () => 0, sleep: async () => {}, rateWindowMs: 60_000, ratePerWindow: 30, log: () => {},
    });
    await relayer.submit('ip', encodeSubmission(sub));
    await relayer.idle();
    expect(calls).toBe(2);
    expect(seen).toEqual(['running', 'running']);
    expect(relayer.status(id).state).toBe('landed');
  });
});

describe('WP10c: the pool bounds come from the chain view (service.ts passed none)', () => {
  it('a statement whose C_note or window differs from the chain config is refused before any verification', async () => {
    let verified = 0;
    const bounds = { cNote: 10_000_000_000n, vMin: 2_000_000n, vExit: 1_600_000n, windowSlots: 2_000n };
    const relayer = createRelayer({
      endpoints: ['https://a.example'], transport: { runFlow: async () => 'sig' },
      view: async () => ({ ...view(), bounds }), verifyProof: () => { verified++; return true; }, rng: platformCsprng, epochSlots: 750n,
      store: new MemoryStore(), now: () => 0, sleep: async () => {}, rateWindowMs: 60_000, ratePerWindow: 30, log: () => {},
    });
    const wrongNote = makeSub({ cNote: 9_000_000_000n });
    const wrongWindow = makeSub({ tLo: 1_000n, tHi: 2_500n });
    await relayer.submit('ip', encodeSubmission(wrongNote));
    await relayer.submit('ip', encodeSubmission(wrongWindow));
    await relayer.idle();
    expect(relayer.status(jobIdOf(wrongNote.statement))).toMatchObject({ state: 'refused', reason: 'bounds' });
    expect(relayer.status(jobIdOf(wrongWindow.statement))).toMatchObject({ state: 'refused', reason: 'window' });
    expect(verified).toBe(0);
  });
});


describe('relayer: a submission sent again (fix-2026-10-11 D1)', () => {
  it('a duplicate of a job it holds is that job: one flow, its status and its persisted copy kept', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const runs: Submission[] = [];
    const H = harness(() => view(), true, { transport: { runFlow: async (s) => { runs.push(s); await gate; return 'sig1'; } } });
    const sub = makeSub();
    const body = encodeSubmission(sub);
    const id = jobIdOf(sub.statement);
    await H.relayer.submit('203.0.113.7', body);
    await settle();
    expect(H.relayer.status(id).state).toBe('running');
    expect(await H.store.keys()).toContain(`job:${id}`);
    // the answer was lost on the way (a timeout at the site): the sender sends the same bytes again, twice
    expect((await H.relayer.submit('203.0.113.7', body)).length).toBe(ACK_BYTES);
    await H.relayer.submit('198.51.100.23', body);
    await settle();
    expect(runs.length).toBe(1);
    expect(H.relayer.status(id).state).toBe('running'); // never 'refused: nullifier' over its own job
    expect(await H.store.keys()).toContain(`job:${id}`); // still resumed by a restarted worker
    expect(H.logs.filter((l) => l === 'duplicate: the job is already held').length).toBe(2);
    release();
    await H.relayer.idle();
    expect(H.relayer.status(id)).toMatchObject({ state: 'landed', signature: 'sig1' });
    // once landed, a late copy is still that job: no flow, no refusal over its status
    await H.relayer.submit('203.0.113.7', body);
    await settle();
    expect(runs.length).toBe(1);
    expect(H.relayer.status(id).state).toBe('landed');
  });

  it('another body for the same statement (an invalid proof first, then the real one) is not a copy: it is checked as before', async () => {
    let verify = false;
    const H = harness(() => view(), true, { verifyProof: () => verify });
    const sub = makeSub();
    const bad = encodeSubmission({ ...sub, proof: rb(PROOF_BYTES_V61) });
    await H.relayer.submit('203.0.113.7', bad);
    await H.relayer.idle();
    expect(H.relayer.status(jobIdOf(sub.statement)).state).toBe('refused');
    verify = true;
    await H.relayer.submit('203.0.113.7', encodeSubmission(sub));
    await H.relayer.idle();
    expect(H.flows.length).toBe(1);
    expect(H.relayer.status(jobIdOf(sub.statement)).state).toBe('landed');
    // and the same bytes again: a copy of the job it now holds
    await H.relayer.submit('203.0.113.7', encodeSubmission(sub));
    await H.relayer.idle();
    expect(H.flows.length).toBe(1);
    // verify-fix 2026-10-11 V2: the digest kept is the real body's, so this copy is that job and its status stays
    // landed (keeping the invalid body's digest would refuse it on its own nullifier, over the landed status)
    expect(H.relayer.status(jobIdOf(sub.statement)).state).toBe('landed');
    expect(H.logs).toContain('duplicate: the job is already held');
  });

  it('a copy of a job held as discreet is that job: no refusal over its status, one flow at its release', async () => {
    const H = harness();
    const sub = makeSub({}, 'discreet');
    const body = encodeSubmission(sub);
    const id = jobIdOf(sub.statement);
    await H.relayer.submit('203.0.113.7', body);
    await settle();
    expect(H.relayer.status(id).state).toBe('discreet');
    // its answer was lost on the way: the sender sends the same bytes again
    await H.relayer.submit('198.51.100.23', body);
    await settle();
    expect(H.logs).toContain('duplicate: the job is already held');
    expect(H.logs.filter((l) => l.startsWith('refused'))).toEqual([]);
    // verify-fix 2026-10-11 V1: still discreet, so the wallet keeps waiting until the job's t_hi
    expect(H.relayer.status(id).state).toBe('discreet');
    await H.relayer.tick(3_000n);
    await H.relayer.idle();
    expect(H.flows.length).toBe(1);
  });

  it('two copies arriving together (before the first is listed) make one flow', async () => {
    const H = harness();
    const body = encodeSubmission(makeSub());
    await Promise.all([H.relayer.submit('203.0.113.7', body), H.relayer.submit('203.0.113.7', body)]);
    await H.relayer.idle();
    expect(H.flows.length).toBe(1);
    // the second is that job while the first is still being taken in, never checked as a new one (which would refuse
    // it on its own nullifier and write "refused" over the job's status, and drop its persisted copy)
    expect(H.logs.filter((l) => l === 'duplicate: the job is already held').length).toBe(1);
    expect(H.logs.filter((l) => l.startsWith('refused'))).toEqual([]);
  });

  it('another body for the same statement while its job is held is not taken for a copy: it is checked as before', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const runs: Submission[] = [];
    const H = harness(() => view(), true, { transport: { runFlow: async (s) => { runs.push(s); await gate; return 'sig1'; } } });
    const sub = makeSub();
    await H.relayer.submit('203.0.113.7', encodeSubmission(sub));
    await settle();
    expect(H.relayer.status(jobIdOf(sub.statement)).state).toBe('running');
    await H.relayer.submit('203.0.113.7', encodeSubmission({ ...sub, proof: rb(PROOF_BYTES_V61) }));
    await settle();
    expect(H.logs).not.toContain('duplicate: the job is already held');
    release();
    await H.relayer.idle();
    expect(runs.length).toBe(1);
  });

  it('a job the relayer never got (its first copy lost before it) runs on the copy sent again', async () => {
    const H = harness();
    const sub = makeSub();
    await H.relayer.submit('203.0.113.7', encodeSubmission(sub));
    await H.relayer.idle();
    expect(H.flows.length).toBe(1);
    expect(H.relayer.status(jobIdOf(sub.statement)).state).toBe('landed');
  });
});
