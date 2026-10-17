import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { deriveKeys, msFromWords, partnerBalanceWords, wordsOf } from '@protocol-01/pool-core/keys';
import { PayV2Context } from '@/lib/pay-v2/wire';
import { integratorById } from '@/lib/embed/integrators';

/**
 * sdkv2-2026-10-17, founder pick "a styx.cash tab, once": the light tab /embed/pair. Inside the user's open balance it
 * posts the partner balance's words (derived, never this balance's own) to the frame that opened it, addressed to
 * styx.cash's origin alone; pays the request the frame asks for; closes itself when done.
 */

const NONCE = '0123456789abcdef0123456789abcdef';
const MAIN = wordsOf(new Uint8Array(32).fill(7));
const REQUEST = 'R'.repeat(311);
const ask = () => ({ integrator: integratorById('loofta')!, nonce: NONCE });
const balance = { backup: () => ({ wordsNoted: true, urgent: false }), confirm: async () => true, words: async () => [...MAIN], markWordsNoted: async () => {}, canRestore: () => false, restore: async () => {}, cannotOpen: false };
const sends: { initialTo?: string; initialAmount?: string }[] = [];
vi.mock('@/components/pay/v2/FreeAmountSend', () => ({
  default: (p: { initialTo?: string; initialAmount?: string; onSent?: (r: unknown) => void }) => {
    sends.push(p);
    return (
      <button type="button" data-testid="stand-in-send" onClick={() => p.onSent?.({ planId: 'x', attempts: 1, slot: 1n })}>
        send
      </button>
    );
  },
}));
vi.mock('@/lib/pay-v2/amount', async (orig) => ({ ...(await orig<object>()), requestAmount: () => 3_150_000n }));

function deliver(origin: string, source: unknown, data: unknown) {
  const e = new Event('message');
  Object.defineProperties(e, { origin: { value: origin }, source: { value: source }, data: { value: data } });
  act(() => {
    window.dispatchEvent(e);
  });
}

let opener: { postMessage: ReturnType<typeof vi.fn>; closed: boolean };
const show = async () => {
  const { PairBridge } = await import('@/components/embed/PairPage');
  return render(
    <PayV2Context.Provider value={{ wallet: null, depositSigner: null, privateBalance: balance }}>
      <PairBridge ask={ask()} opener={opener as unknown as Window} />
    </PayV2Context.Provider>,
  );
};

beforeEach(() => {
  opener = { postMessage: vi.fn(), closed: false };
  sends.length = 0;
});
afterEach(() => vi.restoreAllMocks());

describe('the light pairing tab', () => {
  it('posts the partner words alone, to styx.cash origin alone; pays the request asked; closes itself', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    await show();
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    const [msg, target] = opener.postMessage.mock.calls[0];
    expect(target).toBe(window.location.origin);
    expect(msg).toEqual({ type: 'styx:pair', v: 1, integrator: 'loofta', nonce: NONCE, words: partnerBalanceWords(MAIN, 'loofta') });
    expect(JSON.stringify(msg)).not.toContain(MAIN.join(' '));
    // what crosses opens the partner balance and nothing else: not the main secret, none of the main balance's keys
    const crossed = msFromWords(msg.words);
    const main = msFromWords(MAIN);
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
    expect(hex(crossed)).not.toBe(hex(main));
    for (let i = 0; i + 8 <= 32; i++) expect(hex(crossed)).not.toContain(hex(main.subarray(i, i + 8)));
    const [km, kp] = [deriveKeys(main), deriveKeys(crossed)];
    for (const k of ['sk', 'bk', 'self'] as const) expect(hex(kp[k]), k).not.toBe(hex(km[k]));
    expect(JSON.stringify(msg)).not.toContain(hex(main));
    // a funding ask from the partner's origin, another window or another nonce: ignored
    deliver('https://pay.loofta.xyz', opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST });
    deliver(window.location.origin, {}, { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST });
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE.replace('0', '1'), request: REQUEST });
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: 'x' });
    expect(screen.queryByTestId('pair-fund')).toBeNull();
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: REQUEST });
    expect(screen.getByTestId('pair-fund')).toBeInTheDocument();
    expect(sends.at(-1)).toMatchObject({ initialTo: REQUEST, initialAmount: '0.00315' });
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('stand-in-send'));
    expect(screen.getByTestId('pair-done')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    vi.useRealTimers();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('nothing to pay: done and closed at once', async () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => {});
    await show();
    await waitFor(() => expect(opener.postMessage).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    deliver(window.location.origin, opener, { type: 'styx:fund', v: 1, nonce: NONCE, request: null });
    expect(screen.getByTestId('pair-done')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(1_600);
    });
    vi.useRealTimers();
    expect(close).toHaveBeenCalledTimes(1);
    expect(sends).toHaveLength(0);
  });

  it('opened by hand (no opener) or without an ask: refused, nothing sent', async () => {
    Object.defineProperty(window, 'opener', { value: null, configurable: true });
    window.history.replaceState(null, '', `/embed/pair#pair=loofta.${NONCE}`);
    vi.stubEnv('NEXT_PUBLIC_STYX_V2', '1');
    const { default: PairPage } = await import('@/components/embed/PairPage');
    render(<PairPage />);
    expect(screen.getByTestId('pair-refused')).toBeInTheDocument();
    expect(window.location.hash).toBe('');
    vi.unstubAllEnvs();
  });
});
