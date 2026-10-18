import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';
import UnclaimedLinks from '@/components/pay/v2/UnclaimedLinks';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { ClaimRefundView, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * xlock2-2026-10-18: the sender's unclaimed link payments, one of them locked to an X account. "Copy the link again"
 * gives the LOCKED link's short link only (never the free link, and nothing at all when it cannot be made now), and
 * "Cancel the lock" cancels it at the worker; once cancelled the row says so and offers neither.
 */

const LOCKED_TEXT = `styx-lock:${'L'.repeat(524)}`;
const LOCK_ID = new Uint8Array(16).fill(4);
const FREE = 'styx-claim:' + 'F'.repeat(364);
const SHORT = 'https://styx.cash/r#' + 'q'.repeat(43);
const fx = en.xlock.frame;

function wallet(over: Partial<StyxWalletView> = {}): StyxWalletView {
  return {
    balance: vi.fn(),
    poolParams: vi.fn(),
    planPayment: vi.fn(),
    prepare: vi.fn(),
    send: vi.fn(),
    createRequest: vi.fn(),
    deposit: vi.fn(),
    on: vi.fn(() => () => {}),
    refundClaim: vi.fn(),
    ...over,
  } as unknown as StyxWalletView;
}
const withCore = (value: PayV2Value, node: React.ReactNode) => render(<PayV2Context.Provider value={value}>{node}</PayV2Context.Provider>);
const rows = (cancelled = false): ClaimRefundView[] => [
  { id: 'free', lamports: 300_000_000n, tExp: 10_000n, link: FREE, claimed: false },
  { id: 'locked', lamports: 2_500_000n, tExp: 10_000n, link: null, locked: { text: LOCKED_TEXT, lockId: LOCK_ID, cancelled }, claimed: false },
];

let written: string[];
beforeEach(() => {
  written = [];
  // no ClipboardItem here: the text itself is written once made (lib/pay-v2/shortLink.ts copyWhenReady)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async (t: string) => void written.push(t)) }, configurable: true });
});
afterEach(() => vi.clearAllMocks());

describe('a locked link payment among the unclaimed ones', () => {
  it('copied again: the locked text\'s short link, never the free link; the free row keeps its own copy', async () => {
    const shortLink = vi.fn(async () => SHORT);
    withCore({ wallet: wallet({ claimRefunds: () => rows(), shortLink }), depositSigner: null }, <UnclaimedLinks slot={1_000n} />);
    expect(screen.getAllByTestId('v2-takeback-copy')).toHaveLength(1);
    expect(screen.getByTestId('v2-locked-row').textContent).toContain(fx.lockedNote);
    await act(async () => fireEvent.click(screen.getByTestId('v2-locked-copy')));
    expect(shortLink).toHaveBeenCalledWith('claim', LOCKED_TEXT);
    expect(shortLink.mock.calls.some((c) => (c as unknown[])[1] === FREE)).toBe(false);
    expect(written).toEqual([SHORT]);
  });

  it('no short link now: said, and nothing at all is copied (no long link of either kind)', async () => {
    const shortLink = vi.fn(async () => null);
    withCore({ wallet: wallet({ claimRefunds: () => rows(), shortLink }), depositSigner: null }, <UnclaimedLinks slot={1_000n} />);
    await act(async () => fireEvent.click(screen.getByTestId('v2-locked-copy')));
    expect(await screen.findByTestId('v2-locked-note')).toHaveTextContent(fx.copyFailed);
    expect(written).toEqual([]);
  });

  it('Cancel the lock cancels it at the worker by its lock id; a refusal is said; once cancelled the row says so and offers neither copy nor cancel', async () => {
    let out = 'taken';
    const cancelXLock = vi.fn(async () => out);
    const shortLink = vi.fn(async () => SHORT);
    const r = withCore({ wallet: wallet({ claimRefunds: () => rows(), shortLink, cancelXLock: cancelXLock as never }), depositSigner: null }, <UnclaimedLinks slot={1_000n} />);
    await act(async () => fireEvent.click(screen.getByTestId('v2-lock-cancel')));
    expect(cancelXLock).toHaveBeenCalledWith(LOCK_ID);
    expect(await screen.findByTestId('v2-locked-note')).toHaveTextContent(fx.cancelFailed);
    out = 'deleted';
    await act(async () => fireEvent.click(screen.getByTestId('v2-lock-cancel')));
    await waitFor(() => expect(screen.queryByTestId('v2-locked-note')).toBeNull());
    r.unmount();
    withCore({ wallet: wallet({ claimRefunds: () => rows(true), shortLink, cancelXLock: cancelXLock as never }), depositSigner: null }, <UnclaimedLinks slot={1_000n} />);
    expect(screen.getByTestId('v2-lock-cancelled')).toHaveTextContent(fx.cancelled);
    expect(screen.queryByTestId('v2-locked-copy')).toBeNull();
    expect(screen.queryByTestId('v2-lock-cancel')).toBeNull();
  });
});
