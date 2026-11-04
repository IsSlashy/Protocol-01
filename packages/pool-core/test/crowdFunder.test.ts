/**
 * privacy-2026-11 fix 6 (plan review P9, report I7): the crowd the guard counts could be seeded by the receiver with
 * wallets of its own, all funded from one address (19 x 3.2 SOL locked for a 3.2 SOL payment, withdrawable). The mirror
 * windows now carry each deposit wallet's first funder; the guard and the request-time check count each group of
 * wallets linked by a first funder once, the sender's group being the sender. Seeded crowds below.
 */
import { describe, expect, it } from 'vitest';
import { crowdGroups, guardSend, type GuardInput, type PoolDeposit } from '../src/guard.js';
import { requestTimeCheck } from '../src/linkChecks.js';
import { depositFunder, type TxMeta } from '../src/sync.js';
import { DEFAULT_POOL_PARAMS, GUARD_THRESHOLD, RECORD_BYTES } from '../src/constants.js';

const SOL = 1_000_000_000n;
const p = DEFAULT_POOL_PARAMS;
const T = 2_000_000;

/** deterministic PRNG for the property cases (not a wallet secret) */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const me: PoolDeposit = { address: 'me', door: 5n * SOL, time: T - 50_000, g: 0 };
/** n wallets, one deposit each after the sender's, every one first funded by `funder` (undefined: unknown) */
const seeded = (n: number, funder: string | ((k: number) => string | undefined) | undefined, door = 5n * SOL, tag = 's'): PoolDeposit[] =>
  Array.from({ length: n }, (_, k) => ({ address: `${tag}${k}`, door, time: T - 40_000 + 60 * k, g: 0, ...((typeof funder === 'function' ? funder(k) : funder) ? { funder: typeof funder === 'function' ? funder(k) : funder } : {}) }));

function input(pool: PoolDeposit[], over: Partial<GuardInput> = {}): GuardInput {
  return {
    kind: 'internal', amount: 3_200_000_000n, landingTime: T, g: 0, params: p,
    own: { addresses: ['me'], deposits: [me], exits: [], inflows: [], payees: [] },
    pool: { deposits: [me, ...pool], exits: [] },
    ...over,
  };
}
const reason = (v: ReturnType<typeof guardSend>, code: string) => v.reasons.find((r) => r.code === code);

describe('privacy-2026-11 fix 6: crowd groups', () => {
  it('a wallet and its first funder, and wallets with one first funder, are one group; along the links too', () => {
    const g = crowdGroups([
      { address: 'a', door: SOL, time: 1, g: 0, funder: 'S' },
      { address: 'b', door: SOL, time: 2, g: 0, funder: 'S' },
      { address: 'c', door: SOL, time: 3, g: 0, funder: 'b' },
      { address: 'd', door: SOL, time: 4, g: 0, funder: 'X' },
      { address: 'e', door: SOL, time: 5, g: 0 },
      { address: 'f', door: SOL, time: 6, g: 0, funder: 'f' },
    ], ['e']);
    expect(new Set(['a', 'b', 'c', 'S'].map(g.key)).size).toBe(1);
    expect(g.key('d')).toBe(g.key('X'));
    expect(g.key('d')).not.toBe(g.key('a'));
    expect(g.key('e')).toBe('e');
    expect(g.key('f')).toBe('f');
    expect(g.own('e')).toBe(true);
    expect(g.own('a')).toBe(false);
    // the sender's group is the sender: a wallet it funded, and wallets sharing its first funder
    const h = crowdGroups([{ address: 'me', door: SOL, time: 1, g: 0, funder: 'M' }, { address: 'x', door: SOL, time: 2, g: 0, funder: 'me' }, { address: 'y', door: SOL, time: 3, g: 0, funder: 'M' }], ['me']);
    expect(['x', 'y', 'M'].every(h.own)).toBe(true);
  });

  it('a receiver seeding 25 wallets from one address: a crowd of 2, where the addresses counted 26', () => {
    const plain = guardSend(input(seeded(25, undefined)));
    expect(reason(plain, 'crowd')!.crowd).toBe(26);
    expect(reason(plain, 'timing')!.crowd).toBe(26);
    expect(plain.verdict).toBe('send');
    const v = guardSend(input(seeded(25, 'S')));
    expect(reason(v, 'crowd')!.crowd).toBe(2);
    expect(reason(v, 'timing')!.crowd).toBe(2);
    expect(v.crowd).toBe(2);
    expect(v.verdict).toBe('hold');
    // the positive control: 25 wallets with 25 different first funders still count 25
    const own = guardSend(input(seeded(25, (k) => `F${k}`)));
    expect(reason(own, 'crowd')!.crowd).toBe(26);
    expect(own.verdict).toBe('send');
  });

  it('a seeded crowd mixed with real ones: each seeder counts once, the real wallets each once', () => {
    const v = guardSend(input([...seeded(19, 'S'), ...seeded(19, 'R', 5n * SOL, 'r'), ...seeded(10, (k) => `F${k}`, 5n * SOL, 'x')]));
    expect(reason(v, 'crowd')!.crowd).toBe(1 + 1 + 10 + 1);
    expect(v.verdict).toBe('hold');
    // the seeder deposits too: still one group
    const w = guardSend(input([...seeded(19, 'S'), { address: 'S', door: 5n * SOL, time: T - 30_000, g: 0 }, ...seeded(18, (k) => `F${k}`, 5n * SOL, 'x')]));
    expect(reason(w, 'crowd')!.crowd).toBe(1 + 18 + 1);
    expect(w.verdict).toBe('send');
  });

  it('wallets in the sender\'s group are the sender, never its crowd', () => {
    // 25 wallets first funded by the sender's own deposit wallet
    const v = guardSend(input(seeded(25, 'me')));
    expect(reason(v, 'crowd')!.crowd).toBe(1);
    // and 25 wallets sharing the sender's first funder
    const v2 = guardSend(input(seeded(25, 'M'), { pool: { deposits: [{ ...me, funder: 'M' }, ...seeded(25, 'M')], exits: [] } }));
    expect(reason(v2, 'crowd')!.crowd).toBe(1);
  });

  it('the top-up checks count groups: a seeded crowd showing the same sum does not hide the sender\'s', () => {
    // the sender's two deposits add up to the payment (1 + 0.2 SOL for 1.1267 SOL); 30 others show the same sum
    const a = 1_126_700_000n;
    const mine: PoolDeposit[] = [{ address: 'me', door: SOL, time: 500_000, g: 0 }, { address: 'me', door: 200_000_000n, time: 500_300, g: 0 }];
    const same = (funder?: (k: number) => string) => {
      const out: PoolDeposit[] = [];
      for (let k = 0; k < 30; k++) {
        const f = funder ? { funder: funder(k) } : {};
        out.push({ address: `o${k}`, door: SOL, time: 600_000 + 100 * k, g: 0, ...f }, { address: `o${k}`, door: 200_000_000n, time: 600_050 + 100 * k, g: 0, ...f });
      }
      return out;
    };
    const at = (pool: PoolDeposit[]) => guardSend({ ...input([]), amount: a, landingTime: 1_000_000, own: { addresses: ['me'], deposits: mine, exits: [], inflows: [], payees: [] }, pool: { deposits: [...mine, ...pool], exits: [] } });
    expect(at(same()).verdict).toBe('send');
    expect(at(same((k) => `F${k}`)).verdict).toBe('send');
    const v = at(same(() => 'S'));
    expect(reason(v, 'top-up-sum')!.crowd).toBe(2);
    expect(reason(v, 'top-up-sum')!.blocking).toBe(true);
    // two deposits from two wallets close in time (a combination): the seeded pairs count once
    const mine2: PoolDeposit[] = [{ address: 'me1', door: SOL, time: 500_000, g: 0 }, { address: 'me2', door: 200_000_000n, time: 500_120, g: 0 }];
    const pairs = (funder?: string) => Array.from({ length: 30 }, (_, k) => [
      { address: `p${k}`, door: SOL, time: 600_000 + 1_000 * k, g: 0, ...(funder ? { funder } : {}) },
      { address: `q${k}`, door: 200_000_000n, time: 600_060 + 1_000 * k, g: 0, ...(funder ? { funder } : {}) },
    ]).flat();
    const combo = (pool: PoolDeposit[]) => guardSend({ ...input([]), amount: a, landingTime: 1_000_000, own: { addresses: ['me1', 'me2'], deposits: mine2, exits: [], inflows: [], payees: [] }, pool: { deposits: [...mine2, ...pool], exits: [] } });
    expect(reason(combo(pairs()), 'top-up-combo')!.blocking).toBe(false);
    const c = reason(combo(pairs('S')), 'top-up-combo')!;
    expect(c.crowd).toBe(2);
    expect(c.blocking).toBe(true);
  });

  it('a wide cross-address top-up (four deposits, two wallets) counts the groups of the same interval', () => {
    const mine: PoolDeposit[] = [
      { address: 'me1', door: SOL, time: 500_000, g: 0 }, { address: 'me2', door: 100_000_000n, time: 500_100, g: 0 },
      { address: 'me1', door: 50_000_000n, time: 500_200, g: 0 }, { address: 'me2', door: 50_000_000n, time: 500_300, g: 0 },
    ];
    const amount = SOL + 200_000_000n - p.F;
    const between = (funder?: string) => Array.from({ length: 30 }, (_, k) => ({ address: `w${k}`, door: 10_000_000n, time: 500_001 + 9 * k, g: 0, ...(funder ? { funder } : {}) }));
    const at = (pool: PoolDeposit[]) => guardSend({ ...input([]), amount, landingTime: 1_000_000, own: { addresses: ['me1', 'me2'], deposits: mine, exits: [], inflows: [], payees: [] }, pool: { deposits: [...mine, ...pool], exits: [] } });
    const open = reason(at(between()), 'top-up-combo');
    expect(open?.crowd).toBe(31);
    expect(reason(at(between('S')), 'top-up-combo')!.crowd).toBe(2);
  });

  it('the wait it shows counts groups too: a seeded window enters at one group per window', () => {
    const quiet = guardSend(input([...seeded(10, 'S'), ...seeded(5, (k) => `F${k}`, 5n * SOL, 'x')]));
    const loud = guardSend(input([...seeded(10, undefined), ...seeded(5, (k) => `F${k}`, 5n * SOL, 'x')]));
    expect(quiet.verdict).toBe('hold');
    expect(loud.verdict).toBe('hold');
    // the rate of the window: 1 + 5 + the sender = 7 groups, against 16 wallets
    const W = 7 * 24 * 3600;
    expect(quiet.waitSeconds).toBe(Math.ceil((GUARD_THRESHOLD - 7) / (7 / W)) + p.maturitySeconds);
    expect(loud.waitSeconds).toBe(Math.ceil((GUARD_THRESHOLD - 16) / (16 / W)) + p.maturitySeconds);
  });

  it('never more than the addresses counted: every figure with first funders is at most the figure without (400 random pools)', () => {
    const r = prng(611);
    let lower = 0;
    for (let c = 0; c < 400; c++) {
      const n = 5 + Math.floor(r() * 40);
      const funders = 1 + Math.floor(r() * 8);
      const doors = [50_000_000n, 200_000_000n, SOL, 2n * SOL, 5n * SOL];
      // one first funder per wallet (or none known); now and then the sender's own wallet
      const funderOf = Array.from({ length: n }, () => (r() < 0.7 ? (r() < 0.1 ? 'me' : `S${Math.floor(r() * funders)}`) : undefined));
      const pool: PoolDeposit[] = Array.from({ length: n }, () => {
        const i = Math.floor(r() * n);
        return { address: `a${i}`, door: doors[Math.floor(r() * doors.length)], time: T - 60_000 + Math.floor(r() * 59_000), g: 0, ...(funderOf[i] ? { funder: funderOf[i] } : {}) };
      });
      const own: PoolDeposit[] = [{ address: 'me', door: [SOL, 2n * SOL][Math.floor(r() * 2)], time: T - 61_000 + Math.floor(r() * 60_000), g: 0 }];
      const amount = [100_000_000n, 500_000_000n, 1_349_350_000n, 1_800_000_000n][Math.floor(r() * 4)];
      const base = { ...input([]), amount, own: { addresses: ['me'], deposits: own, exits: [], inflows: [], payees: [] } };
      const withF = guardSend({ ...base, pool: { deposits: [...own, ...pool], exits: [] } });
      const without = guardSend({ ...base, pool: { deposits: [...own, ...pool.map((d) => ({ address: d.address, door: d.door, time: d.time, g: d.g }))], exits: [] } });
      expect(withF.crowd).toBeLessThanOrEqual(without.crowd);
      for (const x of withF.reasons) {
        const y = without.reasons.find((z) => z.code === x.code)!;
        if (x.crowd !== undefined) expect(x.crowd, `${c} ${x.code}`).toBeLessThanOrEqual(y.crowd!);
      }
      if (withF.verdict !== 'send') expect(['hold', 'discreet']).toContain(withF.verdict);
      if (without.verdict === 'hold') expect(withF.verdict).toBe('hold');
      if (withF.crowd < without.crowd) lower++;
    }
    // the grouping bites in a good share of them (263 of 400 with this seed, 2026-11-04)
    expect(lower).toBeGreaterThan(200);
  });
});

describe('privacy-2026-11 fix 6: the request-time warning counts groups', () => {
  it('19 seeded wallets able to pay it since the request: still a warning, with 1 other counted', () => {
    const own = [{ address: 'me', door: 100_000_000n, time: 9_020, g: 0 }];
    const base = { now: 10_000, amount: 50_000_000n, params: p, ownAddresses: ['me'], requestSeenAt: 9_000, ownDeposits: own };
    const big = (funder?: (k: number) => string) => Array.from({ length: 19 }, (_, k) => ({ address: `o${k}`, door: 100_000_000n, time: 9_100 + k, g: 0, ...(funder ? { funder: funder(k) } : {}) }));
    expect(requestTimeCheck({ ...base, poolDeposits: [...own, ...big()] })).toBeNull();
    expect(requestTimeCheck({ ...base, poolDeposits: [...own, ...big((k) => `F${k}`)] })).toBeNull();
    expect(requestTimeCheck({ ...base, poolDeposits: [...own, ...big(() => 'S')] })).toEqual({ ownDepositsAfter: 1, othersSince: 1, threshold: GUARD_THRESHOLD });
    // wallets the payer's own wallet funded are the payer
    expect(requestTimeCheck({ ...base, poolDeposits: [...own, ...big(() => 'me')] })?.othersSince).toBe(0);
  });
});

describe('privacy-2026-11 fix 6: the first funder in a deposit\'s window meta', () => {
  const meta = (o: Partial<TxMeta>): TxMeta => ({ slot: 1n, unixTs: 1, feePayer: new Uint8Array(32).fill(1), recipient: new Uint8Array(32), vOut: 0n, records: [new Uint8Array(RECORD_BYTES), new Uint8Array(RECORD_BYTES)], ...o });
  it('a deposit meta with a recipient names its funder; 32 zero bytes, or an exit, name none', () => {
    const f = new Uint8Array(32).fill(7);
    expect(depositFunder(meta({ recipient: f }))).toEqual(f);
    expect(depositFunder(meta({}))).toBeNull();
    expect(depositFunder(meta({ recipient: f, vOut: 5n }))).toBeNull();
    const one = new Uint8Array(32);
    one[31] = 1;
    expect(depositFunder(meta({ recipient: one }))).toEqual(one);
  });
});
