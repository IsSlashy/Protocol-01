/**
 * Review F2 (2026-11-30): an internal envelope send spends one note of the exact face, so only deposits of that face
 * can hide its sender. The guard used to count every wallet whose deposits were worth at least the amount plus F, so a
 * 1 SOL payment counted the 10, 20, 50 and 100 SOL depositors too and its low-traffic line stayed silent while the
 * payment's real crowd was its sender alone. These cases fail on that rule.
 */
import { describe, expect, it } from 'vitest';
import { guardSend, type GuardInput, type PoolDeposit } from '../src/guard';
import { requestTimeCheck } from '../src/linkChecks';
import { DEFAULT_POOL_PARAMS, F, LAMPORTS_PER_SOL as SOL } from '../src/constants';
import { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } from '../src/fixedEnvelope';

const p = { ...DEFAULT_POOL_PARAMS, claimsOn: true, C_note: ENVELOPE_NOTE_CAP, doors: [...ENVELOPE_FUNDING_DOORS], depositFeeBps: 100n };
const T = 10_000_000;
const DAY = 86_400;
let n = 0;
/** `count` deposits of `face` by distinct wallets with distinct first funders, `ago` seconds before T */
function peers(count: number, face: bigint, ago = DAY): PoolDeposit[] {
  return Array.from({ length: count }, () => {
    n++;
    return { address: `peer${n}`, funder: `funder${n}`, door: face, noteValue: face + F, time: T - ago, g: 0 };
  });
}
const own = (deposits: PoolDeposit[]): GuardInput['own'] => ({ addresses: deposits.map((d) => d.address), deposits, exits: [], inflows: [], payees: [] });
const mine = (face: bigint, ago: number, k = 0): PoolDeposit => ({ address: `me${k}`, funder: `myfunder${k}`, door: face, noteValue: face + F, time: T - ago, g: 0 });
function guard(o: { face?: bigint; amount?: bigint; kind?: GuardInput['kind']; pool: PoolDeposit[]; mine: PoolDeposit[] }) {
  return guardSend({
    kind: o.kind ?? 'internal', amount: o.amount ?? o.face ?? SOL, ...(o.face !== undefined ? { face: o.face } : {}), landingTime: T, g: 0, params: p,
    own: own(o.mine), pool: { deposits: [...o.pool, ...o.mine], exits: [] },
  });
}
const reason = (v: ReturnType<typeof guardSend>, code: string) => v.reasons.find((r) => r.code === code);

describe('envelope guard: only deposits of the face being spent count (F2)', () => {
  it('a 1 SOL send among 30 depositors of 10 SOL is alone in its crowd; by value it counted 31', () => {
    const pool = peers(30, 10n * SOL);
    const me = [mine(SOL, 2 * DAY)];
    const byFace = guard({ face: SOL, pool, mine: me });
    expect(byFace.crowd).toBe(1);
    expect(reason(byFace, 'crowd')).toMatchObject({ blocking: true, crowd: 1 });
    expect(byFace.verdict).toBe('hold');
    // the same pool counted by value (an exit or a classic payment): every 10 SOL note can pay 1 SOL plus the fee
    const byValue = guard({ amount: SOL, pool, mine: me });
    expect(reason(byValue, 'crowd')).toMatchObject({ blocking: false, crowd: 31 });
  });

  it('25 depositors of the same face give the crowd 26, other faces add nothing', () => {
    const pool = [...peers(25, 5n * SOL), ...peers(40, 1n * SOL), ...peers(40, 100n * SOL)];
    const v = guard({ face: 5n * SOL, pool, mine: [mine(5n * SOL, 2 * DAY)] });
    expect(reason(v, 'crowd')).toMatchObject({ blocking: false, crowd: 26 });
    expect(v.verdict).toBe('send');
    const thin = guard({ face: 5n * SOL, pool: [...peers(10, 5n * SOL), ...peers(40, 10n * SOL)], mine: [mine(5n * SOL, 2 * DAY)] });
    expect(reason(thin, 'crowd')).toMatchObject({ blocking: true, crowd: 11 });
  });

  it('timing counts same-face entries since the own deposit of that face, not since a deposit of another face', () => {
    // the sender's 1 SOL deposit is two days old, a 5 SOL deposit of theirs landed 20 minutes ago; 25 other 1 SOL
    // deposits landed one day ago, between the two
    const pool = peers(25, SOL, DAY);
    const me = [mine(SOL, 2 * DAY, 0), mine(5n * SOL, 1_200, 1)];
    const v = guard({ face: SOL, pool, mine: me });
    expect(reason(v, 'timing')).toMatchObject({ blocking: false, crowd: 26 });
    // anchored on the newest own deposit of any face, the old rule saw 0 entries since
    const old = guard({ amount: SOL, pool, mine: me });
    expect(reason(old, 'timing')).toMatchObject({ blocking: true, crowd: 1 });
    // a send of a face the sender never deposited (a received note) has no deposit to be timed against
    expect(reason(guard({ face: 2n * SOL, pool: peers(25, 2n * SOL), mine: me }), 'timing')).toBeUndefined();
  });

  it('no top-up sum for an envelope face: a payment is one note, never the sum of two deposits', () => {
    // two own 1 SOL deposits add up to 2 SOL, the smallest door cover of 1 SOL plus F: by value that is a matching sum
    const pool = peers(25, SOL);
    const one = [mine(SOL, 2 * DAY, 0), mine(SOL, 2 * DAY - 60, 0)];
    const two = [mine(SOL, 2 * DAY, 0), mine(SOL, 2 * DAY - 60, 1)];
    for (const code of ['top-up-sum', 'top-up-combo']) for (const me of [one, two]) expect(reason(guard({ face: SOL, pool, mine: me }), code)).toBeUndefined();
    expect(reason(guard({ amount: SOL, pool, mine: one }), 'top-up-sum')).toBeDefined();
    expect(reason(guard({ amount: SOL, pool, mine: two }), 'top-up-combo')).toBeDefined();
  });

  it('the wait counts the entry rate of that face only', () => {
    const me = [mine(SOL, 2 * DAY)];
    const pool = [...peers(5, SOL, 3_600), ...peers(200, 10n * SOL, 3_600)];
    const v = guard({ face: SOL, pool, mine: me });
    expect(v.verdict).toBe('hold');
    // 6 entries of 1 SOL in the 7-day window (the sender's included), crowd 6, 14 missing: 14 / (6 / 604,800 s),
    // plus the maturity; counted by value the 200 entries of 10 SOL made it about 33 times shorter
    expect(v.waitSeconds).toBe(Math.ceil(14 / (6 / 604_800)) + p.maturitySeconds);
  });

  it('the request-time check counts the same face too', () => {
    const requestSeenAt = T - 600;
    const me = [mine(SOL, 300)];
    const pool = peers(30, 10n * SOL, 200);
    const base = { requestSeenAt, now: T, amount: SOL, params: p, ownDeposits: me, ownAddresses: ['me0'], poolDeposits: [...pool, ...me] };
    expect(requestTimeCheck(base)).toBeNull();
    expect(requestTimeCheck({ ...base, face: SOL })).toMatchObject({ othersSince: 0, ownDepositsAfter: 1 });
    // an own deposit of another face after the request is no anchor for this face
    expect(requestTimeCheck({ ...base, face: 10n * SOL })).toBeNull();
  });
});
