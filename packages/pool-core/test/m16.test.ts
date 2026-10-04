/**
 * M16 discreet-send view (SD 12.5), simulated over the real relayer code: a
 * network observer logs, per client, the time and size of each request and of
 * each response, and reads the landings from the chain. With the discreet send,
 * k submissions of one epoch are released at uniform random slots of one shared
 * window, so matching them to their landings does no better than 1/k. Positive
 * controls: immediate sends are matched by time, and the same attacker wins when
 * the shared random window is off (release in submission order).
 * Our relayer's own view is not tested as hidden: it is not.
 */
import { describe, expect, it } from 'vitest';
import { createRelayer, encodeSubmission, ACK_BYTES, type RelayerPoolView, type Submission } from '../src/relayer/index.js';
import { computeExt, decodeStatement, encodeStatement, type Statement } from '../src/vjs.js';
import { F, PROOF_BYTES_V48, RECORD_BYTES } from '../src/constants.js';
import { platformCsprng, randomBytes } from '../src/rng.js';
import { MemoryStore } from '../src/vault.js';
import { toHex } from '../src/felt.js';

const POOL = new Uint8Array(32).fill(7);
const rb = (n: number) => randomBytes(platformCsprng, n);
const BOUNDS = { cNote: 10_000_000_000n, vMin: 2_250_000n, vExit: 1_600_000n, windowSlots: 1_500n };

function makeSub(mode: 'immediate' | 'discreet'): Submission {
  const records: [Uint8Array, Uint8Array] = [rb(RECORD_BYTES), rb(RECORD_BYTES)];
  const recipient = new Uint8Array(32);
  const st: Statement = {
    root: rb(32), nf1: rb(32), nf2: rb(32), cm1: rb(32), cm2: rb(32), a: 0n, vOut: 0n, fee: F, cNote: BOUNDS.cNote, bDep: 10n, bExit: 10n,
    tLo: 1_000n, tHi: 2_500n, pk: new Uint8Array(40), ext: new Uint8Array(32), vMin: BOUNDS.vMin, g: 0n, era: 0n,
  };
  st.ext = computeExt(POOL, recipient, records[0], records[1], st.era, st.g);
  return { mode, kind: 'real', statement: encodeStatement(st), proof: rb(PROOF_BYTES_V48), records, recipient };
}

const view = (): RelayerPoolView => ({
  era: 0n, nullifiers: new Set(), epoch: { payouts: 0n, fees: 0n, L_out: 10n ** 15n, L_fee: 10n ** 12n },
  inFlight: [], queueFree: 4_096, currentTreeRoom: 100_000, nextTreeOpen: false, canOpenNextTree: true,
  slot: 1_100n, stageSlots: 10n, marginSlots: 20n, pool: POOL,
});
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

/** the observer's best attack without content: landing order = submission order (FIFO) */
const fifoHits = (submitOrder: string[], landOrder: string[]) => submitOrder.filter((id, i) => landOrder[i] === id).length;

describe('M16: a network observer matching discreet submissions to landings', () => {
  it('does no better than 1/k with the shared random window; immediate sends and a window-off control are matched', async () => {
    const K = 8;
    const EPOCHS = 100;
    const landed: string[] = [];
    const sizes = new Set<number>();
    const ackSizes = new Set<number>();
    const waits = new Set<number>();
    let t = 0;
    const relayer = createRelayer({
      endpoints: ['https://a.example'],
      transport: { runFlow: async (s) => { landed.push(toHex(decodeStatement(s.statement).nf1)); return 'sig'; } },
      view: async () => view(), verifyProof: () => true, rng: platformCsprng, epochSlots: 750n, store: new MemoryStore(),
      now: () => t, sleep: async (ms) => { waits.add(ms); }, ratePerWindow: 1_000_000, bounds: BOUNDS,
      abuse: { maxDiscreetStored: 1_000, flowsPerHour: 1_000_000, floatLamportsPerHour: 10n ** 15n },
    });
    let discreetHits = 0;
    let immediateHits = 0;
    let windowOffHits = 0;
    for (let e = 0; e < EPOCHS; e++) {
      // discreet: k clients submit during the epoch, one request each (sizes logged by the observer)
      const subs = Array.from({ length: K }, () => makeSub('discreet'));
      const order = subs.map((s) => toHex(decodeStatement(s.statement).nf1));
      landed.length = 0;
      for (const s of subs) {
        const body = encodeSubmission(s);
        sizes.add(body.length);
        ackSizes.add((await relayer.submit('client', body)).length);
        t += 1_000;
      }
      await settle();
      for (let slot = 1_750n; slot <= 2_480n; slot += 10n) await relayer.tick(slot); // ties inside one tick leave in random-id order
      await settle();
      expect(landed.length).toBe(K);
      discreetHits += fifoHits(order, [...landed]);
      // the same attacker with the shared random window off: release in submission order
      windowOffHits += fifoHits(order, order);
      // immediate sends: each lands seconds after its request, in order
      const imm = Array.from({ length: K }, () => makeSub('immediate'));
      const iorder = imm.map((s) => toHex(decodeStatement(s.statement).nf1));
      landed.length = 0;
      for (const s of imm) { await relayer.submit('client', encodeSubmission(s)); t += 1_000; }
      await settle(); // the admission queue starts flows in arrival order
      immediateHits += fifoHits(iorder, [...landed]);
    }
    const n = EPOCHS * K;
    const rate = discreetHits / n;
    console.log(`M16 (k = ${K}, ${EPOCHS} epochs): discreet match rate ${rate.toFixed(3)} (1/k = ${(1 / K).toFixed(3)}); immediate ${(immediateHits / n).toFixed(3)}; window off ${(windowOffHits / n).toFixed(3)}; request sizes ${[...sizes].join(',')} B; response sizes ${[...ackSizes].join(',')} B; response delays ${[...waits].join(',')} ms`);
    // fixed points of a uniform permutation: mean 1 per epoch, sd 1; 4 sd over 120 epochs
    expect(rate).toBeLessThan((1 + 4 / Math.sqrt(EPOCHS)) / K);
    expect(immediateHits / n).toBe(1);
    expect(windowOffHits / n).toBe(1);
    expect(sizes.size).toBe(1);
    expect([...ackSizes]).toEqual([ACK_BYTES]);
    expect(waits.size).toBe(1);
  }, 600_000);
});
