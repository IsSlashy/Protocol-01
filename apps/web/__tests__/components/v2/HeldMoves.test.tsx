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
 * Part 6 (D63, D64, founder 2026-11-28): the move is queued and moves by itself, with its arrival estimate; "Move it
 * now" is the user's own money taken back, from inside the hold line's unfolded detail.
 */

const MAIN = wordsOf(new Uint8Array(32).fill(9));
const OTHER = wordsOf(new Uint8Array(32).fill(4));
type Call = { wallet: unknown; to: unknown; amountLamports: bigint; pieces: bigint[]; ownMove?: boolean; onState: (s: ScheduleState) => void; forceNow: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> };
const runs = vi.hoisted(() => ({ calls: [] as Call[] }));
vi.mock('@/lib/pay-v2/scheduled', async (orig) => ({
  ...(await orig<object>()),
  scheduleSend: (o: Omit<Call, 'forceNow' | 'cancel'>) => {
    const forceNow = vi.fn();
    const cancel = vi.fn();
    runs.calls.push({ ...o, forceNow, cancel });
    return { cancel, forceNow, done: Promise.resolve() };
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

/**
 * the held block of a move: queued (D63), its estimate, the note that it moves only while the page is open, Stop; no
 * number by default; then, unfolded, the count and "Move it now" (D64); the dialog, ticked, and the hand-over
 */
async function heldThenForced(run: Call, testid: string, where: 'move' | 'sweep') {
  // before the hold shows, the generic wait
  expect(screen.queryByTestId(testid)).toBeNull();
  act(() => run.onState(HELD));
  const block = await screen.findByTestId(testid);
  expect(screen.getByTestId(`${testid}-queued`).textContent).toBe(h.queue.lineMove);
  expect(screen.getByTestId(`${testid}-estimate`).textContent).toBe(h.queue.noEstimate);
  expect(block.textContent).toContain(h.move.waiting);
  // the hold's own line is not said again under "queued"
  expect(block.textContent).not.toContain(h.line.held);
  // D54: no count in the default state, and no way to move it sooner there
  expect(block.textContent).not.toMatch(/\d/);
  expect(block.textContent).not.toContain(en.v2.partners.waiting);
  expect(screen.queryByTestId(`${testid}-line-take-back`)).toBeNull();
  expect(block.textContent).not.toContain(h.move.nowButton);
  // the count shows once unfolded, with the amount sentence of a payment and how the estimate is made
  fireEvent.click(screen.getByTestId(`${testid}-line-more`));
  expect(screen.getByTestId(`${testid}-line-count`).textContent).toBe(h.line.count.replace('{n}', '6').replace('{of}', '40'));
  expect(screen.getByTestId(`${testid}-line-detail`).textContent).toContain(h.line.amountPayment);
  expect(screen.getByTestId(`${testid}-line-estimate-how`).textContent).toBe(h.queue.how);
  // the forced send: the same dialog, with the paragraph of a move; nothing is handed over until the tick and the press
  // (review F6: the move is planned with no request sight)
  expect(run.ownMove).toBe(true);
  expect(screen.getByTestId(`${testid}-line-take-back`).textContent).toBe(h.move.nowButton);
  fireEvent.click(screen.getByTestId(`${testid}-line-take-back`));
  expect(screen.getByTestId('v2-force-giveup').textContent).toBe(h.force.giveUpMove);
  expect(screen.getByTestId('v2-force-sentence').textContent).toBe(HOLD_FORCE_ACK);
  // copy review C5: the dialog speaks of a move, and its button says what the screen's button says
  const dialog = screen.getByTestId('v2-force-dialog');
  expect(dialog.textContent).toContain(h.force.titleMove);
  expect(screen.getByTestId('v2-force-keep').textContent).toBe(h.force.keepMove);
  expect(screen.getByTestId('v2-force-wait').textContent).toBe(h.force.waitMove);
  expect(screen.getByTestId('v2-force-confirm').textContent).toBe(h.force.confirmMove);
  expect(dialog.textContent).toContain(h.force.sentenceGlossMove);
  expect(dialog.textContent).not.toContain(h.force.keepOwn);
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
  it('bringing another balance in: queued with its estimate, "Move it now" inside the fold behind the dialog, not the generic wait; the confirmation goes to that move\'s scheduled send', async () => {
    const run = await bringIn();
    await heldThenForced(run, 'v2-bring-in-held', 'move');
    // closing the dialog without confirming hands nothing over
    fireEvent.click(screen.getByTestId('v2-bring-in-held-line-take-back'));
    fireEvent.click(screen.getByTestId('v2-force-cancel'));
    expect(run.forceNow).toHaveBeenCalledTimes(1);
    // review F6: a held move can be stopped; the stop goes to that move's scheduled send, and nothing was forced by it
    expect(run.cancel).not.toHaveBeenCalled();
    expect(screen.getByTestId('v2-bring-in-held-stop').textContent).toBe(h.move.stop);
    fireEvent.click(screen.getByTestId('v2-bring-in-held-stop'));
    expect(run.cancel).toHaveBeenCalledTimes(1);
    expect(run.forceNow).toHaveBeenCalledTimes(1);
    // stopped: the row offers the move again
    act(() => run.onState({ phase: 'cancelled', deposited: false }));
    expect(screen.queryByTestId('v2-bring-in-held')).toBeNull();
    expect(screen.getByTestId('v2-bring-in-move')).toBeInTheDocument();
  });

  it('the partner sweep: the same', async () => {
    const run = await sweep();
    await heldThenForced(run, 'v2-partner-held-loofta', 'sweep');
    fireEvent.click(screen.getByTestId('v2-partner-held-loofta-stop'));
    expect(run.cancel).toHaveBeenCalledTimes(1);
    act(() => run.onState({ phase: 'sent', slot: 5n }));
    expect(screen.queryByTestId('v2-partner-held-loofta')).toBeNull();
    expect(screen.getByTestId('v2-partner-moved')).toBeInTheDocument();
  });

  it('the estimate is the one the scheduled send carries (pool-core holdEstimate, public data only), shown as it is', async () => {
    const run = await bringIn();
    act(() => run.onState({ ...HELD, estimate: { days: 11, able: 25 } } as ScheduleState));
    expect((await screen.findByTestId('v2-bring-in-held-estimate')).textContent).toBe(h.queue.estimate.replace('{days}', '11'));
    expect(screen.getByTestId('v2-bring-in-held').textContent!.match(/\d+/g)).toEqual(['11']);
  });

  it('money added to that balance after the request: no count, no queue, no "it moves by itself", and no way to move it sooner; Stop stays', async () => {
    const run = await bringIn();
    act(() => run.onState({ phase: 'waiting', waitSeconds: null, reason: 'hold', hold: view({ afterRequest: true }) }));
    const block = await screen.findByTestId('v2-bring-in-held');
    expect(block.textContent).toContain(h.line.afterRequest);
    expect(block.textContent).not.toContain(h.move.waiting);
    for (const id of ['v2-bring-in-held-line-more', 'v2-bring-in-held-line-take-back', 'v2-bring-in-held-queued', 'v2-bring-in-held-estimate']) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.getByTestId('v2-bring-in-held-stop')).toBeEnabled();
  });

  it('a wait that is not the hold (a deposit maturing, a crowd) keeps the generic line and offers no forced send', async () => {
    const run = await bringIn();
    act(() => run.onState({ phase: 'waiting', waitSeconds: 60, reason: 'deposit' }));
    expect(screen.queryByTestId('v2-bring-in-held')).toBeNull();
    expect(document.body.textContent).toContain(en.v2.partners.waiting);
  });
});
