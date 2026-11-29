import { afterEach, describe, expect, it, vi } from 'vitest';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import { scheduleSend, type ScheduleState } from '@/lib/pay-v2/scheduled';
import { errorKey, redactError } from '@/lib/pay-v2/errors';
import type { DepositSigner, PaymentPlan, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * Founder on production 2026-10-07 (12:00): "The scheduled send stopped: it was not confirmed; your balance shows what
 * landed, then try again" with nothing gone from his balance. That is the generic line of an error without a code.
 * Each step of the scheduled send now gives its own code and plain line, and the underlying error goes to the console
 * in a redacted form a user can copy to us.
 */

const SOL = 1_000_000_000n;
const signer: DepositSigner = { address: 'one-time', sendDeposit: vi.fn() };

function wallet(o: { deposit?: () => Promise<string>; prepare?: () => Promise<unknown>; send?: () => Promise<unknown>; plan?: () => PaymentPlan } = {}) {
  return {
    balance: () => ({ totalLamports: 0n, v1: { notes: [], lamports: 0n }, v2: { ready: SOL, maturing: [], lamports: SOL }, backup: {} }),
    poolParams: () => ({ F: 5_000_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [] }),
    planPayment: vi.fn(o.plan ?? (() => ({ id: 'p', route: { route: 'v2' }, amount: SOL / 2n, to: { kind: 'request', text: 'x' }, fee: 5_000_000n, abandonLamports: 0n, guard: { verdict: 'send', crowd: 40, threshold: 20, reasons: [], waitSeconds: null, youngNote: false } }) as PaymentPlan)),
    prepare: vi.fn(o.prepare ?? (async (plan: PaymentPlan) => ({ plan, proofStartedAt: 1, cancel: vi.fn() }))),
    send: vi.fn(o.send ?? (async () => ({ planId: 'p', attempts: 1, slot: 9n }))),
    createRequest: vi.fn(),
    deposit: vi.fn(o.deposit ?? (async () => 'sig')),
    on: () => () => {},
  } as unknown as StyxWalletView;
}

async function failure(w: StyxWalletView, pieces: bigint[] = [5_000_000n]) {
  const states: ScheduleState[] = [];
  const run = scheduleSend({ wallet: w, signer, to: { kind: 'request', text: 'x' }, amountLamports: SOL / 2n, pieces, onState: (s) => states.push(s) });
  await run.done;
  const last = states[states.length - 1];
  expect(last.phase).toBe('failed');
  return (last as Extract<ScheduleState, { phase: 'failed' }>).error as { code?: string };
}

afterEach(() => vi.restoreAllMocks());

it('refuses a scheduled deposit or send from the dedicated envelope pool at each entry point', async () => {
  const { ENVELOPE_FUNDING_DOORS, ENVELOPE_NOTE_CAP } = await import('@protocol-01/pool-core/fixed-envelope');
  for (const pieces of [[], [SOL]]) {
    const w = wallet();
    const params = w.poolParams();
    w.poolParams = () => ({ ...params, a: 0n, claimsOn: true, F: 650_000n, C_note: ENVELOPE_NOTE_CAP, doors: ENVELOPE_FUNDING_DOORS });
    expect((await failure(w, pieces)).code).toBe('envelope-schedule');
    expect(w.deposit).not.toHaveBeenCalled();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  }
});

describe('framedesign-2026-10-20: a chained funding (founder: several deposits in a row, chosen per funding)', () => {
  const CHAIN = 'c'.repeat(32);
  it('its doors go back to back under the chain name, no wait drawn; without a chain the wait is drawn as before', async () => {
    const w = wallet();
    const spread = vi.fn(() => 0);
    (w as { depositSpreadSeconds?: () => number }).depositSpreadSeconds = spread;
    const states: ScheduleState[] = [];
    await scheduleSend({ wallet: w, signer, to: { kind: 'request', text: 'x' }, amountLamports: SOL / 2n, pieces: [5n * SOL, 2n * SOL], chain: CHAIN, onState: (s) => states.push(s) }).done;
    expect(w.deposit).toHaveBeenNthCalledWith(1, 5n * SOL, signer, { chain: CHAIN });
    expect(w.deposit).toHaveBeenNthCalledWith(2, 2n * SOL, signer, { chain: CHAIN });
    expect(spread).not.toHaveBeenCalled();
    expect(states.map((s) => s.phase)).toEqual(['depositing', 'depositing', 'leaving', 'sent']);
    // the same doors with no chain: the wait between them is drawn, and the deposits carry no chain
    const w2 = wallet();
    (w2 as { depositSpreadSeconds?: () => number }).depositSpreadSeconds = spread;
    await scheduleSend({ wallet: w2, signer, to: { kind: 'request', text: 'x' }, amountLamports: SOL / 2n, pieces: [5n * SOL, 2n * SOL], onState: () => {} }).done;
    expect(spread).toHaveBeenCalledTimes(1);
    expect(w2.deposit).toHaveBeenNthCalledWith(2, 2n * SOL, signer);
  });

  it('stopped between its deposits: the second door is never deposited, the stop says how many were', async () => {
    let first: () => void = () => {};
    const w = wallet({ deposit: vi.fn().mockImplementationOnce(() => new Promise<string>((r) => (first = () => r('sig1')))).mockImplementation(async () => 'sig2') as never });
    const states: ScheduleState[] = [];
    const run = scheduleSend({ wallet: w, signer, to: { kind: 'request', text: 'x' }, amountLamports: SOL / 2n, pieces: [5n * SOL, 2n * SOL], chain: CHAIN, onState: (s) => states.push(s) });
    run.cancel();
    first();
    await run.done;
    expect(w.deposit).toHaveBeenCalledTimes(1);
    expect(states[states.length - 1]).toEqual({ phase: 'cancelled', deposited: true, deposits: 1 });
    expect(w.planPayment).not.toHaveBeenCalled();
  });

  it('a failed second deposit: failed, with the one deposit made counted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const w = wallet({ deposit: vi.fn().mockResolvedValueOnce('sig1').mockRejectedValueOnce(new Error('User rejected the request.')) as never });
    const states: ScheduleState[] = [];
    await scheduleSend({ wallet: w, signer, to: { kind: 'request', text: 'x' }, amountLamports: SOL / 2n, pieces: [5n * SOL, 2n * SOL], chain: CHAIN, onState: (s) => states.push(s) }).done;
    const last = states[states.length - 1] as Extract<ScheduleState, { phase: 'failed' }>;
    expect(last.phase).toBe('failed');
    expect(last.deposits).toBe(1);
    expect(last.deposited).toBe(true);
    expect(w.deposit).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('each step of a scheduled send names its failure (founder 12:00)', () => {
  it('the deposit refused in the wallet, the deposit failing, the plan, the proof and the send: each its own code and line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cases: [StyxWalletView, string][] = [
      [wallet({ deposit: async () => { throw new Error('User rejected the request.'); } }), 'deposit-rejected'],
      [wallet({ deposit: async () => { throw new Error('the deposit failed on chain'); } }), 'deposit-failed'],
      [wallet({ plan: () => { throw new Error('params: unlock the wallet first'); } }), 'plan-failed'],
      [wallet({ prepare: async () => { throw new Error('prover worker: out of memory'); } }), 'prove-failed'],
      [wallet({ send: async () => { throw new Error('relayer: HTTP 502'); } }), 'send-failed'],
    ];
    for (const [w, code] of cases) {
      const e = await failure(w);
      expect(e.code, code).toBe(code);
      const key = errorKey(e, 'sendGeneric');
      expect(key, code).not.toBe('v2.errors.sendGeneric');
      const k = key.replace('v2.errors.', '');
      expect((en.v2.errors as Record<string, string>)[k], code).toBeTruthy();
      expect((fr.v2.errors as Record<string, string>)[k], code).toBeTruthy();
    }
    expect(warn).toHaveBeenCalledTimes(cases.length);
  });

  it('an error that already has a code keeps it; the wallet guard at send time is the hold line', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const coded = await failure(wallet({ deposit: async () => { throw Object.assign(new Error('back up first'), { code: 'backup' }); } }));
    expect(coded.code).toBe('backup');
    const hold = await failure(wallet({ send: async () => { throw Object.assign(new Error('the wallet guard holds this payment'), { name: 'GuardHoldError' }); } }), []);
    expect(hold.code).toBe('hold');
  });

  it('the console copy is redacted: no api key, no long key or signature, bounded', () => {
    const e = new Error(`fetch https://devnet.helius-rpc.com/?api-key=abcd1234secret failed for 5ZyYaB8r29K1Mjm8nuEYy7AkNQREwyAsHpb8HSHLcoS9 sig ${'f'.repeat(128)}`);
    const out = redactError(e);
    expect(out).not.toContain('abcd1234secret');
    expect(out).not.toContain('5ZyYaB8r29K1Mjm8nuEYy7AkNQREwyAsHpb8HSHLcoS9');
    expect(out).not.toContain('f'.repeat(64));
    expect(out.length).toBeLessThanOrEqual(400);
    expect(out).toContain('fetch');
  });
});

describe('the core guard error has its line on every screen', () => {
  it('GuardHoldError (a name, no code) is the hold line, not the generic one', () => {
    expect(errorKey(Object.assign(new Error('the wallet guard holds this payment'), { name: 'GuardHoldError' }), 'generic')).toBe('v2.errors.hold');
  });
});
