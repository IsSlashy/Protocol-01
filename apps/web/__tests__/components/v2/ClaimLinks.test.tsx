import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PublicKey } from '@solana/web3.js';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import ClaimBlock from '@/components/pay/v2/ClaimBlock';
import UnclaimedLinks from '@/components/pay/v2/UnclaimedLinks';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { ClaimRefundView, ClaimSignerView, StyxWalletView } from '@/lib/pay-v2/core';
import { claimLinkFromHash, readClaimLink } from '@/lib/pay-v2/claimLink';

/**
 * Claim a link payment, and take back an unclaimed one (founder 2026-10-04): the payee's claim screen in Receive and
 * the payer's list under Advanced, both with the v2 switch on.
 */

// The real keys: the global setup stubs PublicKey, and a link's bound wallet is decoded from its 32 bytes.
vi.unmock('@solana/web3.js');

const PAYEE = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
const OTHER = '11111111111111111111111111111111';
const SOL = 1_000_000_000n;

/** A link in the core's layout (claim.ts encodeClaimLink): 1 | v | psi 64 | r 64 | oRef 32 | tExp | pkB 32 | cm 32 | rho 32. */
function makeLink(v: bigint, tExp: bigint, payee = PAYEE): string {
  const b = new Uint8Array(273);
  const dv = new DataView(b.buffer);
  b[0] = 1;
  dv.setBigUint64(1, v, true);
  dv.setBigUint64(1 + 8 + 64 + 64 + 32, tExp, true);
  b.set(new PublicKey(payee).toBytes(), 1 + 8 + 64 + 64 + 32 + 8);
  return `styx-claim:${Buffer.from(b).toString('base64url')}`;
}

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
    ...over,
  } as unknown as StyxWalletView;
}

const signer = (publicKey = PAYEE): ClaimSignerView => ({ publicKey, signMessage: vi.fn(async () => new Uint8Array(64)) });
const withCore = (value: PayV2Value, node: React.ReactNode) => render(<PayV2Context.Provider value={value}>{node}</PayV2Context.Provider>);
const c = en.v2.claim;
const tb = en.v2.takeBack;

afterEach(() => vi.clearAllMocks());

describe('reading a link', () => {
  it('reads the amount, the expiry and the bound wallet; anything else is not a link', () => {
    const info = readClaimLink(makeLink(250_000_000n, 9_000n));
    expect(info).toMatchObject({ amount: 250_000_000n, tExp: 9_000n, wallet: PAYEE });
    expect(readClaimLink('styx-claim:abc')).toBeNull();
    expect(readClaimLink(PAYEE)).toBeNull();
    expect(claimLinkFromHash(`#claim=${encodeURIComponent(makeLink(1n, 2n))}`)).toBe(makeLink(1n, 2n));
    expect(claimLinkFromHash('#other')).toBeNull();
  });
});

describe('claim a link (the payee)', () => {
  it('shows the amount and the bound wallet, then claims with the connected wallet', async () => {
    const claim = vi.fn(async () => ({ planId: 'c', attempts: 1, slot: 5n }));
    const s = signer();
    withCore({ wallet: wallet({ claim }), depositSigner: null }, <ClaimBlock signer={s} slot={1_000n} />);
    const link = makeLink(250_000_000n, 9_000n);
    fireEvent.change(screen.getByLabelText(c.label), { target: { value: link } });
    expect(screen.getByTestId('v2-claim-amount').textContent).toBe(c.amount.replace('{amount}', '0.25').replace('{wallet}', '7gWp…6QmU'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    expect(claim).toHaveBeenCalledWith(link, s);
    expect(screen.getByTestId('v2-claim-done').textContent).toBe(c.done.replace('{amount}', '0.25'));
  });

  it('another wallet connected: says which wallet to connect, and claims nothing', () => {
    const claim = vi.fn();
    withCore({ wallet: wallet({ claim }), depositSigner: null }, <ClaimBlock signer={signer(OTHER)} slot={1_000n} initialLink={makeLink(SOL, 9_000n)} />);
    expect(screen.getByTestId('v2-claim-wrong').textContent).toBe(c.wrongWallet.replace('{wallet}', '7gWp…6QmU'));
    expect(screen.getByRole('button', { name: c.button })).toBeDisabled();
    expect(claim).not.toHaveBeenCalled();
  });

  it('an expired link: says it can no longer be claimed and that the payer can take it back', () => {
    withCore({ wallet: wallet({ claim: vi.fn() }), depositSigner: null }, <ClaimBlock signer={signer()} slot={9_001n} initialLink={makeLink(SOL, 9_000n)} />);
    expect(screen.getByTestId('v2-claim-expired').textContent).toBe(c.expired);
    expect(screen.getByRole('button', { name: c.button })).toBeDisabled();
  });

  it('the core refusing the key (claim-key) is said in the same plain words, never the raw message', async () => {
    const claim = vi.fn(async () => {
      throw Object.assign(new Error('this link is bound to another key'), { code: 'claim-key' });
    });
    withCore({ wallet: wallet({ claim }), depositSigner: null }, <ClaimBlock signer={signer()} slot={1n} initialLink={makeLink(SOL, 9_000n)} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    expect(screen.getByText(c.failed.replace('{reason}', en.v2.errors.claimKey))).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('bound to another key');
  });

  it('not a link: one line; the core without claim: one line', () => {
    withCore({ wallet: wallet(), depositSigner: null }, <ClaimBlock signer={signer()} slot={1n} />);
    expect(screen.getByText(c.notConnected)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(c.label), { target: { value: 'hello' } });
    expect(screen.getByRole('alert').textContent).toBe(c.invalid);
  });
});

describe('take back an unclaimed link (the payer)', () => {
  const list: ClaimRefundView[] = [
    { id: 'old', lamports: 300_000_000n, tExp: 900n, wallet: PAYEE, claimed: false },
    { id: 'new', lamports: SOL, tExp: 10_000n, wallet: PAYEE, claimed: false },
    { id: 'gone', lamports: SOL, tExp: 500n, wallet: PAYEE, claimed: true },
  ];

  it('lists the unclaimed ones; Take back only once expired, through the take-back', async () => {
    const refundClaim = vi.fn(async () => ({ planId: 'r', attempts: 1, slot: 7n }));
    withCore({ wallet: wallet({ claimRefunds: () => list, refundClaim }), depositSigner: null }, <UnclaimedLinks slot={1_000n} />);
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain(tb.row.replace('{amount}', '0.3').replace('{wallet}', '7gWp…6QmU'));
    expect(screen.getAllByRole('button', { name: tb.button })).toHaveLength(1);
    expect(rows[1].textContent).toContain(tb.waiting.replace('{wait}', '60 min'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: tb.button })));
    expect(refundClaim).toHaveBeenCalledWith('old');
    await waitFor(() => expect(screen.getByText(tb.done)).toBeInTheDocument());
  });

  it('not wired by the integration yet, or none open: nothing at all is drawn', () => {
    const { container, unmount } = withCore({ wallet: wallet(), depositSigner: null }, <UnclaimedLinks slot={1n} />);
    expect(container.innerHTML).toBe('');
    unmount();
    const none = withCore({ wallet: wallet({ claimRefunds: () => [], refundClaim: vi.fn() }), depositSigner: null }, <UnclaimedLinks slot={1n} />);
    expect(none.container.innerHTML).toBe('');
  });
});

describe('the words', () => {
  it('one short line each, in both locales, never v1 or v2', () => {
    for (const dict of [en, fr]) {
      for (const block of [dict.v2.claim, dict.v2.takeBack]) {
        for (const [k, s] of Object.entries(block)) {
          expect(s.length, k).toBeLessThanOrEqual(160);
          expect(s, k).not.toMatch(/\n|\bv[12]\b|unlinkab|untraceab|impossible|anonym/i);
        }
      }
    }
    expect(fr.v2.claim.title).toBe('Réclamer un lien');
    expect(fr.v2.takeBack.button).toBe('Reprendre');
  });
});

describe('the Unclaimed links row', () => {
  it('carries a count badge when some are open, and none at zero', () => {
    const one: ClaimRefundView[] = [{ id: 'a', lamports: SOL, tExp: 10n, wallet: PAYEE, claimed: false }];
    const { unmount } = withCore({ wallet: wallet({ claimRefunds: () => one, refundClaim: vi.fn() }), depositSigner: null }, <UnclaimedLinks slot={1n} />);
    expect(screen.getByTestId('v2-unclaimed-count').textContent).toBe('1');
    unmount();
    withCore({ wallet: wallet({ claimRefunds: () => [], refundClaim: vi.fn() }), depositSigner: null }, <UnclaimedLinks slot={1n} />);
    expect(screen.queryByTestId('v2-unclaimed-count')).toBeNull();
    expect(screen.queryByRole('listitem')).toBeNull();
  });
});

describe('WP10d point 54: a link bound to one of the user deposit wallets or their funders', () => {
  it('the core flags the self-link: a plain dialog; cancel claims nothing; continue claims with the confirmation', async () => {
    const claim = vi.fn(async (_l: string, _s: ClaimSignerView, o?: { confirmSelfLink?: boolean }) => {
      if (!o?.confirmSelfLink) throw Object.assign(new Error('self'), { code: 'self-link' });
      return { planId: 'c', attempts: 1, slot: 5n };
    });
    const s = signer();
    const link = makeLink(250_000_000n, 9_000n);
    withCore({ wallet: wallet({ claim }), depositSigner: null }, <ClaimBlock signer={s} slot={1_000n} initialLink={link} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    const dlg = screen.getByRole('alertdialog');
    expect(dlg.textContent).toContain(en.v2.links.selfClaim.replace('{address}', PAYEE));
    fireEvent.click(screen.getByRole('button', { name: en.v2.links.selfCancel }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByTestId('v2-claim-done')).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: en.v2.links.selfConfirm })));
    expect(claim).toHaveBeenLastCalledWith(link, s, { confirmSelfLink: true });
    expect(screen.getByTestId('v2-claim-done')).toBeInTheDocument();
  });
});
