/**
 * WP10c repair (verifier mustFix: survivors T01, T02, T04, T05, T07): precheck() is the only guard before a flow's
 * tx A, so each of its refusals is pinned here on a synthetic chain. A base statement passes (null); each case changes
 * ONE field of the statement or of the chain and must get exactly its reason.
 */
import { describe, expect, it } from 'vitest';
import { bound, precheck, type PrecheckChain, type PrecheckReason } from '../src/relayer/precheck';
import type { Statement } from '../src/vjs';

const PIDX = { ASSET: 0, F: 1, CNOTE: 2, VMIN: 3, VEXIT: 4, DDEP: 8, DEXIT: 9, K: 10, E: 11, W: 12, LOUT: 13, LFEE: 14, CLAIMS: 20 } as const;
const E = 750n; const W = 2_250n; const FEE = 649_062n; const LOUT = 1_000_000_000_000n; const LFEE = 1_000_000_000n;
const put64 = (b: Uint8Array, o: number, v: bigint) => new DataView(b.buffer, b.byteOffset, b.byteLength).setBigUint64(o, v, true);
const root = (x: number) => new Uint8Array(32).fill(x);

function config(o: { claims?: bigint; cap?: bigint; used?: bigint; outUsed?: bigint; feeUsed?: bigint } = {}): Uint8Array {
  const c = new Uint8Array(1024);
  put64(c, 8, 0n); // era
  const p = (i: number, v: bigint) => put64(c, 48 + 8 * i, v);
  p(PIDX.ASSET, 0n); p(PIDX.F, FEE); p(PIDX.CNOTE, 7n); p(PIDX.VMIN, 1_000n); p(PIDX.VEXIT, 100_000n);
  p(PIDX.DDEP, 10n); p(PIDX.DEXIT, 350n); p(PIDX.K, 5n); p(PIDX.E, E); p(PIDX.W, W); p(PIDX.LOUT, LOUT); p(PIDX.LFEE, LFEE);
  p(PIDX.CLAIMS, o.claims ?? 0n);
  put64(c, 608, o.cap ?? 1_000_000_000_000_000n); // turnstile cap (u128 low)
  put64(c, 624, o.used ?? 0n); // turnstile used (u128 low)
  put64(c, 640, 2_000n / E); // the open epoch
  put64(c, 648, o.outUsed ?? 0n);
  put64(c, 656, o.feeUsed ?? 0n);
  put64(c, 664, 0n); // current tree
  return c;
}
/** two checkpoint rows: number 1 (old, ts 100) and number 2 (the statement's row, slot 1,750, ts 400) */
function cptable(): Uint8Array {
  const k = new Uint8Array(32 + 64 * 4);
  put64(k, 16, 4n);
  const row = (r: number, count: number, slot: bigint, ts: bigint, n: bigint, rt: Uint8Array) => {
    const o = 32 + 64 * r; const dv = new DataView(k.buffer);
    dv.setUint32(o, 0, true); dv.setUint32(o + 4, count, true); put64(k, o + 8, slot); dv.setBigInt64(o + 16, ts, true); put64(k, o + 24, n); k.set(rt, o + 32);
  };
  row(0, 10, 1_000n, 100n, 1n, root(1));
  row(1, 30, 1_750n, 400n, 2n, root(2));
  return k;
}
const tree = () => { const t = new Uint8Array(1200); put64(t, 16, 0n); return t; };
const queue = (tail = 0n) => { const q = new Uint8Array(64); put64(q, 16, 0n); put64(q, 24, tail); return q; };
const chain = (o: Partial<PrecheckChain> = {}): PrecheckChain => ({ config: config(), cptable: cptable(), tree: tree(), queue: queue(), slot: 2_000n, spent: () => false, ...o });

const K = cptable();
const eRow = { tree: 0n, count: 30n, slot: 1_750n, ts: 400n, number: 2n, root: root(2) };
const B_DEP = bound(K, eRow, 5n, 10n, 0n, 30n);
const B_EXIT_CLAIM = bound(K, eRow, 5n, 350n, 0n, 30n);
function base(over: Partial<Statement> = {}): Statement {
  return {
    root: root(2), nf1: root(0x11), nf2: root(0x22), cm1: root(3), cm2: root(4), a: 0n, vOut: 0n, fee: FEE, cNote: 7n,
    bDep: B_DEP, bExit: 30n, tLo: 1_750n, tHi: 1_750n + W, pk: new Uint8Array(40), ext: root(5), vMin: 1_000n, g: 0n, era: 0n, ...over,
  };
}
const claimPk = () => { const pk = new Uint8Array(40); pk[0] = 9; return pk; };

describe('precheck: one changed field, exactly its reason', () => {
  it('the base statement passes, and the two bounds differ (so a B_DEP and a B_EXIT mix-up shows)', () => {
    expect(B_DEP).toBe(10n);
    expect(B_EXIT_CLAIM).toBe(0n);
    expect(precheck(base(), chain(), 150n)).toBeNull();
    // a claim with the claims switch on passes too (B_EXIT then follows D_EXIT)
    expect(precheck(base({ pk: claimPk(), bExit: B_EXIT_CLAIM }), chain({ config: config({ claims: 1n }) }), 150n)).toBeNull();
    // an exit on the grid passes (B_EXIT follows D_EXIT)
    expect(precheck(base({ vOut: 100_000n, bExit: B_EXIT_CLAIM }), chain(), 150n)).toBeNull();
  });

  const cases: [string, Statement, PrecheckChain, PrecheckReason][] = [
    ['root: a root that is not the row\'s', base({ root: root(1) }), chain(), 'root'],
    ['bound: a wrong B_DEP', base({ bDep: B_DEP + 1n }), chain(), 'bound'],
    ['bound: B_DEP under the bound', base({ bDep: B_DEP - 1n }), chain(), 'bound'],
    ['bound: a wrong B_EXIT (internal payment: count of g)', base({ bExit: 29n }), chain(), 'bound'],
    ['bound: a wrong B_EXIT on an exit', base({ vOut: 100_000n, bExit: 30n }), chain(), 'bound'],
    ['claims-off: a claim with the switch off', base({ pk: claimPk(), bExit: B_EXIT_CLAIM }), chain(), 'claims-off'],
    ['turnstile: used + v_out + fee over the cap', base(), chain({ config: config({ cap: 1_000_000n, used: 1_000_000n - FEE + 1n }) }), 'turnstile'],
    ['limit-out: the open epoch\'s exits over L_OUT', base({ vOut: 100_000n, bExit: B_EXIT_CLAIM }), chain({ config: config({ outUsed: LOUT - 100_000n + 1n }) }), 'limit-out'],
    ['limit-fee: the open epoch\'s fees over L_FEE', base(), chain({ config: config({ feeUsed: LFEE - FEE + 1n }) }), 'limit-fee'],
    ['window: t_hi is not the row slot + W', base({ tHi: 1_750n + W + 1n }), chain(), 'window'],
    ['window: the chain is past t_hi', base(), chain({ slot: 1_750n + W + 1n }), 'window'],
    ['window: the chain is before the row', base(), chain({ slot: 1_749n }), 'window'],
    ['headroom: t_hi too close', base(), chain({ slot: 1_750n + W - 149n }), 'headroom'],
    ['spent: a nullifier already in the set (open epoch included)', base(), chain({ spent: (nf) => nf[0] === 0x22 }), 'spent'],
    ['queue-full: no room for two leaves', base(), chain({ queue: queue(1_023n) }), 'queue-full'],
    ['row: t_lo names no row', base({ tLo: 1_751n, tHi: 1_751n + W }), chain(), 'row'],
    ['tree: g past the current tree', base({ g: 1n }), chain(), 'tree'],
  ];
  for (const [what, st, c, reason] of cases) {
    it(what, () => { expect(precheck(st, c, 150n)).toBe(reason); });
  }

  it('the boundaries: exactly at each limit passes', () => {
    expect(precheck(base(), chain({ config: config({ cap: 1_000_000n, used: 1_000_000n - FEE }) }), 150n)).toBeNull();
    expect(precheck(base({ vOut: 100_000n, bExit: B_EXIT_CLAIM }), chain({ config: config({ outUsed: LOUT - 100_000n }) }), 150n)).toBeNull();
    expect(precheck(base(), chain({ config: config({ feeUsed: LFEE - FEE }) }), 150n)).toBeNull();
    expect(precheck(base(), chain({ slot: 1_750n + W - 150n }), 150n)).toBeNull();
    expect(precheck(base(), chain({ queue: queue(1_022n) }), 150n)).toBeNull();
  });
});

describe('WP10c gate r1: operator lease and proof window', () => {
  it('the operator lease spans the launch proof window W', async () => {
    const { OPERATOR_LEASE_MAX_SLOTS } = await import('../src/chain/operator');
    const { DEFAULT_POOL_PARAMS } = await import('../src/constants');
    expect(OPERATOR_LEASE_MAX_SLOTS >= BigInt(DEFAULT_POOL_PARAMS.windowSlots)).toBe(true);
  });
});

describe('audit 2026-12-04 R-2: precheck refuses a payout whose recipient the pool transaction would fail on', () => {
  const pool = 'ZKShie1dedXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX';
  const exit = (over: Partial<Statement> = {}) => base({ vOut: 100_000n, bExit: B_EXIT_CLAIM, ...over });
  const at = (key: string, account: { owner: string; executable: boolean; lamports: bigint; dataLen: number } | null, poolKeys: string[] = ['Vau1t1111111111111111111111111111111111111']) =>
    chain({ recipient: { key, account, poolKeys, program: pool } });
  const wallet = { owner: '11111111111111111111111111111111', executable: false, lamports: 5_000_000n, dataLen: 0 };
  it('an exit to a funded wallet passes; to a pool account, a program-owned account, a sysvar or under the rent minimum it is refused as "recipient"', () => {
    expect(precheck(exit(), at('Wa11et1111111111111111111111111111111111111', wallet), 150n)).toBeNull();
    expect(precheck(exit(), at('Vau1t1111111111111111111111111111111111111', null), 150n)).toBe('recipient');
    expect(precheck(exit(), at('Wa11et1111111111111111111111111111111111111', { ...wallet, owner: pool }), 150n)).toBe('recipient');
    expect(precheck(exit(), at('SysvarRent111111111111111111111111111111111', null), 150n)).toBe('recipient');
    // 100,000 lamports into a new account leave it under the 890,880 rent-exempt minimum: the runtime refuses it
    expect(precheck(exit(), at('Wa11et1111111111111111111111111111111111111', null), 150n)).toBe('recipient');
  });
  it('only a payout is checked (v_out = 0 names no public recipient), and a payout off the grid stays "v-out"', () => {
    expect(precheck(base(), at('Vau1t1111111111111111111111111111111111111', null), 150n)).toBeNull();
    expect(precheck(exit({ vOut: 100_001n }), at('Vau1t1111111111111111111111111111111111111', null), 150n)).toBe('v-out');
  });
});
