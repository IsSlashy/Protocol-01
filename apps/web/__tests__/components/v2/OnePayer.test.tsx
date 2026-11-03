import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import RequestBlock from '@/components/pay/v2/RequestBlock';
import { PayV2Context } from '@/lib/pay-v2/wire';
import type { StyxWalletView } from '@/lib/pay-v2/core';

/**
 * privacy-2026-11 fix 3: a payment request is single-payer by design (every payment to one request shares its pads and
 * its secret: protocol review 2.4, wallet review on two devices), and nothing told the user. One short line where the
 * link is made and shared.
 */

const SOL = 1_000_000_000n;
const r = en.v2.request;

function wallet() {
  return {
    balance: () => ({
      totalLamports: 0n, v1: { notes: [], lamports: 0n }, v2: { ready: 0n, maturing: [], lamports: 0n },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    }),
    poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [SOL] }),
    planPayment: vi.fn(),
    prepare: vi.fn(),
    send: vi.fn(),
    createRequest: vi.fn(async () => ({ id: 'r1', text: 'REQ-TEXT' })),
    deposit: vi.fn(),
    on: () => () => {},
  } as unknown as StyxWalletView;
}

describe('privacy-2026-11 fix 3: one request, one payer', () => {
  it('the line shows with the link, and not before it', async () => {
    render(
      <PayV2Context.Provider value={{ wallet: wallet(), depositSigner: null }}>
        <RequestBlock />
      </PayV2Context.Provider>,
    );
    expect(screen.queryByTestId('v2-request-one-payer')).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: r.button })));
    expect(await screen.findByTestId('v2-request-link')).toBeTruthy();
    expect(screen.getByTestId('v2-request-one-payer').textContent).toBe('One link per payer: payments to the same link can be tied to each other.');
  });

  it('English and French: one short sentence, no dash, no promise beyond what the code does', () => {
    for (const x of [en.v2.request.onePayer, fr.v2.request.onePayer]) {
      expect(x.split(/[.!?](\s|$)/).filter((p) => p && p.trim()).length).toBe(1);
      expect(x.length).toBeLessThan(100);
      expect(x).not.toMatch(/[–—]/);
    }
    expect(fr.v2.request.onePayer).toBe('Un lien par payeur : les paiements faits au même lien peuvent être reliés entre eux.');
  });
});
