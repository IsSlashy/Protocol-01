import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { partnerBalanceWords, wordsOf } from '@protocol-01/pool-core/keys';
import { PayV2Context } from '@/lib/pay-v2/wire';
import { integratorById } from '@/lib/embed/integrators';
import PairCard from '@/components/pay/v2/PairCard';

/**
 * sdkv2-2026-10-17: /app#pair=<id>.<nonce>. On "Allow" the partner balance's words, derived from this balance's own,
 * go to the frame that opened the tab, addressed to styx.cash's origin alone; this balance's words never leave.
 */

const NONCE = '0123456789abcdef0123456789abcdef';
const MAIN = wordsOf(new Uint8Array(32).fill(7));
const ask = () => ({ integrator: integratorById('loofta')!, nonce: NONCE });
const balance = { backup: () => ({ wordsNoted: true, urgent: false }), confirm: async () => true, words: async () => [...MAIN], markWordsNoted: async () => {}, canRestore: () => false, restore: async () => {}, cannotOpen: false };

function deliver(origin: string, source: unknown, data: unknown) {
  const e = new Event('message');
  Object.defineProperties(e, { origin: { value: origin }, source: { value: source }, data: { value: data } });
  act(() => {
    window.dispatchEvent(e);
  });
}

const show = () =>
  render(
    <PayV2Context.Provider value={{ wallet: null, depositSigner: null, privateBalance: balance }}>
      <PairCard ask={ask()} />
    </PayV2Context.Provider>,
  );

let opener: { postMessage: ReturnType<typeof vi.fn>; closed: boolean };
beforeEach(() => {
  opener = { postMessage: vi.fn(), closed: false };
  Object.defineProperty(window, 'opener', { value: opener, configurable: true });
});
afterEach(() => Object.defineProperty(window, 'opener', { value: null, configurable: true }));

describe('/app pairs a partner frame', () => {
  it('Allow posts the partner words alone, to styx.cash origin alone; "paired" from the frame says done', async () => {
    show();
    fireEvent.click(screen.getByTestId('v2-pair-allow'));
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    const [msg, target] = opener.postMessage.mock.calls[0];
    expect(target).toBe(window.location.origin);
    expect(msg).toEqual({ type: 'styx:pair', v: 1, integrator: 'loofta', nonce: NONCE, words: partnerBalanceWords(MAIN, 'loofta') });
    expect(JSON.stringify(msg)).not.toContain(MAIN.join(' '));
    deliver('https://pay.loofta.xyz', opener, { type: 'styx:paired', v: 1, nonce: NONCE });
    expect(screen.queryByTestId('v2-pair-done')).toBeNull();
    deliver(window.location.origin, opener, { type: 'styx:paired', v: 1, nonce: NONCE });
    expect(screen.getByTestId('v2-pair-done')).toBeInTheDocument();
  });

  it('no opener (opened by hand): nothing to answer, nothing sent', () => {
    Object.defineProperty(window, 'opener', { value: null, configurable: true });
    show();
    expect(screen.queryByTestId('v2-pair-allow')).toBeNull();
  });
});
