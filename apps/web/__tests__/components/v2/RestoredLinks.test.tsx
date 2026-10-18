import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import UnclaimedLinks from '@/components/pay/v2/UnclaimedLinks';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { ClaimRefundView, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * verify10-2026-10-18: a link payment that came back from the 24 words alone (a partner balance paired on a second
 * browser, or after its storage was cleared) has no lock draft, so its lock state is unknown. Where a lock can have been
 * made (the SDK frame, the default), its free link is never offered: the row says why and keeps the take-back after
 * expiry. Only /app's own balance, which never locks a link, keeps "Copy the link again" for it.
 */

const FREE = 'styx-claim:' + 'F'.repeat(364);
const SHORT = 'https://styx.cash/r#' + 'q'.repeat(43);
const row = (o: Partial<ClaimRefundView> = {}): ClaimRefundView => ({ id: 'refund:aa', lamports: 2_500_000n, tExp: 10_000n, link: FREE, locked: null, lockUnknown: true, claimed: false, ...o });

function wallet(rows: ClaimRefundView[], over: Partial<StyxWalletView> = {}) {
  return {
    balance: vi.fn(), poolParams: vi.fn(), planPayment: vi.fn(), prepare: vi.fn(), send: vi.fn(), createRequest: vi.fn(), deposit: vi.fn(),
    on: vi.fn(() => () => {}),
    claimRefunds: () => rows,
    refundClaim: vi.fn(async () => ({ planId: 'r', attempts: 1, slot: 20_000n })),
    shortLink: vi.fn(async () => SHORT),
    ...over,
  } as unknown as StyxWalletView & { shortLink: ReturnType<typeof vi.fn>; refundClaim: ReturnType<typeof vi.fn> };
}
const withCore = (w: StyxWalletView, node: React.ReactNode) => render(<PayV2Context.Provider value={{ wallet: w, depositSigner: null } as PayV2Value}>{node}</PayV2Context.Provider>);

let written: string[];
beforeEach(() => {
  written = [];
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async (t: string) => void written.push(t)) }, configurable: true });
});
afterEach(() => vi.clearAllMocks());

describe('a restored link payment whose lock state is unknown', () => {
  it('by default (the frame): no copy of its free link, the reason said, the wait shown before expiry', async () => {
    const w = wallet([row()]);
    withCore(w, <UnclaimedLinks slot={1_000n} />);
    expect(screen.queryByTestId('v2-takeback-copy')).toBeNull();
    expect(screen.queryByTestId('v2-locked-copy')).toBeNull();
    expect(screen.getByTestId('v2-restored-note')).toHaveTextContent(en.xlock.frame.restoredNote);
    expect(document.body.textContent).not.toContain(FREE);
    expect(w.shortLink).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: en.v2.takeBack.button })).toBeNull();
  });

  it('by default, past its expiry: taken back here, and still never copied', async () => {
    const w = wallet([row()]);
    withCore(w, <UnclaimedLinks slot={20_000n} />);
    expect(screen.queryByTestId('v2-takeback-copy')).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.takeBack.button })));
    expect(w.refundClaim).toHaveBeenCalledWith('refund:aa');
    expect(written).toEqual([]);
  });

  it('a link this device made stays as it was: a free one copied, whatever the screen', async () => {
    const w = wallet([row({ lockUnknown: false })]);
    withCore(w, <UnclaimedLinks slot={1_000n} />);
    expect(screen.queryByTestId('v2-restored-note')).toBeNull();
    await act(async () => fireEvent.click(screen.getByTestId('v2-takeback-copy')));
    expect(w.shortLink).toHaveBeenCalledWith('claim', FREE);
    expect(written).toEqual([SHORT]);
  });

  it('/app (a balance that never locks a link): the restored free link is copied again as before', async () => {
    const w = wallet([row()]);
    withCore(w, <UnclaimedLinks slot={1_000n} neverLocked />);
    expect(screen.queryByTestId('v2-restored-note')).toBeNull();
    await act(async () => fireEvent.click(screen.getByTestId('v2-takeback-copy')));
    expect(written).toEqual([SHORT]);
  });

  it('the words: EN and FR, no em or en dash, under 160 characters', () => {
    for (const s of [en.xlock.frame.restoredNote, fr.xlock.frame.restoredNote]) {
      expect(typeof s).toBe('string');
      expect(s).not.toMatch(/[–—]/);
      expect(s.length).toBeLessThanOrEqual(160);
    }
  });
});

describe('who passes neverLocked', () => {
  it('only /app\'s own balance; the SDK frame keeps the default', async () => {
    const { readFileSync } = await import('node:fs');
    const app = readFileSync('components/pay/v2/AppV2.tsx', 'utf8');
    const frame = readFileSync('components/embed/EmbedFrame.tsx', 'utf8');
    expect(app).toMatch(/<UnclaimedLinks slot=\{slot\} neverLocked \/>/);
    expect(frame).toMatch(/<UnclaimedLinks slot=\{slot\} \/>/);
    expect(frame).not.toContain('neverLocked');
  });
});
