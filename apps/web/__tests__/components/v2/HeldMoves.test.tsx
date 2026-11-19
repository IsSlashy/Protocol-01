import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HOLD_FORCE_ACK } from '@protocol-01/pool-core';
import { wordsOf } from '@protocol-01/pool-core/keys';
import en from '@/i18n/en';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { ScheduleState } from '@/lib/pay-v2/scheduled';
import type { HoldView } from '@/lib/pay-v2/core';

/**
 * Founder QP6 (2026-11-19): moving another balance in (BringInBalance) and the partner sweep (PartnerBalances) are
 * private payments from that other balance, so the hold on money just added holds them like any payment. Until this
 * change they showed the generic wait. They now show the hold line (no number by default, D54) and the forced send
 * behind the same dialog, and the confirmation goes to the scheduled send of that very move and to no other.
 */

const MAIN = wordsOf(new Uint8Array(32).fill(9));
const OTHER = wordsOf(new Uint8Array(32).fill(4));
type Call = { wallet: unknown; to: unknown; amountLamports: bigint; pieces: bigint[]; onState: (s: ScheduleState) => void; forceNow: ReturnType<typeof vi.fn> };
const runs = vi.hoisted(() => ({ calls: [] as Call[] }));
vi.mock('@/lib/pay-v2/scheduled', async (orig) => ({
  ...(await orig<object>()),
  scheduleSend: (o: Omit<Call, 'forceNow'>) => {
    const forceNow = vi.fn();
    runs.calls.push({ ...o, forceNow });
    return { cancel: vi.fn(), forceNow, done: Promise.resolve() };
  },
}));
const list = vi.hoisted(() => ({ only: 'loofta' as string | null }));
vi.mock('@/lib/embed/integrators', async (orig) => {
  const real = await orig<typeof import('@/lib/embed/integrators')>();
  return { ...real, integrators: () => real.integrators().filter((i) => list.only === null || i.id === list.only) };
});

const h = en.hold;
const params = () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10_000_000_000n });
const view = (o: Partial<HoldView> = {}): HoldView => ({ state: 'held', others: 6, of: 40, held: 1, afterRequest: false, ...o });
const HELD: ScheduleState = { phase: 'waiting', waitSeconds: null, reason: 'hold', hold: view() };
const main = () => ({ createRequest: vi.fn(async () => ({ id: 'r', text: 'Q'.repeat(311) })), poolParams: params, on: () => () => {} });

beforeEach(() => {
  runs.calls.length = 0;
});

async function bringIn() {
  const other = {
    poolParams: params,
    balance: () => ({ v2: { ready: 3_200_000_000n, maturing: [] }, v1: { lamports: 0n }, totalLamports: 3_200_000_000n }),
    syncState: () => ({ everSynced: true }),
    moveAmount: vi.fn(() => 2_999_350_000n),
    on: () => () => {},
  };
  const value = { wallet: main(), depositSigner: null, privateBalance: { words: async () => [...MAIN], cannotOpen: false }, partnerBalance: { open: vi.fn(async () => ({ wallet: other, close: vi.fn() })) } } as unknown as PayV2Value;
  const { default: BringInBalance } = await import('@/components/pay/v2/BringInBalance');
  render(
    <PayV2Context.Provider value={value}>
      <BringInBalance />
    </PayV2Context.Provider>,
  );
  fireEvent.click(screen.getByTestId('v2-bring-in-start'));
  fireEvent.change(screen.getByTestId('v2-bring-in-words'), { target: { value: OTHER.join(' ') } });
  fireEvent.click(screen.getByTestId('v2-bring-in-open'));
  fireEvent.click(await screen.findByTestId('v2-bring-in-move'));
  await waitFor(() => expect(runs.calls).toHaveLength(1));
  return runs.calls[0];
}

async function sweep() {
  const partner = {
    poolParams: params,
    balance: () => ({ v2: { ready: 5_000_000n, maturing: [] }, v1: { lamports: 0n }, totalLamports: 5_000_000n }),
    syncState: () => ({ everSynced: true }),
    claimRefunds: () => [],
    on: () => () => {},
  };
  const value = { wallet: main(), depositSigner: null, privateBalance: { words: async () => [...MAIN], cannotOpen: false }, partnerBalance: { open: vi.fn(async () => ({ wallet: partner, close: vi.fn() })) } } as unknown as PayV2Value;
  const { default: PartnerBalances } = await import('@/components/pay/v2/PartnerBalances');
  render(
    <PayV2Context.Provider value={value}>
      <PartnerBalances />
    </PayV2Context.Provider>,
  );
  fireEvent.click(screen.getByTestId('v2-partner-look'));
  fireEvent.click(await screen.findByTestId('v2-partner-sweep'));
  await waitFor(() => expect(runs.calls).toHaveLength(1));
  return runs.calls[0];
}

/** the held block of a move: the line with no number, the note, the button; then the dialog, ticked, and the hand-over */
async function heldThenForced(run: Call, testid: string, where: 'move' | 'sweep') {
  // before the hold shows, the generic wait
  expect(screen.queryByTestId(testid)).toBeNull();
  act(() => run.onState(HELD));
  const block = await screen.findByTestId(testid);
  expect(screen.getByTestId(`${testid}-line`).querySelector('p')!.textContent).toBe(h.line.held);
  expect(block.textContent).toContain(h.move.waiting);
  // D54: no count in the default state
  expect(block.textContent).not.toMatch(/\d/);
  expect(block.textContent).not.toContain(en.v2.partners.waiting);
  // the count shows once unfolded, with the amount sentence of a payment
  fireEvent.click(screen.getByTestId(`${testid}-line-more`));
  expect(screen.getByTestId(`${testid}-line-count`).textContent).toBe(h.line.count.replace('{n}', '6').replace('{of}', '40'));
  expect(screen.getByTestId(`${testid}-line-detail`).textContent).toContain(h.line.amountPayment);
  // the forced send: the same dialog, with the paragraph of a move; nothing is handed over until the tick and the press
  fireEvent.click(screen.getByTestId(`${testid}-now`));
  expect(screen.getByTestId('v2-force-giveup').textContent).toBe(h.force.giveUpMove);
  expect(screen.getByTestId('v2-force-sentence').textContent).toBe(HOLD_FORCE_ACK);
  fireEvent.click(screen.getByTestId('v2-force-confirm'));
  expect(run.forceNow).not.toHaveBeenCalled();
  expect(screen.getByTestId('v2-force-tick-first')).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('v2-force-tick'));
  fireEvent.click(screen.getByTestId('v2-force-confirm'));
  expect(run.forceNow).toHaveBeenCalledTimes(1);
  expect(run.forceNow).toHaveBeenCalledWith(HOLD_FORCE_ACK, where);
  expect(screen.queryByTestId('v2-force-dialog')).toBeNull();
}

describe('QP6: a move between the user\'s balances that the hold holds', () => {
  it('bringing another balance in: the hold line and "Move it now" behind the dialog, not the generic wait; the confirmation goes to that move\'s scheduled send', async () => {
    const run = await bringIn();
    await heldThenForced(run, 'v2-bring-in-held', 'move');
    // closing the dialog without confirming hands nothing over
    fireEvent.click(screen.getByTestId('v2-bring-in-held-now'));
    fireEvent.click(screen.getByTestId('v2-force-cancel'));
    expect(run.forceNow).toHaveBeenCalledTimes(1);
    // once it leaves, the held block is gone
    act(() => run.onState({ phase: 'leaving' }));
    expect(screen.queryByTestId('v2-bring-in-held')).toBeNull();
  });

  it('the partner sweep: the same', async () => {
    const run = await sweep();
    await heldThenForced(run, 'v2-partner-held-loofta', 'sweep');
    act(() => run.onState({ phase: 'sent', slot: 5n }));
    expect(screen.queryByTestId('v2-partner-held-loofta')).toBeNull();
    expect(screen.getByTestId('v2-partner-moved')).toBeInTheDocument();
  });

  it('money added to that balance after the request: no count, no "it moves by itself", the dialog says waiting does not help', async () => {
    const run = await bringIn();
    act(() => run.onState({ phase: 'waiting', waitSeconds: null, reason: 'hold', hold: view({ afterRequest: true }) }));
    const block = await screen.findByTestId('v2-bring-in-held');
    expect(block.textContent).toContain(h.line.afterRequest);
    expect(block.textContent).not.toContain(h.move.waiting);
    expect(screen.queryByTestId('v2-bring-in-held-line-more')).toBeNull();
    fireEvent.click(screen.getByTestId('v2-bring-in-held-now'));
    expect(screen.getByTestId('v2-force-wait').textContent).toBe(h.force.waitAfterRequest);
  });

  it('a wait that is not the hold (a deposit maturing, a crowd) keeps the generic line and offers no forced send', async () => {
    const run = await bringIn();
    act(() => run.onState({ phase: 'waiting', waitSeconds: 60, reason: 'deposit' }));
    expect(screen.queryByTestId('v2-bring-in-held')).toBeNull();
    expect(document.body.textContent).toContain(en.v2.partners.waiting);
  });
});
