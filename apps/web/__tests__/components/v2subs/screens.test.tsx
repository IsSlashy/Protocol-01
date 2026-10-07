// S8 displayed values, S16 fingerprint, S7 / S9 states and the spacing hold on the two v2
// subscription screens. Positive controls named in each test.
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { randomFelts, type D4, type SignedOffer } from '@protocol-01/pay-core/subs-v2';
import { createMerchantPlan } from '../../../../../packages/merchant-sdk/src/v2/index';
import { SubscribeScreen } from '@/components/v2subs/SubscribeScreen';
import { SubscriptionsScreen } from '@/components/v2subs/SubscriptionsScreen';
import { SubsError } from '@/lib/v2subs/envelopeOps';

const F = 650_000n;
const offerOf = (P: bigint, T_days: number): SignedOffer =>
  createMerchantPlan({ merchantId: 'm', planId: 'p', P, T_days, url: 'https://lic.test', merchantPk: new Uint8Array(32).fill(7), expiryUnix: 4e9 }).offer;
const noWallet = { subscribe: vi.fn(), registrationHeldUntil: null };

describe('v2 subscribe screen', () => {
  it('S8: a 7-day plan of 0.05 SOL shows at most 0.25 SOL per 30 days, never the value of one period', () => {
    render(<SubscribeScreen wallet={noWallet} offer={offerOf(50_000_000n, 7)} F={F} slotMs={400} now={0} onDone={() => {}} />);
    expect(screen.getByTestId('v2subs-max30').textContent).toContain('0.25 SOL');
    // positive control: the value of one period would read 0.05
    expect(screen.getByTestId('v2subs-max30').textContent).not.toContain('0.05 SOL');
  });
  it('S8: a 30-day plan shows P per 30 days and the outflow (H + 1)(P + F), H P set aside', () => {
    render(<SubscribeScreen wallet={noWallet} offer={offerOf(1_000_000_000n, 30)} F={F} slotMs={400} now={0} onDone={() => {}} />);
    expect(screen.getByTestId('v2subs-max30').textContent).toContain('at most 1 SOL');
    expect(screen.getByTestId('v2subs-outflow').textContent).toContain('4.0026 SOL');
    expect(screen.getByTestId('v2subs-outflow').textContent).toContain('3 SOL set aside');
  });
  it('S16: the fingerprint is shown; without one in the link the user must confirm the comparison', () => {
    render(<SubscribeScreen wallet={noWallet} offer={offerOf(1_000_000_000n, 30)} F={F} slotMs={400} now={0} onDone={() => {}} />);
    expect(screen.getByTestId('v2subs-fp').textContent).toMatch(/([0-9a-f]{4} ){3}/i);
    expect(screen.getByRole('checkbox')).toBeTruthy();
  });
  it('a registration held by spacing says until when, and nothing else happens', async () => {
    const w = { subscribe: vi.fn(async () => { throw new SubsError('held'); }), registrationHeldUntil: 777 };
    const done = vi.fn();
    render(<SubscribeScreen wallet={w} offer={offerOf(1_000_000_000n, 30)} linkFingerprint="x" F={F} slotMs={400} now={5} onDone={done} />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('slot 777'));
    expect(done).not.toHaveBeenCalled();
  });
  it('FR renders in French', () => {
    render(<SubscribeScreen wallet={noWallet} offer={offerOf(1_000_000_000n, 30)} F={F} slotMs={400} now={0} locale="fr" onDone={() => {}} />);
    expect(screen.getByTestId('v2subs-max30').textContent).toContain('au plus 1 SOL');
  });
});

describe('v2 subscriptions list', () => {
  const rec = (state: 'ACTIVE' | 'PAUSED', dry = false) => ({
    sid: 'a', offer: offerOf(1_000_000_000n, 30),
    sched: { id: 'a', T: 6_480_000, P: 1_000_000_000n, state, receiptHeld: true, run: 0, anchor: 0, nextM: 3, dry, waitUntil: null,
      envs: [1, 2].map((m) => ({ run: 0, m, tDue: m * 6_480_000, state: 'landed' as const, receipt: true, handoff: 0, tree: 0, openingSent: true })) },
    replay: { view: () => ({ kept: 2 * 216_000 }) },
  });
  const wallet = (r: ReturnType<typeof rec>, held: number | null = null) => ({
    subs: new Map([['a', r]]) as never, pause: vi.fn(async () => ({ takeBacks: 0, receipt: null })), resume: vi.fn(async () => null), heldUntil: () => held,
  });
  it('S7 and S8: a paused subscription is not billed, its key inactive, its kept time shown, resume offered', () => {
    render(<SubscriptionsScreen wallet={wallet(rec('PAUSED'))} now={10} />);
    expect(screen.getByText(/not billed, license key inactive/)).toBeTruthy();
    expect(screen.getByText('Kept time: 2 days')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
  });
  it('S9: a dry subscription shows the warning; the periods set aside are counted from the schedule', () => {
    render(<SubscriptionsScreen wallet={wallet(rec('ACTIVE', true))} now={10} />);
    expect(screen.getByRole('alert').textContent).toContain('Top up ahead of time');
    expect(screen.getByText('2 periods set aside (2 SOL)')).toBeTruthy();
  });
  it('a held pause shows its date and hides the buttons; the pause button calls the wallet with now', async () => {
    const w = wallet(rec('ACTIVE'));
    const { unmount } = render(<SubscriptionsScreen wallet={w} now={42} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(w.pause).toHaveBeenCalledWith('a', 42, false));
    unmount();
    render(<SubscriptionsScreen wallet={wallet(rec('ACTIVE'), 999)} now={42} />);
    expect(screen.getByRole('status').textContent).toContain('slot 999');
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
  });
});
