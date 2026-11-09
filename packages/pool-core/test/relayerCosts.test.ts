/**
 * run2 lane relayer (2026-11-09): the relayer's per-flow counts, pinned against the constants they come from.
 * D28 (founder 2026-11-08): at most 88 transactions per flow, and the aggregate's rent (128 + 105) x 6,960 =
 * 1,621,680 in the budget's per-flow amount. D29 (founder 2026-11-08, lane ext4-2 D14): 430,000 lamports of fees
 * per flow in the guards. A change to one of these constants (a profile, the stage encoding, the aggregate) fails
 * here before it reaches a cluster.
 */
import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { AGGREGATE_BYTES, AGGREGATE_RENT, PHASE2_PARTS } from '../src/chain/ix.js';
import { STAGE_WRITE_BYTES, stageWrites } from '../src/chain/flow.js';
import { encodeNfWitness, NF_DEPTH, nftZeros } from '../src/chain/nft.js';
import { LEASE_BOND, RES_BOND, RES_RENT } from '../src/chain/operator.js';
import { CHUNKS, F, FRAGMENTS, KAPPA } from '../src/constants.js';
import { createAdmission, DEFAULT_ABUSE } from '../src/relayer/guards.js';
import { PER_FLOW_BUFFER_RENT, PER_FLOW_RECEIPTS_RENT, perFlowLamports } from '../src/relayer/service.js';

const SIG = 5_000n;
const submitter = new PublicKey(new Uint8Array(32).fill(9));
const filled = (n: number, b: number) => new Uint8Array(n).fill(b);
/** a witness with every sibling stored (none equal to the zero subtree: the largest encoding) or none stored */
const witness = (all: boolean) => ({
  index: 1, value: filled(32, 1), nextIndex: 2, nextValue: filled(32, 2),
  sibs: Array.from({ length: NF_DEPTH }, (_, k) => (all ? filled(32, 0xee) : nftZeros()[k])),
});
/** the stage payload's size (nft.ts stagePayload): public inputs 320, the row 8, R_w 32, then two witnesses */
const stageBytes = (all: boolean) => 320 + 8 + 32 + 2 * encodeNfWitness(witness(all)).length;

describe('D28: the transactions of one flow', () => {
  it('a stage payload is 536 to 2,200 bytes: 1 to 3 stage writes of STAGE_WRITE_BYTES', () => {
    expect(STAGE_WRITE_BYTES).toBe(900);
    expect(stageBytes(false)).toBe(536);
    expect(stageBytes(true)).toBe(2_200);
    expect(stageWrites(submitter, new Uint8Array(stageBytes(false))).length).toBe(1);
    expect(stageWrites(submitter, new Uint8Array(stageBytes(true))).length).toBe(3);
  });

  it('maxTxPerFlow is 88: tx A, the chunks, the verifies, the aggregation, 3 stage writes, vp_vjs and one close', () => {
    const maxStage = stageWrites(submitter, new Uint8Array(stageBytes(true))).length;
    expect(CHUNKS).toBe(61);
    expect(FRAGMENTS + PHASE2_PARTS).toBe(20);
    expect(DEFAULT_ABUSE.maxTxPerFlow).toBe(1 + CHUNKS + FRAGMENTS + PHASE2_PARTS + 1 + maxStage + 1 + 1);
    expect(DEFAULT_ABUSE.maxTxPerFlow).toBe(88);
  });
});

describe('D28: the aggregate in the budget', () => {
  it('AGGREGATE_RENT is (128 + 105) x 6,960 = 1,621,680', () => {
    expect(AGGREGATE_BYTES).toBe(105);
    expect(AGGREGATE_RENT).toBe(1_621_680);
  });

  it('perFlowLamports: what one flow may need from the key, on operator buffers and on a per-flow buffer', () => {
    const fees = DEFAULT_ABUSE.flowCostLamports;
    // operator buffers: the 20 leased receipts, the lease bond, two reservations (rent and bond), the aggregate, fees
    const op = perFlowLamports({ operator: true, bufferRentLamports: PER_FLOW_BUFFER_RENT, flowCostLamports: fees });
    expect(op).toBe(29_844_480n + 10_000_000n + 2n * (1_392_000n + 1_000_000n) + 1_621_680n + 430_000n);
    expect(op).toBe(BigInt(PER_FLOW_RECEIPTS_RENT) + LEASE_BOND + 2n * (RES_RENT + RES_BOND) + BigInt(AGGREGATE_RENT) + fees);
    expect(op).toBe(46_680_160n);
    // a per-flow buffer: the buffer and its 20 receipts, the aggregate, fees (the buffer rent is the caller's)
    const pf = perFlowLamports({ operator: false, bufferRentLamports: PER_FLOW_BUFFER_RENT, flowCostLamports: fees });
    expect(PER_FLOW_BUFFER_RENT).toBe(1_621_847_040);
    expect(pf).toBe(1_621_847_040n + 29_844_480n + 1_621_680n + 430_000n);
    expect(pf).toBe(1_653_743_200n);
    expect(perFlowLamports({ operator: false, bufferRentLamports: 7, flowCostLamports: 11n })).toBe(7n + 29_844_480n + 1_621_680n + 11n);
    expect(perFlowLamports({ operator: true, bufferRentLamports: 7, flowCostLamports: 11n })).toBe(op - fees + 11n);
  });
});

describe('D29: the fees of one flow in the guards', () => {
  /** the signatures of one clean flow with s stage writes: tx A (the key, plus the new buffer on a per-flow buffer),
   * the chunks, the verifies, the aggregation, the stage writes, vp_vjs */
  const sigs = (operator: boolean, s: number) => (operator ? 1 : 2) + CHUNKS + FRAGMENTS + PHASE2_PARTS + 1 + s + 1;

  it('430,000 = 86 signatures at 5,000: a per-flow flow with one stage write', () => {
    expect(DEFAULT_ABUSE.flowCostLamports).toBe(430_000n);
    expect(BigInt(sigs(false, 1)) * SIG).toBe(DEFAULT_ABUSE.flowCostLamports);
    // lane ext4-2 D14: the clean per-flow break-even F 430,938 and the clean operator one 425,938 add 2 kappa = 938,
    // which the relayer does not earn of F (flowEarnLamports = F - 2 kappa); the fees alone are 430,000 and 425,000
    expect(2n * KAPPA).toBe(938n);
    expect(BigInt(sigs(false, 1)) * SIG + 2n * KAPPA).toBe(430_938n);
    expect(BigInt(sigs(true, 1)) * SIG + 2n * KAPPA).toBe(425_938n);
    expect(DEFAULT_ABUSE.flowEarnLamports).toBe(F - 2n * KAPPA);
  });

  it('what 430,000 covers and what it does not', () => {
    const fees = DEFAULT_ABUSE.flowCostLamports;
    const covered = (operator: boolean, s: number) => BigInt(sigs(operator, s)) * SIG <= fees;
    expect([1, 2, 3].map((s) => covered(true, s))).toEqual([true, true, false]);
    expect([1, 2, 3].map((s) => covered(false, s))).toEqual([true, false, false]);
    // the worst clean flow (per-flow buffer, 3 stage writes, 88 signatures) is 10,000 over; a landed flow still nets
    // F - 2 kappa - fees > 0 at F 650,000
    expect(BigInt(sigs(false, 3)) * SIG - fees).toBe(10_000n);
    expect(F - 2n * KAPPA - BigInt(sigs(false, 3)) * SIG).toBeGreaterThan(0n);
  });

  it('the float cap admits 465 flows in a clock hour at 430,000 each (the 466th is shed), below flowsPerHour 600', () => {
    const a = createAdmission({ ...DEFAULT_ABUSE, flowsPerHour: 1_000_000 }, () => 0);
    let n = 0;
    while (a.commit() === null) n++;
    expect(n).toBe(465);
    expect(Number(DEFAULT_ABUSE.floatLamportsPerHour / DEFAULT_ABUSE.flowCostLamports)).toBe(465);
    expect(a.counters().shed.float).toBe(1);
    expect(465).toBeLessThan(DEFAULT_ABUSE.flowsPerHour);
  });
});
