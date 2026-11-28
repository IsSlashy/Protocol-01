import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Connection, PublicKey } from '@solana/web3.js';
import { HOLD_COUNT_MAX, HOLD_FORCE_ACK, OWN_EXIT_CAP_MAX_SECONDS } from '@protocol-01/pool-core';
import en from '@/i18n/en';
import AppV2 from '@/components/pay/v2/AppV2';
import AddMoney from '@/components/pay/v2/AddMoney';
import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import ForceSendDialog from '@/components/pay/v2/ForceSendDialog';
import HoldLine, { BalanceHold } from '@/components/pay/v2/HoldLine';
import { FORCE_REASON } from '@/lib/pay-v2/hold';
import { PayV2Context, type PayV2Value } from '@/lib/pay-v2/wire';
import type { DepositSigner, GuardVerdict, HoldView, PaymentPlan, StyxWalletView } from '@/lib/pay-v2/core';

/**
 * The web screens of the hold on money just added (founder D39 and D42 to D57): "Add money" first, the hold line
 * ("held" by default, the count only in its unfolded detail: D54), the own withdrawal under the same hold (D50) and
 * its line once past the hold, and what none of them may show or send. Part 6 (D63, D64, founder 2026-11-28): a held
 * payment is queued with one click, no dialog, with an arrival estimate; only the user's own money is taken back
 * sooner, from inside the unfolded detail, behind the dialog.
 */

vi.mock('@/lib/privacy/shieldClient', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadEncryptedNotes: async () => [],
  knownSpentNoteKeys: async () => ({ keys: new Set<string>(), staleWorker: false, lostSession: false }),
  resolveSpentNotes: async () => ({ spent: [] }),
  scanPool: async () => ({ notes: [], shieldedBalance: 0, poolSizes: [], complete: true }),
  scanPoolLocal: async () => ({ kind: 'poolScanLocal', notes: [], skipped: 0 }),
  loadPayouts: async () => [],
}));
vi.mock('@/lib/pay/handoffs', () => ({
  HANDOFFS_CHANGED_EVENT: 'p01:handoffs-changed',
  handoffKeys: async () => ({ keys: new Set<string>(), staleWorker: false, lostSession: false }),
  recordHandoff: async () => undefined,
  forgetHandoff: async () => undefined,
}));

const h = en.hold;
const s = en.v2.send;
const SOL = 1_000_000_000n;
const ADDRESS = '7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU';
// an open Styx request (it names no amount): a payment to someone else
const OPEN = (() => {
  const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
  raw.fill(0, 217, 225);
  return Buffer.from(raw).toString('base64url');
})();

const view = (o: Partial<HoldView> = {}): HoldView => ({ state: 'held', others: 7, of: 40, held: 1, afterRequest: false, ...o });
const READY = view({ state: 'ready', others: 40, held: 0 });
const guard = (o: Partial<GuardVerdict> = {}): GuardVerdict => ({ verdict: 'hold', crowd: 3, threshold: 20, reasons: [], waitSeconds: null, youngNote: false, ...o });
const SENDS: GuardVerdict = { verdict: 'send', crowd: 41, threshold: 20, reasons: [], waitSeconds: 0, youngNote: false, hold: READY };

function fakeWallet(o: { guards?: GuardVerdict[]; ready?: bigint; money?: HoldView | null } = {}) {
  const listeners = new Set<(e: { kind: string }) => void>();
  const guards = [...(o.guards ?? [SENDS])];
  let n = 0;
  const ready = o.ready ?? 2n * SOL;
  const w = {
    balance: vi.fn(() => ({
      totalLamports: ready,
      v1: { notes: [], lamports: 0n },
      v2: { ready, maturing: [], lamports: ready },
      backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    })),
    poolParams: vi.fn(() => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [SOL, 500_000_000n, 100_000_000n, 10_000_000n, 5_000_000n] })),
    planPayment: vi.fn((p: { to: PaymentPlan['to']; amountLamports: bigint }) => {
      const g = guards.length > 1 ? guards.shift()! : guards[0];
      return { id: `pay:${++n}`, route: { route: 'v2' }, amount: p.amountLamports, to: p.to, guard: g, fee: 650_000n, abandonLamports: 0n } as PaymentPlan;
    }),
    prepare: vi.fn(async (plan: PaymentPlan, opt?: { forceHeld?: unknown }) => ({
      plan: opt?.forceHeld ? { ...plan, guard: { ...plan.guard, verdict: 'send' as const, forced: true, notice: true } } : plan,
      proofStartedAt: 1,
      cancel: vi.fn(),
    })),
    send: vi.fn(async () => ({ planId: 'pay', attempts: 1, slot: 4242n })),
    createRequest: vi.fn(),
    deposit: vi.fn(async () => 'sig'),
    planPaymentTopUp: vi.fn(() => [10_000_000n]),
    moneyHold: vi.fn(() => (o.money === undefined ? READY : (o.money as HoldView))),
    requestSeen: vi.fn(() => 1),
    withdraw: vi.fn(),
    on: vi.fn((l: (e: { kind: string }) => void) => (listeners.add(l), () => listeners.delete(l))),
    emit: (kind = 'noteReady') => [...listeners].forEach((l) => l({ kind })),
  };
  return w as unknown as StyxWalletView & typeof w;
}
const signer: DepositSigner = { address: ADDRESS, sendDeposit: vi.fn(async () => 'sig') };

function renderSend(wallet: StyxWalletView, to = OPEN, amount = '0.5', depositSigner: DepositSigner | null = null) {
  const r = render(
    <PayV2Context.Provider value={{ wallet, depositSigner }}>
      <FreeAmountSend />
    </PayV2Context.Provider>,
  );
  fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: amount } });
  fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: to } });
  return r;
}
const connection = { rpcEndpoint: 'https://fake.test', getBalance: async () => 0, getAccountInfo: async () => null, getMultipleAccountsInfo: async (k: unknown[]) => k.map(() => null) } as unknown as Connection;
const OWNER = { toBase58: () => ADDRESS, equals: () => false } as unknown as PublicKey;
function renderApp(value: PayV2Value) {
  return render(
    <PayV2Context.Provider value={value}>
      <AppV2 meta="meta-1" owner={OWNER} connection={connection} signOne={null} token="SOL" walletButton={<button>wallet</button>} />
    </PayV2Context.Provider>,
  );
}
const activeTab = () => document.querySelector('.styx-app-tab[data-active="true"]')!.textContent;
// D54: the line a screen shows by default carries no number; the count is one sentence of the unfolded detail
const HELD_LINE = h.line.held;
const COUNT_LINE = (n: number, of = 40) => h.line.count.replace('{n}', String(n)).replace('{of}', String(of));
/** every figure the page carries now: its text, and every attribute but class, style, id and the testing ids */
const figuresOf = (root: Element) => {
  const out: string[] = [...(root.textContent!.match(/\d+/g) ?? [])];
  for (const el of [root, ...root.querySelectorAll('*')])
    for (const a of el.attributes) if (!['class', 'style', 'id', 'data-testid', 'aria-controls', 'for'].includes(a.name)) out.push(...(a.value.match(/\d+/g) ?? []));
  return out;
};

/** D64: "Take it back now" sits inside the hold line's unfolded detail: unfold it if it is folded, then press it */
async function takeBack(scope?: HTMLElement) {
  const root = scope ?? (await screen.findByTestId('v2-money-hold'));
  if (!within(root).queryByTestId('v2-hold-line-take-back')) fireEvent.click(within(root).getByTestId('v2-hold-line-more'));
  fireEvent.click(within(root).getByTestId('v2-hold-line-take-back'));
}

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('the hold line', () => {
  it('D54, the default state: "held" and no number anywhere: not in the text, not in a folded element, not in an attribute, a title, an aria label or an id', () => {
    const { container } = render(<HoldLine view={view({ others: 17 })} />);
    const line = screen.getByTestId('v2-hold-line');
    expect(line.querySelector('p')!.textContent).toBe(HELD_LINE);
    // the whole page in its default state: the line and the button that unfolds, nothing else
    expect(container.textContent).toBe(`${HELD_LINE}${h.line.details}`);
    expect(container.textContent).not.toMatch(/\d/);
    // (the class names and the testing ids aside: the yellow box's opacity is "/40" in its Tailwind class, the ids start with "v2")
    expect(container.innerHTML.replace(/ (class|data-testid)="[^"]*"/g, '')).not.toMatch(/\d/);
    expect(figuresOf(container)).toEqual([]);
    // no element that keeps its content in the markup while closed, no hidden element, no title, no aria text
    expect(container.querySelector('details, [hidden], [aria-hidden], [title], [aria-label], [aria-description], [aria-valuenow], [aria-valuetext], progress, meter, [role="progressbar"], time')).toBeNull();
    expect(screen.queryByTestId('v2-hold-line-detail')).toBeNull();
    expect(screen.queryByTestId('v2-hold-line-count')).toBeNull();
    const more = screen.getByTestId('v2-hold-line-more');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(more.hasAttribute('aria-controls')).toBe(false);
    // the same markup whatever the count: a screenshot or a copy of the default page tells no count apart
    const pages = [0, 1, 17, 39, 40].map((others) => {
      const r = render(<HoldLine view={view({ others })} />);
      const html = r.container.innerHTML.replace(/id="[^"]*"/g, '').replace(/aria-controls="[^"]*"/g, '');
      r.unmount();
      return html;
    });
    expect(new Set(pages).size).toBe(1);
  });

  it('D54, unfolded: the count "N of at most 40" from the view, the warning not to share it right after it, then the notes; the count is in that one sentence and in no attribute', () => {
    const { container } = render(<HoldLine view={view({ others: 17 })} />);
    fireEvent.click(screen.getByTestId('v2-hold-line-more'));
    const more = screen.getByTestId('v2-hold-line-more');
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const detail = screen.getByTestId('v2-hold-line-detail');
    expect(more.getAttribute('aria-controls')).toBe(detail.id);
    const ps = [...detail.querySelectorAll('p')].map((p) => p.textContent);
    // the warning not to share stays next to the count: the very next sentence
    expect(ps).toEqual([COUNT_LINE(17), h.line.share, h.line.amountBalance, h.line.secret, h.line.notPeople]);
    expect(container.textContent!.match(/\d+/g)).toEqual(['17', '40']);
    // the default line did not change, and it is still the only live region
    expect(screen.getByTestId('v2-hold-line').querySelector('p')!.textContent).toBe(HELD_LINE);
    expect([...container.querySelectorAll('[role="status"]')].map((e) => e.textContent)).toEqual([HELD_LINE]);
    // no attribute of any element carries a figure (no data-n, no title, no aria value, no progress element)
    for (const el of container.querySelectorAll('*'))
      for (const a of el.attributes) if (!['class', 'id', 'aria-controls'].includes(a.name)) expect(`${a.name}=${a.value}`).not.toMatch(/17|40/);
    expect(container.querySelector('progress, meter, [role="progressbar"], time, [title], [aria-label]')).toBeNull();
    // folded again: the count leaves the page
    fireEvent.click(more);
    expect(screen.queryByTestId('v2-hold-line-detail')).toBeNull();
    expect(container.innerHTML.replace(/ (class|data-testid)="[^"]*"/g, '')).not.toMatch(/\d/);
  });

  it('D53 (wording): beside a payment the unfolded detail says the count is of wallets that could pay this amount', () => {
    render(<HoldLine view={view({ others: 3 })} payment />);
    expect(screen.getByTestId('v2-hold-line').textContent).not.toContain(h.line.amountPayment);
    fireEvent.click(screen.getByTestId('v2-hold-line-more'));
    const ps = [...screen.getByTestId('v2-hold-line-detail').querySelectorAll('p')].map((p) => p.textContent);
    expect(ps).toEqual([COUNT_LINE(3), h.line.share, h.line.amountPayment, h.line.secret, h.line.notPeople]);
  });

  it('the five states: nothing with no deposit in play, "held" while the deposit is on its way and while it is held (the count only unfolded), the request case with no count and no fold, nothing once ready; a hold that ended folds the detail', () => {
    const r = render(<HoldLine view={view({ state: 'ready', others: 40, held: 0 })} />);
    expect(r.container.textContent).toBe('');
    r.rerender(<HoldLine view={view({ others: 0 })} />);
    expect(screen.getByTestId('v2-hold-line').querySelector('p')!.textContent).toBe(HELD_LINE);
    expect(r.container.textContent).not.toMatch(/\d/);
    fireEvent.click(screen.getByTestId('v2-hold-line-more'));
    expect(screen.getByTestId('v2-hold-line-count').textContent).toBe(COUNT_LINE(0));
    r.rerender(<HoldLine view={view({ others: 23 })} />);
    expect(screen.getByTestId('v2-hold-line').querySelector('p')!.textContent).toBe(HELD_LINE);
    expect(screen.getByTestId('v2-hold-line-count').textContent).toBe(COUNT_LINE(23));
    r.rerender(<HoldLine view={view({ others: 23, afterRequest: true })} />);
    expect(screen.getByTestId('v2-hold-line').querySelector('p')!.textContent).toBe(h.line.afterRequest);
    expect(r.container.textContent).not.toMatch(/\d/);
    expect(screen.queryByTestId('v2-hold-line-more')).toBeNull();
    expect(screen.getByTestId('v2-hold-line').textContent).toContain(h.line.afterRequestWays);
    // ready after a hold: nothing, never the count frozen at the moment it ended
    r.rerender(<HoldLine view={view({ state: 'ready', others: 23, held: 0 })} />);
    expect(r.container.textContent).toBe('');
    // held again later (money added again): folded, no number, although the user had unfolded the earlier hold
    r.rerender(<HoldLine view={view({ others: 2 })} />);
    expect(r.container.textContent).toBe(`${HELD_LINE}${h.line.details}`);
    r.rerender(<HoldLine view={null} />);
    expect(r.container.textContent).toBe('');
  });

  it('under the private balance: read from the wallet (local), drawn again at the core\'s events only, no timer of its own', () => {
    vi.useFakeTimers();
    let money: HoldView = view({ others: 2 });
    const w = fakeWallet();
    w.moneyHold.mockImplementation(() => money);
    render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: null }}>
        <BalanceHold />
      </PayV2Context.Provider>,
    );
    expect(screen.getByTestId('v2-balance-hold').querySelector('p')!.textContent).toBe(HELD_LINE);
    expect(screen.getByTestId('v2-balance-hold').textContent).not.toMatch(/\d/);
    fireEvent.click(screen.getByTestId('v2-balance-hold-more'));
    expect(screen.getByTestId('v2-balance-hold-count').textContent).toBe(COUNT_LINE(2));
    const calls = w.moneyHold.mock.calls.length;
    act(() => void vi.advanceTimersByTime(600_000));
    expect(w.moneyHold.mock.calls.length).toBe(calls);
    money = view({ others: 3 });
    act(() => w.emit());
    expect(screen.getByTestId('v2-balance-hold-count').textContent).toBe(COUNT_LINE(3));
    money = READY;
    act(() => w.emit());
    expect(screen.queryByTestId('v2-balance-hold')).toBeNull();
  });

  it('a core with no hold, or a balance that is not open, shows no line and breaks nothing', () => {
    const w = fakeWallet();
    delete (w as Partial<typeof w>).moneyHold;
    const r = render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: null }}>
        <BalanceHold />
      </PayV2Context.Provider>,
    );
    expect(r.container.textContent).toBe('');
    const locked = fakeWallet();
    locked.moneyHold.mockImplementation(() => {
      throw new Error('locked');
    });
    r.rerender(
      <PayV2Context.Provider value={{ wallet: locked, depositSigner: null }}>
        <BalanceHold />
      </PayV2Context.Provider>,
    );
    expect(r.container.textContent).toBe('');
  });
});

describe('the take-back dialog (D39; D64: the user\'s own money only)', () => {
  it('says what the user gives up before anything else, shows the exact sentence, and takes nothing back until it is ticked', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(<ForceSendDialog kind="own" onConfirm={onConfirm} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    const text = dialog.textContent!;
    // the order on screen: the title, what is given up, what does not change, what the queue does, the sentence, the buttons
    const at = (x: string) => text.indexOf(x);
    expect(at(h.force.title)).toBe(0);
    expect(at(h.force.giveUpOwn)).toBeGreaterThan(0);
    expect(at(h.force.giveUpOwn)).toBeLessThan(at(h.force.keepOwn));
    expect(at(h.force.keepOwn)).toBeLessThan(at(h.force.waitOwn));
    expect(at(h.force.waitOwn)).toBeLessThan(at(HOLD_FORCE_ACK));
    expect(at(HOLD_FORCE_ACK)).toBeLessThan(text.lastIndexOf(h.force.confirm));
    expect(screen.getByTestId('v2-force-sentence').textContent).toBe(HOLD_FORCE_ACK);
    const tick = screen.getByTestId('v2-force-tick') as HTMLInputElement;
    const confirm = screen.getByTestId('v2-force-confirm') as HTMLButtonElement;
    expect(tick.checked).toBe(false);
    // copy review M6: the button is not greyed out; unticked it is aria-disabled, and a press sends nothing, says
    // "tick the box first" and moves to the box
    expect(confirm).toBeEnabled();
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByTestId('v2-force-tick-first')).toBeNull();
    fireEvent.click(confirm);
    expect(screen.getByTestId('v2-force-tick-first').textContent).toBe(h.force.tickFirst);
    expect(screen.getByTestId('v2-force-tick-first').getAttribute('role')).toBe('alert');
    expect(document.activeElement).toBe(tick);
    fireEvent.keyDown(dialog, { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(tick);
    expect(confirm.getAttribute('aria-disabled')).toBeNull();
    expect(screen.queryByTestId('v2-force-tick-first')).toBeNull();
    fireEvent.keyDown(dialog, { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith(HOLD_FORCE_ACK);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('no dark pattern either way: the two buttons have one style, the one that takes it back is not first and not the default; unticking takes it back; Escape and the other button close', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(<ForceSendDialog kind="own" onConfirm={onConfirm} onClose={onClose} />);
    const cancel = screen.getByTestId('v2-force-cancel');
    const confirm = screen.getByTestId('v2-force-confirm');
    expect(cancel.className).toBe(confirm.className);
    expect(cancel.className).not.toContain('btn-primary');
    expect(cancel.compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(confirm.getAttribute('type')).toBe('button');
    expect(document.activeElement).not.toBe(confirm);
    expect(screen.getByRole('dialog').querySelector('[autofocus]')).toBeNull();
    const tick = screen.getByTestId('v2-force-tick');
    fireEvent.click(tick);
    fireEvent.click(tick);
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
    // drawn the same ticked or not (the class never changes), stacked on a narrow screen
    expect(cancel.className).toBe(confirm.className);
    expect(cancel.parentElement!.className).toContain('flex-col');
    expect(cancel.parentElement!.className).toContain('sm:flex-row');
    fireEvent.click(cancel);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(cancel.textContent).toBe(h.force.cancelOwn);
  });

  it('copy review M7: the title takes the focus, Tab stays inside, Escape closes from anywhere, the focus goes back to what opened it; the dialog and the box are described', () => {
    const onClose = vi.fn();
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    const r = render(<ForceSendDialog kind="own" onConfirm={vi.fn()} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    const title = document.getElementById('p01-v2-force-title')!;
    expect(document.activeElement).toBe(title);
    expect(title.getAttribute('tabindex')).toBe('-1');
    expect(dialog.getAttribute('aria-labelledby')).toBe('p01-v2-force-title');
    expect(dialog.getAttribute('aria-describedby')).toBe('p01-v2-force-giveup');
    expect(document.getElementById('p01-v2-force-giveup')!.textContent).toBe(h.force.giveUpOwn);
    const tick = screen.getByTestId('v2-force-tick');
    const cancel = screen.getByTestId('v2-force-cancel');
    const confirm = screen.getByTestId('v2-force-confirm');
    // Tab from the title goes to the box; from the last button back to the box; Shift+Tab from the box to the last
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(tick);
    confirm.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(tick);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirm);
    // in between the browser's own order is left alone
    cancel.focus();
    const moved = fireEvent.keyDown(document, { key: 'Tab' });
    expect(moved).toBe(true);
    // Escape with the focus anywhere (here: outside the dialog's box)
    opener.focus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    // closing gives the focus back to what opened it
    tick.focus();
    r.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
    // an English page: the sentence needs no language mark; the box is described by the gloss of "this payment"
    render(<ForceSendDialog kind="own" onConfirm={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId('v2-force-sentence').getAttribute('lang')).toBeNull();
    expect(screen.getByTestId('v2-force-tick').getAttribute('aria-describedby')).toBe('p01-v2-force-gloss');
    expect(document.getElementById('p01-v2-force-gloss')!.textContent).toBe(h.force.sentenceGlossOwn);
  });

  it('the page behind is inert while the dialog is open: every element outside the dialog\'s own ancestors, at every level; what was inert before stays so; all given back at close, and the opener takes the focus', () => {
    function Page() {
      const [open, setOpen] = useState(false);
      return (
        <div data-testid="page">
          <header data-testid="p-header">
            <a href="#x">nav</a>
          </header>
          <aside data-testid="p-was-inert" inert>
            <button>old</button>
          </aside>
          <main data-testid="p-main">
            <section data-testid="p-other">
              <input aria-label="amount" />
            </section>
            <section data-testid="p-own">
              <button onClick={() => setOpen(true)} data-testid="opener">
                open
              </button>
              <p data-testid="p-sibling">beside the dialog</p>
              {open && <ForceSendDialog kind="own" onConfirm={() => setOpen(false)} onClose={() => setOpen(false)} />}
            </section>
          </main>
        </div>
      );
    }
    const outside = document.createElement('div');
    outside.setAttribute('data-testid', 'p-outside');
    document.body.appendChild(outside);
    render(<Page />);
    const inertNow = () => [...document.querySelectorAll('[inert]')].map((e) => e.getAttribute('data-testid')).sort();
    expect(inertNow()).toEqual(['p-was-inert']);
    const opener = screen.getByTestId('opener');
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByTestId('v2-force-dialog');
    // everything that is not the dialog or one of its ancestors: the opener and the text beside it, the other
    // section, the header, the element that was inert already, and what sits beside the page in the body
    expect(inertNow()).toEqual(['opener', 'p-header', 'p-other', 'p-outside', 'p-sibling', 'p-was-inert']);
    // never the dialog, never an ancestor of it (an inert ancestor would silence the dialog itself)
    for (let el: Element | null = dialog; el; el = el.parentElement) expect(el.hasAttribute('inert')).toBe(false);
    expect(dialog.querySelector('[inert]')).toBeNull();
    // closed: all given back, what was inert before still is, and the focus is back on what opened it
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('v2-force-dialog')).toBeNull();
    expect(inertNow()).toEqual(['p-was-inert']);
    expect(document.activeElement).toBe(opener);
    // confirmed: the same
    fireEvent.click(opener);
    expect(inertNow()).toContain('p-header');
    fireEvent.click(screen.getByTestId('v2-force-tick'));
    fireEvent.click(screen.getByTestId('v2-force-confirm'));
    expect(inertNow()).toEqual(['p-was-inert']);
    outside.remove();
  });

  it('D64: no dialog exists for a payment to someone else: its kinds are the own withdrawal and the move, and none of its words names a receiver', () => {
    const own = render(<ForceSendDialog kind="own" onConfirm={vi.fn()} onClose={vi.fn()} />);
    const ownText = screen.getByTestId('v2-force-dialog').textContent!;
    own.unmount();
    render(<ForceSendDialog kind="move" onConfirm={vi.fn()} onClose={vi.fn()} />);
    const moveText = screen.getByTestId('v2-force-dialog').textContent!;
    expect(moveText.indexOf(h.force.titleMove)).toBe(0);
    expect(screen.getByTestId('v2-force-wait').textContent).toBe(h.force.waitMove);
    // (the ticked sentence is the core's own, HOLD_FORCE_ACK, kept for the user's own money by D64; it is the one
    // place "send now" may appear)
    for (const text of [ownText, moveText]) expect(text.replace(HOLD_FORCE_ACK, '')).not.toMatch(/receiver|destinataire|Send now/i);
    for (const text of [ownText, moveText]) expect(text).toContain(HOLD_FORCE_ACK);
    // the payment's words are gone from the copy, so no screen can draw them
    for (const k of ['giveUp', 'giveUpOld', 'keep', 'wait', 'cancel', 'titleAfterRequest', 'waitAfterRequest', 'cancelAfterRequest', 'sentenceGloss']) expect(k in h.force).toBe(false);
  });

  it('while a send runs nothing in it can be pressed', () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(<ForceSendDialog kind="own" busy onConfirm={onConfirm} onClose={onClose} />);
    expect(screen.getByTestId('v2-force-tick')).toBeDisabled();
    expect(screen.getByTestId('v2-force-confirm')).toBeDisabled();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Send: a payment the hold holds (D63: queued with one click; D64: never sent sooner)', () => {
  const HELD = guard({ hold: view({ others: 7 }), reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] });
  const storeOf = (saved: unknown = null) => ({ load: vi.fn(async () => saved), save: vi.fn(async () => {}), clear: vi.fn(async () => {}) });

  it('shows the hold line, the estimate and ONE button that queues it; no way to send it sooner, folded or not; nothing proved or sent', async () => {
    const w = fakeWallet({ guards: [HELD] });
    renderSend(w);
    const block = await screen.findByTestId('v2-money-hold');
    expect(block.textContent).toContain(h.send.heldTitle);
    expect(screen.getByTestId('v2-hold-line').querySelector('p')!.textContent).toBe(HELD_LINE);
    // this core gives no estimate: the line says so, with no figure (and D54: no count either)
    expect(screen.getByTestId('v2-hold-estimate').textContent).toBe(h.queue.noEstimate);
    expect(block.textContent).not.toMatch(/\d/);
    fireEvent.click(screen.getByTestId('v2-hold-line-more'));
    expect(screen.getByTestId('v2-hold-line-count').textContent).toBe(COUNT_LINE(7));
    expect(screen.getByTestId('v2-hold-line-detail').textContent).toContain(h.line.amountPayment);
    expect(screen.getByTestId('v2-hold-line-estimate-how').textContent).toBe(h.queue.how);
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    const queue = screen.getByTestId('v2-hold-queue');
    expect(queue.textContent).toBe(h.queue.button);
    expect(queue).toBeEnabled();
    for (const id of ['v2-hold-now', 'v2-hold-wait', 'v2-force-dialog']) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.queryByRole('button', { name: s.button })).toBeNull();
    expect(screen.getByTestId('v2-send-card').textContent).not.toMatch(/Send now/);
    // the own withdrawal's screen is not this one
    for (const id of ['v2-guard-hold', 'v2-own-cap', 'v2-own-withdraw']) expect(screen.queryByTestId(id)).toBeNull();
    await act(async () => {});
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
    expect(w.withdraw).not.toHaveBeenCalled();
  });

  it('one click queues it, with no dialog: the saved copy is written; the card says it is queued, the estimate, and that it leaves only while Styx is open; it leaves unforced once the hold ends', async () => {
    const w = fakeWallet({ guards: [HELD, HELD, HELD, SENDS] });
    const store = storeOf();
    Object.assign(w, { scheduleStore: store });
    renderSend(w);
    await act(async () => fireEvent.click(await screen.findByTestId('v2-hold-queue')));
    expect(screen.queryByTestId('v2-force-dialog')).toBeNull();
    expect(store.save).toHaveBeenCalledWith({ to: { kind: 'request', text: OPEN }, amountLamports: '500000000' });
    const held = await screen.findByTestId('v2-schedule-held');
    expect(screen.getByTestId('v2-schedule-state').textContent).toContain(h.queue.line);
    expect(screen.getByTestId('v2-queue-estimate').textContent).toBe(h.queue.noEstimate);
    expect(screen.getByTestId('v2-schedule-note').textContent).toBe(h.queue.open);
    // the hold's own line is not said again under "queued"; the count stays under the fold
    expect(held.textContent).not.toContain(HELD_LINE);
    expect(held.textContent).not.toMatch(/\d/);
    expect(within(held).queryByTestId('v2-hold-line-take-back')).toBeNull();
    expect(screen.getByTestId('v2-schedule-cancel')).toBeInTheDocument();
    expect(w.prepare).not.toHaveBeenCalled();
    // the next looks of the scheduler (woken by the core's events): still held, then ready
    await act(async () => w.emit());
    expect(w.send).not.toHaveBeenCalled();
    await act(async () => w.emit());
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(1));
    expect(w.prepare.mock.calls.at(-1)).toHaveLength(1);
    expect(await screen.findByText(s.sentBody.replace('{slot}', '4242'))).toBeInTheDocument();
  });

  it('D65 (open, the interim): a queued request whose money then came after it (a top-up after the request) stops at that look: nothing leaves, the saved copy is cleared, and the line says the money must be in the balance before the request', async () => {
    const AFTER = guard({ hold: view({ others: 31, afterRequest: true }), reasons: [{ code: 'after-request', blocking: true, detail: 'x' }] });
    const w = fakeWallet({ guards: [HELD, HELD, AFTER] });
    const store = storeOf();
    Object.assign(w, { scheduleStore: store });
    renderSend(w);
    await act(async () => fireEvent.click(await screen.findByTestId('v2-hold-queue')));
    await screen.findByTestId('v2-schedule-held');
    await act(async () => w.emit());
    await waitFor(() => expect(store.clear).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('v2-send-card').textContent).toContain(en.v2.schedule.failed.replace('{reason}', h.errors.afterRequest));
    for (const id of ['v2-schedule-held', 'v2-schedule-cancel', 'v2-hold-queue']) expect(screen.queryByTestId(id)).toBeNull();
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
    expect(w.deposit).not.toHaveBeenCalled();
  });

  it('the estimate is pool-core\'s public figure for this amount, shown as it is: the only figure of the default block', async () => {
    const w = fakeWallet({ guards: [HELD] });
    const holdEstimate = vi.fn(() => ({ days: 9, able: 31 }));
    Object.assign(w, { holdEstimate });
    renderSend(w);
    expect((await screen.findByTestId('v2-hold-estimate')).textContent).toBe(h.queue.estimate.replace('{days}', '9'));
    expect(holdEstimate).toHaveBeenCalledWith({ amountLamports: 500_000_000n });
    expect(screen.getByTestId('v2-money-hold').textContent!.match(/\d+/g)).toEqual(['9']);
    // the able count stays with the core: it is not on the screen
    expect(figuresOf(screen.getByTestId('v2-money-hold'))).not.toContain('31');
  });

  it('no figure from the core (too few able wallets), or one that is not a whole number of days: "no estimate yet", never a guess', async () => {
    for (const est of [{ days: null, able: 3 }, { days: 0, able: 40 }, { days: 2.5, able: 40 }]) {
      const w = fakeWallet({ guards: [HELD] });
      Object.assign(w, { holdEstimate: vi.fn(() => est) });
      const r = renderSend(w);
      expect((await screen.findByTestId('v2-hold-estimate')).textContent).toBe(h.queue.noEstimate);
      r.unmount();
    }
  });

  it('cancelling a queued payment: nothing leaves, the saved copy is cleared, and it can be queued again', async () => {
    const w = fakeWallet({ guards: [HELD] });
    const store = storeOf();
    Object.assign(w, { scheduleStore: store });
    renderSend(w);
    await act(async () => fireEvent.click(await screen.findByTestId('v2-hold-queue')));
    await screen.findByTestId('v2-schedule-held');
    await act(async () => fireEvent.click(screen.getByTestId('v2-schedule-cancel')));
    await waitFor(() => expect(store.clear).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('v2-schedule-cancelled')).toBeInTheDocument();
    expect(await screen.findByTestId('v2-hold-queue')).toBeEnabled();
    expect(w.send).not.toHaveBeenCalled();
    expect(w.prepare).not.toHaveBeenCalled();
  });

  it('part 5, defect 3: a queued payment resumed after a reload shows its amount and payee in the fields, locked while it waits', async () => {
    const w = fakeWallet({ guards: [HELD] });
    Object.assign(w, { scheduleStore: storeOf({ to: { kind: 'address', address: ADDRESS }, amountLamports: '500000000' }) });
    render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: null }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    await screen.findByTestId('v2-schedule-held');
    const amount = screen.getByLabelText(s.amountLabel) as HTMLInputElement;
    const to = screen.getByLabelText(s.toLabel) as HTMLInputElement;
    expect(amount.value).toBe('0.5');
    expect(to.value).toBe(ADDRESS);
    expect(amount).toBeDisabled();
    expect(to).toBeDisabled();
  });

  it('money added after the request: no count, no queue (waiting never helps) and no way to send it; the line says so', async () => {
    const AFTER = guard({ hold: view({ others: 31, afterRequest: true }), reasons: [{ code: 'after-request', blocking: true, detail: 'x' }] });
    const w = fakeWallet({ guards: [AFTER] });
    renderSend(w);
    const block = await screen.findByTestId('v2-money-hold');
    expect(w.requestSeen).toHaveBeenCalledWith(OPEN);
    // D65 (the interim): it is not "held" (nothing will release it): the title says it cannot be paid from this balance
    expect(screen.getByTestId('v2-money-hold-title').textContent).toBe(h.send.requestTitle);
    expect(block.textContent).not.toMatch(/\bheld\b/i);
    expect(screen.getByTestId('v2-hold-line').querySelector('p')!.textContent).toBe(h.line.afterRequest);
    expect(block.textContent).toContain(h.line.afterRequestWays);
    expect(block.textContent).not.toMatch(/\d/);
    for (const id of ['v2-hold-queue', 'v2-hold-estimate', 'v2-hold-now', 'v2-hold-wait', 'v2-hold-line-take-back', 'v2-hold-line-more']) expect(screen.queryByTestId(id)).toBeNull();
    expect(screen.queryByRole('button', { name: s.button })).toBeNull();
    await act(async () => {});
    expect(w.prepare).not.toHaveBeenCalled();
  });

  it('a send that adds money first says, before the deposit, that this money is held and the payment queued; for a request, that it cannot be paid that way', async () => {
    const w = fakeWallet({ ready: 0n });
    const r = renderSend(w, ADDRESS, '0.5', signer);
    expect((await screen.findByTestId('v2-schedule-hold')).textContent).toBe(h.send.oneGo);
    expect(w.deposit).not.toHaveBeenCalled();
    r.unmount();
    renderSend(fakeWallet({ ready: 0n }), OPEN, '0.5', signer);
    expect((await screen.findByTestId('v2-schedule-hold')).textContent).toBe(h.send.oneGoRequest);
  });

  it('copy review H1 and part 5 defect 2, one voice: to an address the short line says the deposit and the hold line the queue, nothing says "when the guard allows"; a request has no button that deposits for it', async () => {
    const r = renderSend(fakeWallet({ ready: 0n }), ADDRESS, '0.5', signer);
    const short = await screen.findByTestId('v2-schedule-short');
    expect(short.textContent).toMatch(/^0\.\d+ SOL short: the send first deposits 0\.\d+ SOL from your wallet \(public, one signature\)\.$/);
    expect(screen.getByTestId('v2-schedule-hold').textContent).toBe(h.send.oneGo);
    expect(screen.getByTestId('v2-send-card').textContent).not.toMatch(/when the guard allows/);
    expect(screen.getByRole('button', { name: en.v2.schedule.button })).toBeInTheDocument();
    r.unmount();
    // a request: money added now comes after it, so it could never pay it, and nothing sends it sooner
    renderSend(fakeWallet({ ready: 0n }), OPEN, '0.5', signer);
    const shortR = await screen.findByTestId('v2-schedule-short');
    expect(shortR.textContent).toMatch(/^0\.\d+ SOL short: your private balance does not cover this request\.$/);
    // D65 (open, the interim): the one line, said before any deposit
    expect(screen.getByTestId('v2-schedule-hold').textContent).toBe(h.send.oneGoRequest);
    expect(h.send.oneGoRequest).toContain(h.line.afterRequestWays);
    const card = screen.getByTestId('v2-send-card');
    expect(card.textContent).not.toMatch(/leaves by itself|when the guard allows|Send now/);
    expect(screen.queryByRole('button', { name: en.v2.schedule.button })).toBeNull();
    expect(screen.queryByTestId('v2-hold-queue')).toBeNull();
  });

  it('copy review H2: the older request-time warning is not shown beside the hold\'s request line; alone, it no longer says that waiting makes it safer', async () => {
    const TIME = { ownDepositsAfter: 1, othersSince: 2, threshold: 20 };
    const planWith = (g: GuardVerdict) => (p: { to: PaymentPlan['to']; amountLamports: bigint }) => ({ id: 'pay:t', route: { route: 'v2' }, amount: p.amountLamports, to: p.to, guard: g, fee: 650_000n, abandonLamports: 0n, requestTime: TIME }) as PaymentPlan;
    // held after the request: the hold's line says waiting will not help, and nothing beside it says the opposite
    const w = fakeWallet();
    w.planPayment.mockImplementation(planWith(guard({ hold: view({ afterRequest: true }), reasons: [{ code: 'after-request', blocking: true, detail: 'x' }] })) as never);
    const r = renderSend(w);
    expect((await screen.findByTestId('v2-hold-line')).querySelector('p')!.textContent).toBe(h.line.afterRequest);
    expect(screen.queryByTestId('v2-request-time')).toBeNull();
    r.unmount();
    // forced from the dialog and still after the request: not shown either
    const f = fakeWallet();
    f.planPayment.mockImplementation(planWith({ ...SENDS, forced: true, hold: view({ afterRequest: true }) }) as never);
    const r2 = renderSend(f);
    await waitFor(() => expect(screen.getByRole('button', { name: s.button })).toBeEnabled());
    expect(screen.queryByTestId('v2-request-time')).toBeNull();
    r2.unmount();
    // with no hold in play (an older core): the warning shows, without its last sentence
    const o = fakeWallet();
    o.planPayment.mockImplementation(planWith({ verdict: 'send', crowd: 41, threshold: 20, reasons: [], waitSeconds: 0, youngNote: false }) as never);
    renderSend(o);
    const warn = await screen.findByTestId('v2-request-time');
    expect(warn.textContent).toContain('could guess this payment is yours by its timing');
    expect(warn.textContent).not.toMatch(/makes it safer|Waiting for more/);
  });

  it('a payment that may leave shows nothing of a hold: no line, no dialog, the plain Send', async () => {
    const w = fakeWallet();
    renderSend(w);
    await waitFor(() => expect(screen.getByRole('button', { name: s.button })).toBeEnabled());
    for (const id of ['v2-money-hold', 'v2-hold-line', 'v2-hold-forced', 'v2-force-dialog']) expect(screen.queryByTestId(id)).toBeNull();
    expect(w.prepare.mock.calls[0]).toHaveLength(1);
  });
});

describe('D50, D64: the user\'s own withdrawal of money just added is under the same hold, and is the user\'s to take back', () => {
  const OWN_HELD = guard({ hold: view({ others: 4 }), ownExit: 'own', exitHeld: true, reasons: [{ code: 'timing', blocking: true, crowd: 5, detail: 'x' }, { code: 'fresh-money', blocking: true, detail: 'x' }] });

  it('the held block with its own title, the hold line with no number, ONE button that queues it; "Take it back now" only inside the unfolded detail; not the 12 minute screen, nothing proved or sent', async () => {
    const w = fakeWallet({ guards: [OWN_HELD] });
    renderSend(w, ADDRESS, '0.5', signer);
    const block = await screen.findByTestId('v2-money-hold');
    expect(screen.getByTestId('v2-money-hold-title').textContent).toBe(h.send.heldTitleOwn);
    expect(within(block).getByTestId('v2-hold-line').querySelector('p')!.textContent).toBe(HELD_LINE);
    expect(block.textContent).not.toMatch(/\d/);
    expect(screen.getByTestId('v2-hold-queue').textContent).toBe(h.queue.buttonOwn);
    expect(screen.getByTestId('v2-hold-queue')).toBeEnabled();
    // folded, the default: no way to take it back on the screen
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    expect(screen.getByTestId('v2-send-card').textContent).not.toContain(h.own.takeBack);
    fireEvent.click(within(block).getByTestId('v2-hold-line-more'));
    const back = screen.getByTestId('v2-hold-line-take-back');
    expect(back.textContent).toBe(h.own.takeBack);
    expect(screen.getByTestId('v2-hold-line-detail').contains(back)).toBe(true);
    for (const id of ['v2-guard-hold', 'v2-own-cap', 'v2-own-withdraw', 'v2-own-leaving', 'v2-hold-now', 'v2-hold-wait', 'v2-force-dialog']) expect(screen.queryByTestId(id)).toBeNull();
    expect(document.body.textContent).not.toContain(h.own.held.replace('{minutes}', String(OWN_EXIT_CAP_MAX_SECONDS / 60)));
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.withdraw).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  });

  it('"Take it back now": the dialog says anyone who reads the chain may link the withdrawal, and that it may still wait the exit guard\'s minutes; confirmed, it goes through the core\'s withdrawal with this plan\'s confirmation', async () => {
    const w = fakeWallet({ guards: [OWN_HELD] });
    w.withdraw.mockImplementation(async () => ({ planId: 'pay', attempts: 1, slot: 77n }));
    renderSend(w, ADDRESS, '0.5', signer);
    await takeBack();
    expect(screen.getByTestId('v2-force-giveup').textContent).toBe(h.force.giveUpOwn);
    expect(screen.getByTestId('v2-force-giveup').textContent).not.toMatch(/receiver/);
    expect(screen.getByTestId('v2-force-exit-wait').textContent).toBe(h.force.exitWait.replace('{minutes}', String(OWN_EXIT_CAP_MAX_SECONDS / 60)));
    // unticked: nothing
    fireEvent.click(screen.getByTestId('v2-force-confirm'));
    expect(w.withdraw).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('v2-force-tick'));
    await act(async () => fireEvent.click(screen.getByTestId('v2-force-confirm')));
    await waitFor(() => expect(w.withdraw).toHaveBeenCalledTimes(1));
    const arg = w.withdraw.mock.calls[0][0] as { address: string; amountLamports: bigint; forceHeld: { ack: string; planId: string; reason: string } };
    expect(arg.address).toBe(ADDRESS);
    expect(arg.amountLamports).toBe(500_000_000n);
    expect(arg.forceHeld.ack).toBe(HOLD_FORCE_ACK);
    expect(arg.forceHeld.planId).toBe(w.planPayment.mock.results.at(-1)!.value.id);
    expect(arg.forceHeld.reason).toBe(FORCE_REASON.send);
    expect(w.prepare).not.toHaveBeenCalled();
  });

  // the hold over, the exit guard of point 84 still holding it
  const OWN_EXIT_GUARD = guard({ hold: READY, ownExit: 'own', crowd: 26, threshold: 20, waitSeconds: 700, reasons: [{ code: 'timing', blocking: true, crowd: 26, detail: 'x' }] });
  /** a wallet whose plans carry the self-link warning (a payout to the user's own side) and the guard of `state.guard` */
  const ownWallet = (first: GuardVerdict) => {
    const w = fakeWallet();
    const state = { guard: first };
    let n = 0;
    w.planPayment.mockImplementation((p) => ({ id: `own:${++n}`, route: { route: 'v2' }, amount: p.amountLamports, to: p.to, guard: state.guard, fee: 650_000n, abandonLamports: 0n, selfLink: { kind: 'funder', address: ADDRESS } }) as PaymentPlan);
    return { w, state };
  };

  it('"Withdraw when ready": the self-link warning is asked first (no queue and no take-back before it), kept with the saved send, and handed to the core\'s withdrawal once the hold is over; never a forced send', async () => {
    const { w, state } = ownWallet(OWN_HELD);
    const save = vi.fn(async () => {});
    Object.assign(w, { scheduleStore: { load: async () => null, save, clear: vi.fn(async () => {}) } });
    w.withdraw.mockImplementation(async () => ({ planId: 'pay', attempts: 1, slot: 78n }));
    renderSend(w, ADDRESS, '0.5', signer);
    const block = await screen.findByTestId('v2-money-hold');
    // both ways on wait for the plain warning of a payout to the user's own side
    expect(screen.getByTestId('v2-hold-queue')).toBeDisabled();
    fireEvent.click(within(block).getByTestId('v2-hold-line-more'));
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    fireEvent.click(within(screen.getByTestId('v2-self-link')).getByRole('button', { name: en.v2.links.selfConfirm }));
    await waitFor(() => expect(screen.getByTestId('v2-hold-queue')).toBeEnabled());
    expect(screen.getByTestId('v2-hold-line-take-back')).toBeEnabled();
    await act(async () => fireEvent.click(screen.getByTestId('v2-hold-queue')));
    expect(save).toHaveBeenCalledWith({ to: { kind: 'address', address: ADDRESS }, amountLamports: '500000000', confirm: { self: true } });
    // held: it waits, whatever is asked again; nothing is withdrawn
    await screen.findByTestId('v2-schedule-held');
    act(() => w.emit());
    await act(async () => {});
    expect(w.withdraw).not.toHaveBeenCalled();
    // the hold ends; the exit guard still holds it: the core's withdrawal takes it from there
    state.guard = OWN_EXIT_GUARD;
    act(() => w.emit());
    await waitFor(() => expect(w.withdraw).toHaveBeenCalledTimes(1));
    const arg = w.withdraw.mock.calls[0][0] as Record<string, unknown>;
    expect(arg).toMatchObject({ address: ADDRESS, amountLamports: 500_000_000n, confirmSelfLink: true });
    expect('forceHeld' in arg).toBe(false);
    expect('confirmExactExit' in arg).toBe(false);
    expect(w.prepare).not.toHaveBeenCalled();
  });

  it('a reloaded page resumes that send with the warning the user had accepted', async () => {
    const { w } = ownWallet(OWN_EXIT_GUARD);
    Object.assign(w, { scheduleStore: { load: async () => ({ to: { kind: 'address', address: ADDRESS }, amountLamports: '500000000', confirm: { self: true } }), save: vi.fn(async () => {}), clear: vi.fn(async () => {}) } });
    w.withdraw.mockImplementation(async () => ({ planId: 'pay', attempts: 1, slot: 79n }));
    render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: null }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    await waitFor(() => expect(w.withdraw).toHaveBeenCalledTimes(1));
    expect(w.withdraw.mock.calls[0][0]).toMatchObject({ address: ADDRESS, amountLamports: 500_000_000n, confirmSelfLink: true });
  });

  it('a payment to someone else keeps its own title and its own button, and has no take-back, folded or not', async () => {
    const HELD = guard({ hold: view({ others: 4 }), reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] });
    renderSend(fakeWallet({ guards: [HELD] }));
    const block = await screen.findByTestId('v2-money-hold');
    expect(screen.getByTestId('v2-money-hold-title').textContent).toBe(h.send.heldTitle);
    expect(screen.getByTestId('v2-hold-queue').textContent).toBe(h.queue.button);
    fireEvent.click(within(block).getByTestId('v2-hold-line-more'));
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    expect(screen.queryByTestId('v2-force-dialog')).toBeNull();
  });

  it('D61 logic: a payout to an address paid before, or a funder (\'linked\'), is not the user\'s own money: queued, never taken back', async () => {
    const LINKED_HELD = guard({ hold: view({ others: 4 }), ownExit: 'linked', exitHeld: true, reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] });
    renderSend(fakeWallet({ guards: [LINKED_HELD] }), ADDRESS, '0.5', signer);
    const block = await screen.findByTestId('v2-money-hold');
    expect(screen.getByTestId('v2-money-hold-title').textContent).toBe(h.send.heldTitle);
    expect(screen.getByTestId('v2-hold-queue').textContent).toBe(h.queue.button);
    fireEvent.click(within(block).getByTestId('v2-hold-line-more'));
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    // queued, the same: its unfolded detail has no take-back either
    await act(async () => fireEvent.click(screen.getByTestId('v2-hold-queue')));
    const queued = await screen.findByTestId('v2-schedule-held');
    fireEvent.click(within(queued).getByTestId('v2-hold-line-more'));
    expect(within(queued).getByTestId('v2-hold-line-detail')).toBeTruthy();
    expect(within(queued).queryByTestId('v2-hold-line-take-back')).toBeNull();
  });
});

describe('review F2: no count of wallets on the Send card while the hold holds the payment (D54)', () => {
  const YOUNG = (o: Partial<HoldView>, code: string, more: Partial<GuardVerdict> = {}) => guard({ hold: view({ others: 2, ...o }), youngNote: true, crowd: 3, reasons: [{ code: 'timing', blocking: false, crowd: 3, detail: 'x' }, { code, blocking: true, detail: 'x' }], ...more });

  it('money under an hour old, held: the card says "held" and carries no count and no "under an hour"; the fold is the only place for a count', async () => {
    renderSend(fakeWallet({ guards: [YOUNG({}, 'fresh-money')] }));
    await screen.findByTestId('v2-money-hold');
    expect(screen.queryByTestId('v2-young')).toBeNull();
    const card = screen.getByTestId('v2-send-card');
    expect(card.textContent).toContain(h.line.held);
    expect(card.textContent).not.toMatch(/wallets? entered|under an hour/);
    // neither the count of the hold (2) nor the guard's crowd (3) is anywhere in the card's text
    expect(card.textContent).not.toMatch(/\b[23]\b/);
  });

  it('the same in the request case, where the hold line has no count on purpose', async () => {
    renderSend(fakeWallet({ guards: [YOUNG({ afterRequest: true }, 'after-request')] }));
    await screen.findByTestId('v2-money-hold');
    expect(screen.queryByTestId('v2-young')).toBeNull();
    expect(screen.getByTestId('v2-send-card').textContent).not.toMatch(/wallets? entered|under an hour/);
  });

  it('a payment that may leave, and an own withdrawal taken back, still show the line: nothing is held then', async () => {
    const a = renderSend(fakeWallet({ guards: [{ ...SENDS, youngNote: true, crowd: 3 }] }));
    expect((await screen.findByTestId('v2-young')).textContent).toBe(s.young.replace('{entered}', s.enteredMany.replace('{n}', '3')));
    a.unmount();
    const w = fakeWallet({ guards: [YOUNG({}, 'fresh-money', { ownExit: 'own' })] });
    w.send.mockImplementation(() => new Promise(() => {}));
    renderSend(w, ADDRESS, '0.5', signer);
    await takeBack();
    fireEvent.click(screen.getByTestId('v2-force-tick'));
    await act(async () => fireEvent.click(screen.getByTestId('v2-force-confirm')));
    expect(await screen.findByTestId('v2-young')).toBeTruthy();
  });
});

describe('the take-back says who may match it: anyone who reads the chain (D64: the user\'s own withdrawal only)', () => {
  // an own withdrawal the exit guard does not hold as well: taken back, it goes through prepare like a payment
  const OWN_HELD = guard({ hold: view({ others: 4 }), ownExit: 'own', reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] });
  const PAY_HELD = guard({ hold: view({ others: 4 }), reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] });

  it('an own withdrawal: "taking it back now" names the chain\'s readers while it is proved, and "you chose to take it back now" names them after a send that failed', async () => {
    const w = fakeWallet({ guards: [OWN_HELD] });
    let fail: ((e: Error) => void) | null = null;
    w.send.mockImplementation(() => new Promise((_ok, no) => { fail = no; }));
    let prepared: (() => void) | null = null;
    w.prepare.mockImplementation((plan: PaymentPlan) => new Promise((ok) => { prepared = () => ok({ plan: { ...plan, guard: { ...plan.guard, verdict: 'send' as const, forced: true, notice: true } }, proofStartedAt: 1, cancel: vi.fn() }); }));
    renderSend(w, ADDRESS, '0.5', signer);
    await takeBack();
    fireEvent.click(screen.getByTestId('v2-force-tick'));
    await act(async () => fireEvent.click(screen.getByTestId('v2-force-confirm')));
    expect((await screen.findByTestId('v2-hold-forced')).textContent).toContain(h.send.forcedReadyOwn);
    const opt = w.prepare.mock.calls[0][1] as { forceHeld: { ack: string; planId: string; reason: string } };
    expect(opt.forceHeld).toEqual({ ack: HOLD_FORCE_ACK, planId: (w.prepare.mock.calls[0][0] as PaymentPlan).id, reason: FORCE_REASON.send });
    await act(async () => prepared!());
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(1));
    await act(async () => fail!(new Error('the relayer did not answer')));
    expect((await screen.findByTestId('v2-hold-forced')).textContent).toContain(h.send.forcedChosenOwn);
  });

  it('a payment to someone else: nothing on the screen forces it, before or after it is queued, and the core is never handed a forced send for it', async () => {
    const w = fakeWallet({ guards: [PAY_HELD] });
    renderSend(w);
    const block = await screen.findByTestId('v2-money-hold');
    fireEvent.click(within(block).getByTestId('v2-hold-line-more'));
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    await act(async () => fireEvent.click(screen.getByTestId('v2-hold-queue')));
    const held = await screen.findByTestId('v2-schedule-held');
    fireEvent.click(within(held).getByTestId('v2-hold-line-more'));
    expect(within(held).getByTestId('v2-hold-line-detail')).toBeTruthy();
    expect(within(held).queryByTestId('v2-hold-line-take-back')).toBeNull();
    expect(screen.queryByTestId('v2-force-dialog')).toBeNull();
    for (const call of w.prepare.mock.calls) expect((call[1] as { forceHeld?: unknown } | undefined)?.forceHeld).toBeUndefined();
    expect(w.withdraw).not.toHaveBeenCalled();
  });
});

describe('review F4: no withdrawal in parts is offered while the hold holds', () => {
  const OWN_HELD = guard({ hold: view({ others: 4 }), ownExit: 'own', exitHeld: true, reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] });
  const withParts = (g: GuardVerdict) => {
    const w = fakeWallet({ guards: [g] });
    w.planPayment.mockImplementation((p: { to: PaymentPlan['to']; amountLamports: bigint }) => ({ id: 'pay:parts', route: { route: 'v2' }, amount: p.amountLamports, to: p.to, guard: g, fee: 650_000n, abandonLamports: 0n, exactExit: 'not-standard', dilution: { pieces: [200_000_000n, 200_000_000n], kept: 100_000_000n, total: 400_000_000n, topUp: 0n, noOtherBalance: false } }) as unknown as PaymentPlan);
    const exitDiluted = vi.fn(() => new Promise(() => {}));
    return { w: { ...w, exitDiluted } as unknown as StyxWalletView, exitDiluted };
  };

  it('held: the exact-amount warning says the parts are not offered and has no parts button; the exact amount, then the queue button and, unfolded, the take-back', async () => {
    const { w, exitDiluted } = withParts(OWN_HELD);
    renderSend(w, ADDRESS, '0.5', signer);
    const warn = await screen.findByTestId('v2-exact-exit');
    expect(screen.getByTestId('v2-exact-parts-held').textContent).toBe(h.send.partsHeld);
    expect(screen.queryByTestId('v2-exact-parts')).toBeNull();
    expect(warn.textContent).not.toContain(en.v2.links.exactParts);
    expect(screen.getByTestId('v2-hold-queue')).toBeDisabled();
    fireEvent.click(within(screen.getByTestId('v2-money-hold')).getByTestId('v2-hold-line-more'));
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    fireEvent.click(within(warn).getByRole('button', { name: en.v2.links.exactForce }));
    expect(screen.getByTestId('v2-hold-queue')).toBeEnabled();
    expect(screen.getByTestId('v2-hold-line-take-back')).toBeEnabled();
    expect(exitDiluted).not.toHaveBeenCalled();
  });

  it('money past its hold: the parts button is there, as before', async () => {
    const { w } = withParts(guard({ hold: READY, ownExit: 'own', crowd: 26, threshold: 20, waitSeconds: 700 }));
    renderSend(w, ADDRESS, '0.5', signer);
    await screen.findByTestId('v2-exact-exit');
    expect(screen.getByTestId('v2-exact-parts').textContent).toBe(en.v2.links.exactParts);
    expect(screen.queryByTestId('v2-exact-parts-held')).toBeNull();
  });
});

describe('note c of the review: a scheduled send that waits is not lost when its screen goes away', () => {
  const HELD = guard({ hold: view({ others: 4 }), reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] });

  it('the page unmounts while the send waits: the run stops, plans nothing more, and the saved send is NOT cleared; a send the user cancels is', async () => {
    const w = fakeWallet({ guards: [HELD] });
    const store = { load: vi.fn(async () => null), save: vi.fn(async () => {}), clear: vi.fn(async () => {}) };
    const wallet = { ...w, scheduleStore: store } as unknown as StyxWalletView;
    const a = render(
      <PayV2Context.Provider value={{ wallet, depositSigner: null }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '0.5' } });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: OPEN } });
    await act(async () => fireEvent.click(await screen.findByTestId('v2-hold-queue')));
    await screen.findByTestId('v2-schedule-held');
    expect(store.save).toHaveBeenCalledTimes(1);
    const plans = w.planPayment.mock.calls.length;
    a.unmount();
    // the balance closes under the old run: before the fix its next look failed and its end cleared the saved send
    w.planPayment.mockImplementation(() => { throw new Error('the private balance is not open'); });
    await act(async () => { w.emit(); await new Promise((r) => setTimeout(r, 50)); });
    expect(store.clear).not.toHaveBeenCalled();
    expect(w.planPayment.mock.calls.length).toBe(plans);

    // the user's own cancel still clears it
    const w2 = fakeWallet({ guards: [HELD] });
    const store2 = { load: vi.fn(async () => null), save: vi.fn(async () => {}), clear: vi.fn(async () => {}) };
    renderSend({ ...w2, scheduleStore: store2 } as unknown as StyxWalletView);
    await act(async () => fireEvent.click(await screen.findByTestId('v2-hold-queue')));
    await screen.findByTestId('v2-schedule-held');
    await act(async () => fireEvent.click(screen.getByTestId('v2-schedule-cancel')));
    await waitFor(() => expect(store2.clear).toHaveBeenCalledTimes(1));
  });
});

describe('copy review C5: the dialog of a withdrawal speaks of a withdrawal', () => {
  it('own: the lines and the other button name the withdrawal, and the sentence\'s "this payment" is glossed', () => {
    render(<ForceSendDialog kind="own" onConfirm={() => {}} onClose={() => {}} />);
    expect(screen.getByTestId('v2-force-keep').textContent).toBe(h.force.keepOwn);
    expect(screen.getByTestId('v2-force-wait').textContent).toBe(h.force.waitOwn);
    expect(screen.getByTestId('v2-force-confirm').textContent).toBe(h.force.confirm);
    expect(screen.getByTestId('v2-force-cancel').textContent).toBe(h.force.cancelOwn);
    expect(screen.getByTestId('v2-force-dialog').textContent).toContain(h.force.sentenceGlossOwn);
    expect(screen.getByTestId('v2-force-dialog').textContent).not.toContain(h.force.keepMove);
  });

  it('a move keeps its own words, and its button says "Move it now"', () => {
    render(<ForceSendDialog kind="move" onConfirm={() => {}} onClose={() => {}} />);
    expect(screen.getByTestId('v2-force-keep').textContent).toBe(h.force.keepMove);
    expect(screen.getByTestId('v2-force-wait').textContent).toBe(h.force.waitMove);
    expect(screen.getByTestId('v2-force-confirm').textContent).toBe(h.force.confirmMove);
    expect(screen.getByTestId('v2-force-cancel').textContent).toBe(h.force.cancelMove);
    expect(screen.getByTestId('v2-force-dialog').textContent).toContain(h.force.sentenceGlossMove);
  });
});

describe('review F5: a forced withdrawal that failed is confirmed again on a new plan', () => {
  it('the core takes one confirmation for one withdrawal: after a failure the payment is planned again, and the next "Take it back now" hands over the new plan\'s id', async () => {
    const OWN_HELD = guard({ hold: view({ others: 4 }), ownExit: 'own', exitHeld: true, reasons: [{ code: 'timing', blocking: true, crowd: 5, detail: 'x' }, { code: 'fresh-money', blocking: true, detail: 'x' }] });
    const w = fakeWallet({ guards: [OWN_HELD] });
    w.withdraw.mockRejectedValueOnce(new Error('the relayer did not answer'));
    w.withdraw.mockImplementation(() => new Promise(() => {}));
    renderSend(w, ADDRESS, '0.5', signer);
    const forceOnce = async () => {
      await takeBack();
      fireEvent.click(screen.getByTestId('v2-force-tick'));
      await act(async () => fireEvent.click(screen.getByTestId('v2-force-confirm')));
    };
    await forceOnce();
    expect(w.withdraw).toHaveBeenCalledTimes(1);
    const first = (w.withdraw.mock.calls[0][0] as { forceHeld: { planId: string } }).forceHeld.planId;
    const plans = w.planPayment.mock.calls.length;
    // the failure is on screen, and the payment was planned again: the held block is the new plan's
    await waitFor(() => expect(w.planPayment.mock.calls.length).toBeGreaterThan(plans - 1));
    await screen.findByTestId('v2-money-hold');
    await forceOnce();
    expect(w.withdraw).toHaveBeenCalledTimes(2);
    const second = (w.withdraw.mock.calls[1][0] as { forceHeld: { planId: string } }).forceHeld.planId;
    expect(second).not.toBe(first);
  });
});

describe('review F3: an own withdrawal left in the queue is taken back with its own words', () => {
  const OWN_HELD = guard({ hold: view({ others: 4 }), ownExit: 'own', exitHeld: true, reasons: [{ code: 'timing', blocking: true, crowd: 5, detail: 'x' }, { code: 'fresh-money', blocking: true, detail: 'x' }] });

  it('"Take it back now" on the queued own withdrawal, inside its unfolded detail: the dialog names anyone who reads the chain and says the exit guard\'s minutes, as the direct dialog does', async () => {
    const w = fakeWallet({ guards: [OWN_HELD] });
    renderSend(w, ADDRESS, '0.5', signer);
    await screen.findByTestId('v2-money-hold');
    await act(async () => fireEvent.click(screen.getByTestId('v2-hold-queue')));
    const held = await screen.findByTestId('v2-schedule-held');
    expect(within(held).queryByTestId('v2-hold-line-take-back')).toBeNull();
    await takeBack(held);
    expect(screen.getByTestId('v2-force-giveup').textContent).toBe(h.force.giveUpOwn);
    expect(screen.getByTestId('v2-force-exit-wait').textContent).toBe(h.force.exitWait.replace('{minutes}', String(OWN_EXIT_CAP_MAX_SECONDS / 60)));
  });

  it('the same after a reload, when the form is empty: the saved send carries what the dialog needs', async () => {
    const w = fakeWallet({ guards: [OWN_HELD] });
    const store = { load: vi.fn(async () => ({ to: { kind: 'address' as const, address: ADDRESS }, amountLamports: '500000000', confirm: { self: true } })), save: vi.fn(async () => {}), clear: vi.fn(async () => {}) };
    render(
      <PayV2Context.Provider value={{ wallet: { ...w, scheduleStore: store } as unknown as StyxWalletView, depositSigner: null }}>
        <FreeAmountSend />
      </PayV2Context.Provider>,
    );
    const held = await screen.findByTestId('v2-schedule-held');
    await takeBack(held);
    expect(screen.getByTestId('v2-force-giveup').textContent).toBe(h.force.giveUpOwn);
    expect(screen.getByTestId('v2-force-exit-wait')).toBeTruthy();
    // an address payout: the detail (still unfolded) does not state the request limit, also with the form empty
    fireEvent.click(screen.getByTestId('v2-force-cancel'));
    expect(within(held).getByTestId('v2-hold-line-detail').textContent).not.toContain(h.line.partsAlone);
  });

  it('a payment to someone else left in the queue: no take-back, folded or not', async () => {
    renderSend(fakeWallet({ guards: [guard({ hold: view({ others: 4 }), reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] })] }));
    await screen.findByTestId('v2-money-hold');
    await act(async () => fireEvent.click(screen.getByTestId('v2-hold-queue')));
    const held = await screen.findByTestId('v2-schedule-held');
    fireEvent.click(within(held).getByTestId('v2-hold-line-more'));
    expect(within(held).getByTestId('v2-hold-line-detail')).toBeTruthy();
    expect(within(held).queryByTestId('v2-hold-line-take-back')).toBeNull();
    expect(screen.queryByTestId('v2-force-dialog')).toBeNull();
  });
});

describe('review F1: the unfolded detail says what the count is taken for', () => {
  const unfold = async () => {
    const block = await screen.findByTestId('v2-money-hold');
    expect(block.textContent).not.toMatch(/\d/);
    fireEvent.click(within(block).getByTestId('v2-hold-line-more'));
    return screen.getByTestId('v2-hold-line-detail').textContent!;
  };
  const HELD_FRESH = [{ code: 'fresh-money', blocking: true, detail: 'x' }];

  it('a payout to an address this balance paid before: the count is of wallets that could pay the total sent there', async () => {
    renderSend(fakeWallet({ guards: [guard({ hold: view({ others: 0, summed: true }), reasons: HELD_FRESH })] }), ADDRESS);
    const detail = await unfold();
    expect(detail).toContain(h.line.amountSummed);
    expect(detail).not.toContain(h.line.amountPayment);
    expect(detail).not.toContain(h.line.partsAlone);
  });

  it('a payment to a request: counted alone, and the detail states that limit; a first payout to an address states neither', async () => {
    const a = renderSend(fakeWallet({ guards: [guard({ hold: view({ others: 3 }), reasons: HELD_FRESH })] }));
    let detail = await unfold();
    expect(detail).toContain(h.line.amountPayment);
    expect(detail).toContain(h.line.partsAlone);
    a.unmount();
    renderSend(fakeWallet({ guards: [guard({ hold: view({ others: 3 }), reasons: HELD_FRESH })] }), ADDRESS);
    detail = await unfold();
    expect(detail).toContain(h.line.amountPayment);
    expect(detail).not.toContain(h.line.partsAlone);
    expect(detail).not.toContain(h.line.amountSummed);
  });
});

describe('D59: old money held by its amount has words of its own, and still no count by default', () => {
  const OLD = view({ others: 0, oldMoney: true });

  it('a payment: the line says the amount is what holds it, with no figure; the count is under the fold as for any hold; it is queued, never sent sooner', async () => {
    renderSend(fakeWallet({ guards: [guard({ hold: OLD, reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] })] }));
    const block = await screen.findByTestId('v2-money-hold');
    const line = within(block).getByTestId('v2-hold-line');
    expect(line.querySelector('p')!.textContent).toBe(h.line.heldOld);
    expect(block.textContent).not.toMatch(/\d/);
    expect(screen.queryByTestId('v2-hold-line-detail')).toBeNull();
    fireEvent.click(within(line).getByTestId('v2-hold-line-more'));
    expect(screen.getByTestId('v2-hold-line-count').textContent).toBe(COUNT_LINE(0));
    expect(screen.queryByTestId('v2-hold-line-take-back')).toBeNull();
    expect(screen.getByTestId('v2-hold-queue').textContent).toBe(h.queue.button);
  });

  it('part 6, step 4: old money is queued like any held payment, and the queued block keeps its own line (the only hold line said there)', async () => {
    renderSend(fakeWallet({ guards: [guard({ hold: OLD, reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] })] }));
    await act(async () => fireEvent.click(await screen.findByTestId('v2-hold-queue')));
    const held = await screen.findByTestId('v2-schedule-held');
    expect(within(held).getByTestId('v2-hold-line').querySelector('p')!.textContent).toBe(h.line.heldOld);
    expect(screen.getByTestId('v2-schedule-state').textContent).toContain(h.queue.line);
    expect(held.textContent).not.toMatch(/\d/);
    expect(within(held).queryByTestId('v2-hold-line-take-back')).toBeNull();
  });

  it('an own withdrawal of old money, taken back: the dialog names anyone who reads the chain and the amount; a move keeps its own words', async () => {
    const OWN_OLD = guard({ hold: OLD, ownExit: 'own', reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] });
    const a = renderSend(fakeWallet({ guards: [OWN_OLD] }), ADDRESS, '0.5', signer);
    await takeBack();
    expect(screen.getByTestId('v2-force-giveup').textContent).toBe(h.force.giveUpOwnOld);
    expect(screen.getByTestId('v2-force-dialog').textContent).not.toMatch(/\d/);
    a.unmount();
    render(<ForceSendDialog kind="move" old onConfirm={() => {}} onClose={() => {}} />);
    expect(screen.getByTestId('v2-force-giveup').textContent).toBe(h.force.giveUpMove);
  });

  it('the balance card keeps the plain line (it has no amount to speak of), and money that is not old keeps it too', () => {
    const a = render(<HoldLine view={OLD} />);
    expect(screen.getByTestId('v2-hold-line').querySelector('p')!.textContent).toBe(HELD_LINE);
    a.unmount();
    render(<HoldLine view={view({ others: 0 })} payment />);
    expect(screen.getByTestId('v2-hold-line').querySelector('p')!.textContent).toBe(HELD_LINE);
  });
});

describe('D60: a withdrawal to the wallet that made the deposit shows the exit guard\'s screen, not the hold\'s block', () => {
  // as pool-core gives it: not held by the hold (the view of the user's other deposits, ready), held by the exit guard
  const EXEMPT = guard({ hold: READY, holdExempt: 'deposit-wallet', ownExit: 'own', crowd: 1, threshold: 20, waitSeconds: 700, youngNote: true, reasons: [{ code: 'payee-edge', blocking: true, crowd: 1, detail: 'x' }, { code: 'timing', blocking: true, crowd: 3, detail: 'x' }] });

  it('one sentence that says why it is not held, with the limit in minutes from pool-core; the Withdraw button; no hold block, no dialog, and no count of wallets anywhere on the card', async () => {
    const w = fakeWallet({ guards: [EXEMPT], money: view({ others: 3 }) });
    renderSend(w, ADDRESS, '0.5', signer);
    const line = await screen.findByTestId('v2-guard-hold');
    expect(line.textContent).toBe(h.own.exempt.replace('{minutes}', String(OWN_EXIT_CAP_MAX_SECONDS / 60)));
    expect(screen.getByTestId('v2-own-withdraw')).toBeEnabled();
    for (const id of ['v2-money-hold', 'v2-hold-line', 'v2-hold-queue', 'v2-hold-line-take-back', 'v2-force-dialog', 'v2-own-cap', 'v2-young']) expect(screen.queryByTestId(id)).toBeNull();
    // the balance is under a hold meanwhile: no crowd figure beside it (D54). The only figures: the minutes and the fee
    const card = screen.getByTestId('v2-send-card');
    expect(card.textContent).not.toMatch(/wallets? entered/);
    expect(card.textContent).not.toContain(s.hold.split('{entered}')[0]);
    expect(w.prepare).not.toHaveBeenCalled();
    expect(w.send).not.toHaveBeenCalled();
  });

  it('the click goes through the core\'s withdrawal with no forced send, and the screen says it leaves by itself', async () => {
    const w = fakeWallet({ guards: [EXEMPT] });
    let hold: ((x: { leavesBy: number }) => void) | null = null;
    w.withdraw.mockImplementation((o: { onHold?: (x: { leavesBy: number }) => void }) => { hold = o.onHold ?? null; return new Promise(() => {}); });
    renderSend(w, ADDRESS, '0.5', signer);
    await act(async () => fireEvent.click(await screen.findByTestId('v2-own-withdraw')));
    expect(w.withdraw).toHaveBeenCalledTimes(1);
    expect(w.withdraw.mock.calls[0][0]).toMatchObject({ address: ADDRESS, amountLamports: 500_000_000n });
    expect(w.withdraw.mock.calls[0][0].forceHeld).toBeUndefined();
    await act(async () => hold!({ leavesBy: Math.floor(Date.now() / 1000) + 600 }));
    expect(screen.getByTestId('v2-own-leaving').textContent).toMatch(/leaves by itself/);
    expect(screen.getByTestId('v2-own-cancel')).toBeEnabled();
    expect(screen.queryByTestId('v2-money-hold')).toBeNull();
  });

  it('a held withdrawal keeps the hold\'s block: the same address once a deposit of another wallet is in its hold', async () => {
    const HELD_AGAIN = guard({ hold: view({ others: 2, held: 2 }), ownExit: 'own', exitHeld: true, reasons: [{ code: 'payee-edge', blocking: true, crowd: 1, detail: 'x' }, { code: 'fresh-money', blocking: true, detail: 'x' }] });
    renderSend(fakeWallet({ guards: [HELD_AGAIN] }), ADDRESS, '0.5', signer);
    await screen.findByTestId('v2-money-hold');
    expect(screen.getByTestId('v2-money-hold-title').textContent).toBe(h.send.heldTitleOwn);
    for (const id of ['v2-guard-hold', 'v2-own-withdraw']) expect(screen.queryByTestId(id)).toBeNull();
    expect(document.body.textContent).not.toContain(h.own.exempt.replace('{minutes}', String(OWN_EXIT_CAP_MAX_SECONDS / 60)));
  });
});

describe('the own withdrawal of money past its hold: the exit guard and its limit (D49, point 84)', () => {
  it('held with the public crowd at or above its threshold: no sentence with the two numbers, no "N of 40", the limit in minutes from pool-core', async () => {
    const OWN = guard({ crowd: 26, threshold: 20, waitSeconds: 700, reasons: [{ code: 'timing', blocking: true, crowd: 26, detail: 'x' }] });
    const w = fakeWallet({ guards: [OWN] });
    renderSend(w, ADDRESS, '0.5', signer);
    const line = await screen.findByTestId('v2-guard-hold');
    // copy review M5: one sentence, with the limit read from pool-core; no "expected wait", no "few wallets entered"
    // (false here: the public crowd is above its threshold), and "nothing was sent" said once
    expect(line.textContent).toBe(h.own.held.replace('{minutes}', String(OWN_EXIT_CAP_MAX_SECONDS / 60)));
    expect(line.textContent).not.toContain('26');
    expect(line.textContent).not.toContain('20');
    expect(screen.queryByTestId('v2-hold-line')).toBeNull();
    expect(screen.queryByTestId('v2-money-hold')).toBeNull();
    expect(screen.queryByTestId('v2-own-cap')).toBeNull();
    expect(screen.getByTestId('v2-own-withdraw')).toBeEnabled();
  });

  it('the same hold on a payout to an address paid before (security review H1): it is not called "your own wallet"; after a received payment the exits notice still shows', async () => {
    const LINKED = guard({ crowd: 26, threshold: 20, waitSeconds: 700, ownExit: 'linked', reasons: [{ code: 'exit-crowd', blocking: true, crowd: 2, detail: 'x' }] });
    renderSend(fakeWallet({ guards: [LINKED] }), ADDRESS, '0.5', signer);
    const line = await screen.findByTestId('v2-guard-hold');
    expect(line.textContent).toBe(h.own.heldLinked.replace('{minutes}', String(OWN_EXIT_CAP_MAX_SECONDS / 60)));
    expect(line.textContent).not.toMatch(/your own wallet/);
    expect(screen.getByTestId('v2-own-cap').textContent).toBe(s.ownCapExits);
  });
  it('held with the crowd under its threshold: the sentence of point 84, as before', async () => {
    const OWN = guard({ crowd: 3, threshold: 20, waitSeconds: 700, reasons: [{ code: 'crowd', blocking: true, crowd: 3, detail: 'x' }] });
    renderSend(fakeWallet({ guards: [OWN] }), ADDRESS, '0.5', signer);
    expect((await screen.findByTestId('v2-guard-hold')).textContent).toContain(s.hold.replace('{entered}', s.enteredMany.replace('{n}', '3')).replace('{threshold}', '20'));
  });
});

describe('Add money from a one-time address, the default route (the correctness review\'s missing case)', () => {
  const source = { address: '', sendDeposit: vi.fn(), oneTimeKeys: {} } as unknown as DepositSigner;
  const fundingOf = (stop: () => void) => ({ address: 'OneTimeAddress1111111111111111111111111111111', need: 10_100_000n, door: 10_000_000n, held: 0n, state: 'waiting' as const, ask: 10_100_000n, url: null, stop });
  function setting() {
    const w = fakeWallet({ ready: 0n });
    let fail: (e: unknown) => void = () => {};
    w.deposit.mockImplementationOnce((() => new Promise<string>((_ok, no) => { fail = no; })) as never);
    const stop = vi.fn(() => fail(Object.assign(new Error('the funding was stopped'), { code: 'funding-stopped' })));
    const ui = (funding: ReturnType<typeof fundingOf> | null) => (
      <PayV2Context.Provider value={{ wallet: w, depositSigner: signer, oneTimeDeposit: { source, funding, resume: vi.fn() } }}>
        <AddMoney empty />
      </PayV2Context.Provider>
    );
    return { w, stop, ui };
  }
  const press = () => fireEvent.click(within(screen.getByTestId('v2-add-money')).getByRole('button', { name: h.add.button }));

  it('the deposit goes from the one-time address, after the hold\'s words; "use my wallet" while the address waits ends that wait with no failure line, and the next press deposits from the wallet', async () => {
    const { w, stop, ui } = setting();
    const r = render(ui(null));
    fireEvent.change(screen.getByLabelText(en.v2.topup.amountLabel), { target: { value: '0.01' } });
    expect(screen.getByTestId('v2-add-held').textContent).toContain(h.add.length);
    await act(async () => press());
    expect(w.deposit).toHaveBeenCalledTimes(1);
    expect((w.deposit.mock.calls[0] as unknown[])[1]).toBe(source);
    // the address waits for its funding
    r.rerender(ui(fundingOf(stop)));
    expect(screen.getByTestId('v2-funding')).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByTestId('v2-funding-use-wallet')));
    expect(stop).toHaveBeenCalledTimes(1);
    await act(async () => {});
    expect(r.container.querySelector('.text-p01-red')).toBeNull();
    expect(r.container.textContent).not.toContain(en.v2.topup.failed.replace('{reason}', '').trim());
    expect(screen.queryByTestId('v2-funding')).toBeNull();
    // the same amount, now from the connected wallet
    r.rerender(ui(null));
    await act(async () => press());
    expect(w.deposit).toHaveBeenCalledTimes(2);
    expect((w.deposit.mock.calls[1] as unknown[])[1]).toBe(signer);
  });

  it('"Stop" is not a change of route: the deposit says it stopped', async () => {
    const { w, stop, ui } = setting();
    const r = render(ui(null));
    fireEvent.change(screen.getByLabelText(en.v2.topup.amountLabel), { target: { value: '0.01' } });
    await act(async () => press());
    r.rerender(ui(fundingOf(stop)));
    await act(async () => fireEvent.click(screen.getByTestId('v2-funding-stop')));
    expect(stop).toHaveBeenCalledTimes(1);
    await act(async () => {});
    expect(r.container.querySelector('.text-p01-red')).not.toBeNull();
    expect(w.deposit).toHaveBeenCalledTimes(1);
  });
});

describe('Send follows money added elsewhere (correctness review L6)', () => {
  it('a ready payment typed on Send, then a deposit from the Add money tab: the held block shows at once, with its queue button, and no Send button', async () => {
    const HELD_NOW = guard({ hold: view({ others: 0 }), reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] });
    const w = fakeWallet({ guards: [SENDS, HELD_NOW] });
    renderSend(w);
    const button = await screen.findByRole('button', { name: s.button });
    await waitFor(() => expect(button).toBeEnabled());
    expect(w.planPayment).toHaveBeenCalledTimes(1);
    // an event that changes no hold plans nothing again (a sync, a note that matured)
    await act(async () => w.emit('noteReady'));
    await act(async () => w.emit('maturity'));
    expect(w.planPayment).toHaveBeenCalledTimes(1);
    // money added on the other tab
    await act(async () => w.emit('depositSent'));
    expect(w.planPayment).toHaveBeenCalledTimes(2);
    expect(await screen.findByTestId('v2-money-hold')).toBeInTheDocument();
    expect(screen.getByTestId('v2-hold-queue')).toBeEnabled();
    expect(screen.queryByRole('button', { name: s.button })).toBeNull();
    expect(w.send).not.toHaveBeenCalled();
  });

  it('never during a send: the payment in flight is not planned again by a deposit event', async () => {
    const w = fakeWallet({ guards: [SENDS] });
    let land: (r: { planId: string; attempts: number; slot: bigint }) => void = () => {};
    w.send.mockImplementationOnce(() => new Promise((ok) => { land = ok; }));
    renderSend(w);
    const button = await screen.findByRole('button', { name: s.button });
    await waitFor(() => expect(button).toBeEnabled());
    await act(async () => fireEvent.click(button));
    await act(async () => w.emit('depositConfirmed'));
    expect(w.planPayment).toHaveBeenCalledTimes(1);
    await act(async () => land({ planId: 'pay', attempts: 1, slot: 4242n }));
    await act(async () => w.emit('depositConfirmed'));
    expect(w.planPayment).toHaveBeenCalledTimes(1);
  });
});

describe('"Add money", the first step (D45)', () => {
  it('an empty private balance opens on Add money, which says before the deposit that money just added is held, with no fixed end', async () => {
    renderApp({ wallet: fakeWallet({ ready: 0n }), depositSigner: signer });
    await waitFor(() => expect(activeTab()).toBe(h.add.tab));
    const card = screen.getByTestId('v2-add-money');
    expect(card.textContent).toContain(h.add.title);
    expect(screen.getByTestId('v2-add-empty').textContent).toBe(h.add.emptyHint);
    const held = screen.getByTestId('v2-add-held');
    expect(held.textContent).toContain(h.add.how.replace('{of}', '40'));
    expect(held.textContent).toContain(h.add.length);
    for (const k of ['whole', 'force', 'request'] as const) expect(held.textContent).toContain(h.add[k]);
    // D50: taking money back is held the same way; no minutes are promised before the deposit
    expect(held.textContent).toMatch(/to pay someone or to go to another wallet of yours/);
    expect(screen.getByTestId('v2-add-own-exit').textContent).toBe(h.add.ownExit);
    expect(screen.getByTestId('v2-add-own-exit').textContent).not.toMatch(/\d|minutes/);
    // D60: the one exception right after it, with the exit guard's limit read from pool-core
    expect(screen.getByTestId('v2-add-own-exit-back').textContent).toBe(h.add.ownExitBack.replace('{minutes}', String(OWN_EXIT_CAP_MAX_SECONDS / 60)));
    // the words come before the button that deposits
    // copy review L7: on this tab the button says what the tab says
    const button = within(card).getByRole('button', { name: h.add.button });
    expect(held.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.textContent).toContain(h.add.publicLine);
    expect(card.textContent).not.toContain(en.v2.topup.publicLine);
    // the queue's short line (D63; it said "you can always send at once" before D64) is not under the fold (copy
    // review L2); an empty balance has nothing to hold again
    expect(held.querySelector('details')!.textContent).not.toContain(h.add.forceShort);
    expect(held.textContent).toContain(h.add.forceShort);
    expect(screen.queryByTestId('v2-add-rehold')).toBeNull();
  });

  it('copy review H4: with money in the balance, Add money says above the amount field, unfolded, that adding more holds the whole balance again', async () => {
    const amountField = () => screen.getByTestId('v2-add-money').querySelector('input')!;
    // money that is ready to pay now
    const ready = fakeWallet({ ready: 2n * SOL });
    const r = renderApp({ wallet: ready, depositSigner: signer });
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: h.add.tab }));
    let line = screen.getByTestId('v2-add-rehold');
    expect(line.textContent).toBe(h.add.reHoldReady);
    expect(line.closest('details')).toBeNull();
    expect(line.compareDocumentPosition(amountField()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    r.unmount();
    // money that is held already: the other sentence (the first would be false)
    const heldNow = fakeWallet({ ready: 2n * SOL, money: view({ others: 3 }) });
    renderApp({ wallet: heldNow, depositSigner: signer });
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: h.add.tab }));
    line = screen.getByTestId('v2-add-rehold');
    expect(line.textContent).toBe(h.add.reHoldHeld);
    expect(line.textContent).not.toContain(h.add.reHoldReady);
  });

  it('a balance that holds money opens on Send, and Add money stays the first tab; the tab never moves by itself afterwards', async () => {
    const w = fakeWallet({ ready: 2n * SOL });
    const { container } = renderApp({ wallet: w, depositSigner: signer });
    await act(async () => {});
    expect(activeTab()).toBe(en.v2.app.tabSend);
    expect([...container.querySelectorAll('.styx-app-tab')].map((b) => b.textContent)).toEqual([h.add.tab, en.v2.app.tabSend, en.v2.app.tabReceive]);
    expect(screen.queryByTestId('v2-add-money')).toBeNull();
    // the balance empties later (a payment left): the tab stays where it is
    w.balance.mockImplementation(() => ({ totalLamports: 0n, v1: { notes: [], lamports: 0n }, v2: { ready: 0n, maturing: [], lamports: 0n }, backup: { backedLamports: 0n, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false } }));
    await act(async () => w.emit());
    expect(activeTab()).toBe(en.v2.app.tabSend);
    fireEvent.click(screen.getByRole('button', { name: h.add.tab }));
    expect(screen.getByTestId('v2-add-money')).toBeInTheDocument();
    expect(screen.queryByTestId('v2-add-empty')).toBeNull();
  });

  it('a balance not known yet (no core, or the first sync still running) opens on Send and moves once, when it is known empty', async () => {
    let synced = false;
    const w = fakeWallet({ ready: 0n });
    (w as unknown as { syncState: () => unknown }).syncState = () => ({ phase: synced ? 'synced' : 'syncing', done: 0, total: null, startedAt: 1, everSynced: synced, error: null });
    renderApp({ wallet: w, depositSigner: signer });
    await act(async () => {});
    expect(activeTab()).toBe(en.v2.app.tabSend);
    synced = true;
    await act(async () => w.emit('syncState'));
    expect(activeTab()).toBe(h.add.tab);
  });

  it('correctness review L5: a payment typed on Send before the balance is known makes Send the user\'s tab: it does not move to Add money when the first sync ends empty', async () => {
    let synced = false;
    const w = fakeWallet({ ready: 0n });
    (w as unknown as { syncState: () => unknown }).syncState = () => ({ phase: synced ? 'synced' : 'syncing', done: 0, total: null, startedAt: 1, everSynced: synced, error: null });
    renderApp({ wallet: w, depositSigner: signer });
    await act(async () => {});
    expect(activeTab()).toBe(en.v2.app.tabSend);
    fireEvent.input(screen.getByLabelText(s.amountLabel), { target: { value: '0.5' } });
    synced = true;
    await act(async () => w.emit('syncState'));
    expect(activeTab()).toBe(en.v2.app.tabSend);
    expect((screen.getByLabelText(s.amountLabel) as HTMLInputElement).value).toBe('0.5');
  });

  it('the most the hold can ask for is the wallet\'s own figure, and pool-core\'s constant until a balance is open', () => {
    const w = fakeWallet({ money: view({ state: 'ready', of: 20, others: 20, held: 0 }) });
    const r = render(
      <PayV2Context.Provider value={{ wallet: w, depositSigner: signer }}>
        <AddMoney />
      </PayV2Context.Provider>,
    );
    expect(screen.getByTestId('v2-add-held').textContent).toContain(h.add.how.replace('{of}', '20'));
    r.unmount();
    render(
      <PayV2Context.Provider value={{ wallet: null, depositSigner: null }}>
        <AddMoney />
      </PayV2Context.Provider>,
    );
    expect(screen.getByTestId('v2-add-held').textContent).toContain(h.add.how.replace('{of}', String(HOLD_COUNT_MAX)));
  });

  it('D54: the balance card says the money is held, under the amount, with no count; the count shows only once its detail is unfolded', async () => {
    renderApp({ wallet: fakeWallet({ ready: SOL, money: view({ others: 12 }) }), depositSigner: signer });
    await act(async () => {});
    const card = screen.getByTestId('v2-balance');
    expect(card.textContent).toContain('1 SOL');
    const line = screen.getByTestId('v2-balance-hold');
    expect(line.querySelector('p')!.textContent).toBe(HELD_LINE);
    // the whole page, as a screenshot or a copy of it gives it: no "12", and no "of at most"
    expect(document.body.innerHTML).not.toMatch(/\b12\b[^<]*of at most|of at most/);
    expect(line.textContent).toBe(`${HELD_LINE}${h.line.details}`);
    expect(figuresOf(line)).toEqual([]);
    fireEvent.click(screen.getByTestId('v2-balance-hold-more'));
    expect(screen.getByTestId('v2-balance-hold-count').textContent).toBe(COUNT_LINE(12));
    expect(screen.getByTestId('v2-balance-hold-detail').textContent).toContain(h.line.share);
    expect(screen.getByTestId('v2-balance-hold-detail').textContent).toContain(h.line.amountBalance);
  });
});

describe('the page gives nothing new to anyone (the receiver first)', () => {
  it('held, queued, then sent once the hold ends: nothing about the hold reaches a URL, the history, a storage, the console, the network or another window', async () => {
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'debug')];
    const fetchSpy = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchSpy);
    const beacon = vi.fn(() => true);
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    const post = vi.spyOn(window, 'postMessage');
    const parentPost = vi.spyOn(window.parent, 'postMessage');
    const push = vi.spyOn(window.history, 'pushState');
    const replace = vi.spyOn(window.history, 'replaceState');
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const href = window.location.href;
    const cookie = document.cookie;
    const title = document.title;

    const HELD = guard({ hold: view({ others: 9 }), reasons: [{ code: 'fresh-money', blocking: true, detail: 'x' }] });
    const w = fakeWallet({ guards: [HELD, HELD, HELD, SENDS], money: view({ others: 9 }) });
    Object.assign(w, { holdEstimate: vi.fn(() => ({ days: 12, able: 24 })) });
    const r = renderApp({ wallet: w, depositSigner: signer });
    fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: '0.5' } });
    fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: OPEN } });
    await screen.findByTestId('v2-money-hold');
    await act(async () => fireEvent.click(screen.getByTestId('v2-hold-queue')));
    await screen.findByTestId('v2-schedule-held');
    await act(async () => w.emit());
    await act(async () => w.emit());
    await waitFor(() => expect(w.send).toHaveBeenCalledTimes(1));

    expect(window.location.href).toBe(href);
    expect(document.cookie).toBe(cookie);
    expect(document.title).toBe(title);
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(parentPost).not.toHaveBeenCalled();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    r.unmount();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('two wallets with the same public view draw the same page, whatever their secrets: the page is a function of the view', () => {
    // the view has no room for a secret; a core that put one there (a field more) would still not reach the page
    const a = render(<HoldLine view={view({ others: 14 })} />);
    const one = a.container.innerHTML;
    a.unmount();
    const b = render(<HoldLine view={{ ...view({ others: 14, held: 3 }), k: 31, waitSeconds: 123_456, endsAt: 1_800_000_000 } as HoldView} />);
    expect(b.container.innerHTML).toBe(one);
    expect(one).not.toMatch(/31|123|1800/);
  });
});
