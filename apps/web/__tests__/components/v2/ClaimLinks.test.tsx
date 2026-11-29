import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';
import fr from '@/i18n/fr';
import ClaimBlock from '@/components/pay/v2/ClaimBlock';
import UnclaimedLinks from '@/components/pay/v2/UnclaimedLinks';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { ClaimRefundView, StyxWalletView } from '@/lib/pay-v2/core';
import { claimLinkFromHash, readClaimLink } from '@/lib/pay-v2/claimLink';

/**
 * Claim a link payment, and take back an unclaimed one (founder 2026-10-04): the payee's claim screen in Receive and
 * the payer's list under Advanced, both with the v2 switch on. WP10e point 63: a link is a bearer link (format 2, its
 * one-time key inside); the screen asks no wallet signer and says that a link is like cash and that the sender sees
 * when it is claimed.
 */

const SOL = 1_000_000_000n;

/** A link in the core's layout (claim.ts encodeClaimLink): 2 | v | psi 64 | r 64 | oRef 32 | tExp | key 32 | cm 32 | rho 32. */
function makeLink(v: bigint, tExp: bigint, format = 2): string {
  const b = new Uint8Array(273);
  const dv = new DataView(b.buffer);
  b[0] = format;
  dv.setBigUint64(1, v, true);
  dv.setBigUint64(1 + 8 + 64 + 64 + 32, tExp, true);
  b.fill(7, 1 + 8 + 64 + 64 + 32 + 8, 1 + 8 + 64 + 64 + 32 + 8 + 32);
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

const withCore = (value: PayV2Value, node: React.ReactNode) => render(<PayV2Context.Provider value={value}>{node}</PayV2Context.Provider>);
const c = en.v2.claim;
const tb = en.v2.takeBack;

afterEach(() => vi.clearAllMocks());

describe('recipient-encrypted envelopes', () => {
  const open = vi.hoisted(() => vi.fn());
  vi.mock('@/lib/privacy/shieldClient', () => ({ openRecipientClaimForIdentity: open }));
  const pool = () => ({ a: 0n, claimsOn: true, F: 650_000n, C_note: 100n * SOL + 650_000n,
    V_min: 2_250_000n, V_exit: 1_600_000n, doors: [1n, 5n, 10n, 20n, 50n, 100n].map(v => v * SOL) });
  const sealed = 'styx-sealed-claim:p01enc1:local-ciphertext-fixture';
  it('opens with the selected identity, then claims only on confirmation', async () => {
    const bearer = makeLink(3n * SOL + 650_000n, 9_000n);
    const claim = vi.fn(async () => ({ planId: 'c', attempts: 1, slot: 5n, credited: 3n * SOL }));
    open.mockResolvedValueOnce(bearer);
    withCore({ wallet: wallet({ claim, poolParams: pool }), depositSigner: null },
      <ClaimBlock slot={1n} v1Identity={async () => 'recipient'} initialLink={`https://example.test/claim#${sealed}`} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.openEnvelope })));
    expect(open).toHaveBeenCalledWith('recipient', sealed);
    expect(claim).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toContain(bearer);
    expect(screen.getByTestId('v2-claim-credit').textContent).toContain('3 SOL');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    expect(claim).toHaveBeenCalledWith(bearer);
    expect(window.location.href).not.toContain(bearer);
  });
  it('keeps the claim disabled when the selected identity cannot open the envelope', async () => {
    const claim = vi.fn();
    open.mockRejectedValueOnce(new Error());
    withCore({ wallet: wallet({ claim, poolParams: pool }), depositSigner: null },
      <ClaimBlock slot={1n} v1Identity={async () => 'another recipient'} initialLink={sealed} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.openEnvelope })));
    expect(screen.getByText(c.openError)).toBeTruthy();
    expect(screen.getByRole('button', { name: c.button })).toHaveProperty('disabled', true);
    expect(claim).not.toHaveBeenCalled();
  });
});

describe('privacy-2026-11 fix 10: the claim card says what reaches the balance', () => {
  const params = () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [] });

  it('the credit after the fee, then the done line with what the core credited', async () => {
    const claim = vi.fn(async () => ({ planId: 'c', attempts: 1, slot: 5n, credited: 249_350_000n }));
    withCore({ wallet: wallet({ claim, poolParams: vi.fn(params) }), depositSigner: null }, <ClaimBlock slot={1_000n} initialLink={makeLink(250_000_000n, 9_000n)} />);
    expect(screen.getByTestId('v2-claim-credit').textContent).toBe(c.credit.replace('{fee}', '0.00065').replace('{credit}', '0.24935'));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    expect(screen.getByTestId('v2-claim-done').textContent).toBe(c.done.replace('{amount}', '0.24935'));
  });

  it('a core that does not say what it credited: the done line uses the credit the pool config gives, never the link amount', async () => {
    const claim = vi.fn(async () => ({ planId: 'c', attempts: 1, slot: 5n }));
    withCore({ wallet: wallet({ claim, poolParams: vi.fn(params) }), depositSigner: null }, <ClaimBlock slot={1_000n} initialLink={makeLink(250_000_000n, 9_000n)} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    expect(screen.getByTestId('v2-claim-done').textContent).toBe(c.done.replace('{amount}', '0.24935'));
  });

  it('a link too small for its claim to keep anything: said, and it cannot be claimed (nothing asked of the core)', async () => {
    const claim = vi.fn();
    withCore({ wallet: wallet({ claim, poolParams: vi.fn(params) }), depositSigner: null }, <ClaimBlock slot={1_000n} initialLink={makeLink(2_500_000n, 9_000n)} />);
    expect(screen.getByTestId('v2-claim-too-small').textContent).toBe(c.tooSmall.replace('{fee}', '0.00065').replace('{min}', '0.00225'));
    expect(c.tooSmall).toContain('Nothing is claimed');
    expect(fr.v2.claim.tooSmall).toContain('Rien n’est réclamé');
    expect(screen.queryByTestId('v2-claim-credit')).toBeNull();
    expect(screen.queryByTestId('v2-claim-bearer')).toBeNull();
    const button = screen.getByRole('button', { name: c.button });
    expect(button).toBeDisabled();
    await act(async () => fireEvent.click(button));
    expect(claim).not.toHaveBeenCalled();
  });

  it('the core refusing a claim that would credit nothing is said in plain words', async () => {
    const claim = vi.fn(async () => {
      throw Object.assign(new Error('raw'), { code: 'link-credits-nothing' });
    });
    // no pool config read: the card cannot tell, the core refuses before any proof
    withCore({ wallet: wallet({ claim }), depositSigner: null }, <ClaimBlock slot={1_000n} initialLink={makeLink(2_500_000n, 9_000n)} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    await waitFor(() => expect(screen.getByText(c.failed.replace('{reason}', en.v2.errors.linkCreditsNothing))).toBeInTheDocument());
    expect(document.body.textContent).not.toContain('raw');
  });

  it('the new lines have no dash, in both locales', () => {
    for (const d of [en, fr])
      for (const x of [d.v2.claim.credit, d.v2.claim.tooSmall, d.v2.claimPage.credit, d.v2.claimPage.tooSmallTitle, d.v2.claimPage.tooSmallBody, d.v2.send.linkBelowMin, d.v2.errors.linkMinimum, d.v2.errors.linkCreditsNothing])
        expect(x).not.toMatch(/[—–]/);
  });
});

describe('reading a link', () => {
  it('reads the amount and the expiry, and no wallet (a bearer link); a format-1 link and anything else are not links', () => {
    const info = readClaimLink(makeLink(250_000_000n, 9_000n));
    expect(info).toMatchObject({ amount: 250_000_000n, tExp: 9_000n });
    expect(info && 'wallet' in info).toBe(false);
    expect(readClaimLink(makeLink(250_000_000n, 9_000n, 1))).toBeNull();
    expect(readClaimLink('styx-claim:abc')).toBeNull();
    expect(readClaimLink('7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU')).toBeNull();
    expect(claimLinkFromHash(`#claim=${encodeURIComponent(makeLink(1n, 2n))}`)).toBe(makeLink(1n, 2n));
    expect(claimLinkFromHash('#other')).toBeNull();
  });
});

describe('claim a link (the payee)', () => {
  it('shows the amount and the bearer warning, then claims with the link alone (no wallet signer)', async () => {
    const claim = vi.fn(async () => ({ planId: 'c', attempts: 1, slot: 5n }));
    withCore({ wallet: wallet({ claim }), depositSigner: null }, <ClaimBlock slot={1_000n} />);
    const link = makeLink(250_000_000n, 9_000n);
    fireEvent.change(screen.getByLabelText(c.label), { target: { value: link } });
    expect(screen.getByTestId('v2-claim-amount').textContent).toBe(c.amount.replace('{amount}', '0.25'));
    expect(screen.getByTestId('v2-claim-bearer').textContent).toBe(c.bearer);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    expect(claim).toHaveBeenCalledWith(link);
    expect(screen.getByTestId('v2-claim-done').textContent).toBe(c.done.replace('{amount}', '0.25'));
  });

  it('the bearer warning says, in both locales, that a link is like cash and that the sender sees when it is claimed', () => {
    for (const dict of [en, fr]) expect(dict.v2.claim.bearer.length).toBeGreaterThan(40);
    expect(en.v2.claim.bearer).toMatch(/cash/);
    expect(en.v2.claim.bearer).toMatch(/sender can see when/);
    expect(fr.v2.claim.bearer).toMatch(/argent liquide/);
    expect(fr.v2.claim.bearer).toMatch(/voit quand/);
    expect(en.v2.send.linkWarn).toMatch(/like cash/);
    expect(en.v2.send.linkWarn).toMatch(/see when it is claimed/);
    expect(fr.v2.send.linkWarn).toMatch(/argent liquide/);
    expect(fr.v2.send.linkWarn).toMatch(/verrez quand il est réclamé/);
  });

  it('an expired link: says it can no longer be claimed and that the payer can take it back', () => {
    withCore({ wallet: wallet({ claim: vi.fn() }), depositSigner: null }, <ClaimBlock slot={9_001n} initialLink={makeLink(SOL, 9_000n)} />);
    expect(screen.getByTestId('v2-claim-expired').textContent).toBe(c.expired);
    expect(screen.getByRole('button', { name: c.button })).toBeDisabled();
  });

  // w1fix-2026-10-17: a relayer still catching up with the pool kept nothing; the core claims again by itself
  it('a relayer catching up: a plain waiting line while the core tries again; its end said in plain words (EN and FR)', async () => {
    const listeners: ((e: { kind: string }) => void)[] = [];
    let fail!: (e: unknown) => void;
    const claim = vi.fn(() => new Promise<never>((_ok, no) => { fail = no; }));
    const w = wallet({ claim, on: vi.fn((l: (e: { kind: string }) => void) => { listeners.push(l); return () => {}; }) as never });
    withCore({ wallet: w, depositSigner: null }, <ClaimBlock slot={1n} initialLink={makeLink(SOL, 9_000n)} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    expect(screen.queryByTestId('v2-claim-catching-up')).toBeNull();
    await act(async () => { for (const l of listeners) l({ kind: 'relayerCatchingUp' }); });
    expect(screen.getByTestId('v2-claim-catching-up').textContent).toBe(c.catchingUp);
    await act(async () => fail(Object.assign(new Error('the relayer is still catching up with the pool: nothing was sent'), { code: 'catching-up' })));
    expect(screen.queryByTestId('v2-claim-catching-up')).toBeNull();
    expect(screen.getByText(c.failed.replace('{reason}', en.v2.errors.catchingUp))).toBeInTheDocument();
    expect(fr.v2.claim.catchingUp).toMatch(/^En attente du relayeur/);
    expect(fr.v2.errors.catchingUp).toMatch(/^le relayeur rattrape encore le pool/);
  });

  // verify9b (V15): the wallet's "catching up" of another payment (a send on the same page) is not this card's
  it('no claim running: a "catching up" of the wallet shows no waiting line on the claim card', async () => {
    const listeners: ((e: { kind: string }) => void)[] = [];
    const w = wallet({ claim: vi.fn(), on: vi.fn((l: (e: { kind: string }) => void) => { listeners.push(l); return () => {}; }) as never });
    withCore({ wallet: w, depositSigner: null }, <ClaimBlock slot={1n} initialLink={makeLink(SOL, 9_000n)} />);
    await act(async () => { for (const l of listeners) l({ kind: 'relayerCatchingUp' }); });
    expect(listeners.length).toBeGreaterThan(0);
    expect(screen.queryByTestId('v2-claim-catching-up')).toBeNull();
    expect(screen.getByRole('button', { name: c.button })).toBeEnabled();
  });

  it('the core refusing a changed link (claim-link) is said in plain words, never the raw message', async () => {
    const claim = vi.fn(async () => {
      throw Object.assign(new Error('this link does not open the note it names: it was changed'), { code: 'claim-link' });
    });
    withCore({ wallet: wallet({ claim }), depositSigner: null }, <ClaimBlock slot={1n} initialLink={makeLink(SOL, 9_000n)} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    expect(screen.getByText(c.failed.replace('{reason}', en.v2.errors.claimKey))).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('does not open the note');
  });

  it('not a link: one line; the core without claim: one line', () => {
    withCore({ wallet: wallet(), depositSigner: null }, <ClaimBlock slot={1n} />);
    expect(screen.getByText(c.notConnected)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(c.label), { target: { value: 'hello' } });
    expect(screen.getByRole('alert').textContent).toBe(c.invalid);
  });
});

describe('take back an unclaimed link (the payer)', () => {
  const list: ClaimRefundView[] = [
    { id: 'old', lamports: 300_000_000n, tExp: 900n, link: makeLink(300_000_000n, 900n), claimed: false },
    { id: 'new', lamports: SOL, tExp: 10_000n, link: null, claimed: false },
    { id: 'gone', lamports: SOL, tExp: 500n, link: makeLink(SOL, 500n), claimed: true },
  ];

  it('lists the unclaimed ones; Take back only once expired, through the take-back', async () => {
    const refundClaim = vi.fn(async () => ({ planId: 'r', attempts: 1, slot: 7n }));
    withCore({ wallet: wallet({ claimRefunds: () => list, refundClaim }), depositSigner: null }, <UnclaimedLinks slot={1_000n} />);
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain(tb.row.replace('{amount}', '0.3'));
    // the payer can copy its own bearer link again; a link this device did not make has no copy
    expect(screen.getAllByTestId('v2-takeback-copy')).toHaveLength(1);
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
    const one: ClaimRefundView[] = [{ id: 'a', lamports: SOL, tExp: 10n, link: null, claimed: false }];
    const { unmount } = withCore({ wallet: wallet({ claimRefunds: () => one, refundClaim: vi.fn() }), depositSigner: null }, <UnclaimedLinks slot={1n} />);
    expect(screen.getByTestId('v2-unclaimed-count').textContent).toBe('1');
    // the count reads apart from the title even where the badge style is not loaded (the SDK frame, 2026-10-17)
    expect(screen.getByTestId('v2-unclaimed-count').parentElement!.textContent).toBe('Unclaimed links 1');
    unmount();
    withCore({ wallet: wallet({ claimRefunds: () => [], refundClaim: vi.fn() }), depositSigner: null }, <UnclaimedLinks slot={1n} />);
    expect(screen.queryByTestId('v2-unclaimed-count')).toBeNull();
    expect(screen.queryByRole('listitem')).toBeNull();
  });
});

describe('WP10e point 63: a bearer link needs no self-link step', () => {
  it('claims at the first click with the link alone; no dialog', async () => {
    const claim = vi.fn(async () => ({ planId: 'c', attempts: 1, slot: 5n }));
    const link = makeLink(250_000_000n, 9_000n);
    withCore({ wallet: wallet({ claim }), depositSigner: null }, <ClaimBlock slot={1_000n} initialLink={link} />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: c.button })));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenLastCalledWith(link);
    expect(screen.getByTestId('v2-claim-done')).toBeInTheDocument();
  });
});
