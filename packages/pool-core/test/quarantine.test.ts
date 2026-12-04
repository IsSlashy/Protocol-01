/**
 * Audit 2026-12-04 (R-2): a flow a program error ended is not replayed at flow price. Its body is refused for
 * QUARANTINE_MS; after VpError::VOut, Recipient or Ext (9127 to 9129, faults of the submission alone) its two
 * nullifiers are refused too, so a new proof of the same note does not pay the relay's flow again. A program error of
 * shared state (9123, a stale leaf) quarantines the body only: an honest wallet proves again and is served. A refusal
 * before any transaction (precheck) and a transient failure quarantine nothing (R1: such a body is checked again).
 */
import { describe, expect, it } from 'vitest';
import { createRelayer, encodeSubmission, jobIdOf, QUARANTINE_MS, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { DEFAULT_ABUSE } from '../src/relayer/guards.js';
import { computeExt, decodeStatement, encodeStatement, type Statement } from '../src/vjs.js';
import { F, PROOF_BYTES_V61, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';

const POOL = new Uint8Array(32).fill(7);
const rb = (n: number) => randomBytes(platformCsprng, n);
const BOUNDS = { cNote: 10_000_000_000n, vMin: 2_250_000n, vExit: 1_600_000n, windowSlots: 1_500n };

function makeSub(over: Partial<Statement> = {}): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32),
    a: 0n, vOut: 0n, fee: F, cNote: BOUNDS.cNote, bDep: 10n, bExit: 10n, tLo: 1_000n, tHi: 2_500n,
    pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: BOUNDS.vMin, g: 0n, era: 0n, ...over,
  };
  st.ext = computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode: 'immediate', kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V61), records, recipient };
}
/** the same statement with another proof: another body of the same job */
const reproof = (s: Submission): Submission => ({ ...s, proof: rb(PROOF_BYTES_V61) });
/** a new statement of the same note: what a wallet sends after it proves again */
const sameNote = (s: Submission): Submission => { const st = decodeStatement(s.statement); return makeSub({ nf1: st.nf1, nf2: st.nf2 }); };

const view = (): RelayerPoolView => ({
  era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 100_000_000_000n, L_fee: 1_000_000_000n },
  inFlight: [], queueFree: 4_096, currentTreeRoom: 100_000, nextTreeOpen: false, canOpenNextTree: true,
  slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL,
});

function harness(error: () => string | null) {
  const clock = { t: 1_000_000 };
  const flows: Submission[] = [];
  const logs: string[] = [];
  const relayer = createRelayer({
    endpoints: ['https://a.example'],
    transport: {
      runFlow: async (s) => {
        flows.push(s);
        const e = error();
        if (e) throw new Error(e);
        return 'sig' + flows.length;
      },
    },
    view: async () => view(),
    verifyProof: () => true,
    rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(), now: () => clock.t, sleep: async () => {},
    ratePerWindow: 1_000_000, ohttpPerWindow: 1_000_000, log: (l) => logs.push(l),
    bounds: BOUNDS, abuse: { ...DEFAULT_ABUSE },
    // the test moves the clock past the hour: the cached view must not age into a stale window meanwhile
    slotMs: Number.POSITIVE_INFINITY,
  });
  const send = async (s: Submission) => { await relayer.submit('ip', encodeSubmission(s)); await relayer.idle(); };
  return { relayer, flows, logs, clock, send };
}
const RECIPIENT_REFUSED = 'failed to send transaction: Transaction simulation failed: Error processing Instruction 3: custom program error: 0x23a8 {"InstructionError":[3,{"Custom":9128}]}';
const STALE_LEAF = '{"InstructionError":[3,{"Custom":9123}]}';

describe('audit 2026-12-04 R-2: quarantine after a program error', () => {
  it('Recipient (9128): the same body, another proof of it, and a new statement of the same note are refused for the hour; another note is served; after the hour the body is served again', async () => {
    let fail = true;
    const h = harness(() => (fail ? RECIPIENT_REFUSED : null));
    const first = makeSub();
    const id = jobIdOf(first.statement);
    await h.send(first);
    expect(h.flows.length).toBe(1);
    expect(h.relayer.status(id).state).toBe('failed');
    // the attack of R-2: the identical body again (a new proof of work only)
    await h.send(first);
    expect(h.flows.length).toBe(1);
    expect(h.relayer.status(id).state).toBe('failed');
    expect(h.logs).toContain('refused: quarantined (body)');
    // another proof of the same statement, and a new statement of the same note
    await h.send(reproof(first));
    expect(h.flows.length).toBe(1);
    const again = sameNote(first);
    await h.send(again);
    expect(h.flows.length).toBe(1);
    expect(h.relayer.status(jobIdOf(again.statement))).toEqual({ state: 'refused', reason: 'quarantine' });
    expect(h.logs.filter((l) => l === 'refused: quarantined (nullifier)').length).toBe(2);
    // another note is not touched
    fail = false;
    await h.send(makeSub());
    expect(h.flows.length).toBe(2);
    // past the hour the quarantine ends
    h.clock.t += QUARANTINE_MS + 1;
    await h.send(first);
    expect(h.flows.length).toBe(3);
  });

  it('VOut (9127) and Ext (9129) quarantine the note too, in either error text', async () => {
    for (const e of ['{"InstructionError":[3,{"Custom":9127}]}', 'Program failed: custom program error: 0x23a9']) {
      const h = harness(() => e);
      const s = makeSub();
      await h.send(s);
      await h.send(sameNote(s));
      expect(h.flows.length, e).toBe(1);
    }
  });

  it('a stale leaf (9123, shared state): the same body is refused, the wallet\'s new proof of the same note is served', async () => {
    const h = harness(() => STALE_LEAF);
    const s = makeSub();
    await h.send(s);
    await h.send(s);
    expect(h.flows.length).toBe(1);
    await h.send(sameNote(s));
    expect(h.flows.length).toBe(2);
  });

  it('nothing is quarantined after a precheck refusal or a transient failure: the same body is checked again (R1)', async () => {
    for (const e of ['precheck: recipient', 'fetch failed']) {
      const h = harness(() => e);
      const s = makeSub();
      await h.send(s);
      const n = h.flows.length;
      await h.send(s);
      expect(h.flows.length, e).toBeGreaterThan(n);
      expect(h.logs.some((l) => l.startsWith('refused: quarantined')), e).toBe(false);
    }
  });

  it('codes that only share digits with the faults do not quarantine the note (91280, 0x23a80)', async () => {
    for (const e of ['{"InstructionError":[3,{"Custom":91280}]}', 'custom program error: 0x23a80']) {
      const h = harness(() => e);
      const s = makeSub();
      await h.send(s);
      await h.send(sameNote(s));
      expect(h.flows.length, e).toBe(2);
    }
  });
});
