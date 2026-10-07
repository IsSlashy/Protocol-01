import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import ClaimBlock from '@/components/pay/v2/ClaimBlock';
import { PayV2Context } from '@/lib/pay-v2/wire';
import type { StyxWalletView } from '@/lib/pay-v2/core';

/**
 * A link opened within about one epoch of its payment (WP10e section E, devnet 2026-10-07: the holder's first two tries
 * were refused "the claim note has not landed yet: sync first", and the third, 4.5 min after the payment, landed).
 * Docs essentials 5a: the card says in plain words that the payment is still landing, syncs again and retries by
 * itself, and only after its retry window says it has still not landed. Never the bare "not landed yet".
 */

function makeLink(v: bigint, tExp: bigint): string {
  const b = new Uint8Array(273);
  const dv = new DataView(b.buffer);
  b[0] = 2;
  dv.setBigUint64(1, v, true);
  dv.setBigUint64(1 + 8 + 64 + 64 + 32, tExp, true);
  b.fill(7, 1 + 8 + 64 + 64 + 32 + 8, 1 + 8 + 64 + 64 + 32 + 8 + 32);
  return `styx-claim:${Buffer.from(b).toString('base64url')}`;
}

const unlanded = () => Object.assign(new Error('the claim note has not landed yet: sync first'), { code: 'claim-unlanded' });

function mount(claim: StyxWalletView['claim'], resync = vi.fn()) {
  const wallet = { on: vi.fn(() => () => {}), claim, resync } as unknown as StyxWalletView;
  render(
    <PayV2Context.Provider value={{ wallet, depositSigner: null }}>
      <ClaimBlock slot={1_000n} initialLink={makeLink(20_000_000n, 900_000n)} />
    </PayV2Context.Provider>,
  );
  return resync;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('a claim link whose payment is still landing (docs essentials 5a)', () => {
  it('says the payment is still landing, syncs again and claims by itself once it has landed', async () => {
    const claim = vi
      .fn()
      .mockRejectedValueOnce(unlanded())
      .mockRejectedValueOnce(unlanded())
      .mockResolvedValueOnce({ planId: 'c', attempts: 1, slot: 9n });
    const resync = mount(claim);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.claim.button })));
    expect(screen.getByTestId('v2-claim-landing').textContent).toBe(en.v2site.claim.landing);
    expect(document.body.textContent).not.toMatch(/not landed yet|has not landed/);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(1);

    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(claim).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('v2-claim-landing')).toBeInTheDocument();

    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(claim).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('v2-claim-done').textContent).toBe(en.v2.claim.done.replace('{amount}', '0.02'));
    expect(resync).toHaveBeenCalledTimes(2);
  });

  it('after its retry window, says plainly it has still not landed and that the link stays valid', async () => {
    const claim = vi.fn(async () => {
      throw unlanded();
    });
    mount(claim);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.claim.button })));
    await act(async () => vi.advanceTimersByTimeAsync(16 * 60_000));
    expect(screen.queryByTestId('v2-claim-landing')).toBeNull();
    expect(screen.getByText(en.v2site.claim.landingStill.replace('{minutes}', '15'))).toBeInTheDocument();
    expect(claim.mock.calls.length).toBeGreaterThan(40);
    // the button is back for a later try
    expect(screen.getByRole('button', { name: en.v2.claim.button })).not.toBeDisabled();
  });

  it('any other refusal is not retried', async () => {
    const claim = vi.fn(async () => {
      throw Object.assign(new Error('this link does not open the note it names: it was changed'), { code: 'claim-link' });
    });
    const resync = mount(claim);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.claim.button })));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(claim).toHaveBeenCalledTimes(1);
    expect(resync).not.toHaveBeenCalled();
    expect(screen.queryByTestId('v2-claim-landing')).toBeNull();
  });

  it('the words, in both locales', () => {
    expect(en.v2site.claim.landing).toMatch(/still landing/);
    expect(en.v2site.claim.landing).toMatch(/tries again by itself/);
    expect(fr.v2site.claim.landing).toMatch(/réessaie toute seule/);
    for (const d of [en, fr]) expect(d.v2site.claim.landingStill).toContain('{minutes}');
  });
});
