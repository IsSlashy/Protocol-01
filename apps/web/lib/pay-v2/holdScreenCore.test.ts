// @vitest-environment jsdom
/**
 * The Send screen on the REAL client core's hold (hold lane, repair round of 2026-11-19; the correctness review's
 * "no web test joins a screen to the real core's hold", and "no test reloads a page with a held scheduled send").
 *
 * Every other screen test of the hold runs on a stand-in wallet whose plan returns a canned verdict. Here the screen
 * (components/pay/v2/FreeAmountSend, as shipped) is mounted over pool-core's own wallet on the simulated pool of its
 * e2e suite (real proofs, the real constants: a secret count of 1 to 40 and a secret time within 7 days). What the
 * live adapter adds between the two for these calls is a pass-through; the scheduled send's saved state is a small
 * store here, as the adapter's is.
 */
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import en from '@/i18n/en';

vi.mock('@/i18n', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const dict = (await import('@/i18n/en')).default as unknown;
  const lookup = (path: string): string => {
    let cur = dict;
    for (const part of path.split('.')) {
      if (cur == null || typeof cur !== 'object') return path;
      cur = (cur as Record<string, unknown>)[part];
    }
    return typeof cur === 'string' ? cur : path;
  };
  return { ...actual, useT: () => lookup, useLocale: () => ({ locale: 'en', setLocale: () => {}, t: lookup }) };
});

import FreeAmountSend from '@/components/pay/v2/FreeAmountSend';
import { PayV2Context } from '@/lib/pay-v2/wire';
import { resetRequestSights } from '@/lib/pay-v2/requestSight';
import type { Payee, StyxWalletView } from '@/lib/pay-v2/core';
import { HOLD_FORCE_ACK, HOLD_SPREAD_SECONDS } from '../../../../packages/pool-core/src/constants';
import { holdDraw } from '../../../../packages/pool-core/src/hold';
import { holdKey, msFromWords } from '../../../../packages/pool-core/src/keys';
import { fromHex } from '../../../../packages/pool-core/src/felt';
import { MemoryStore } from '../../../../packages/pool-core/src/vault';
import { crowd, fresh, world } from '../../../../packages/pool-core/test/world';

const SOL = 1_000_000_000n;
type W = ReturnType<typeof world>;
type M = ReturnType<W['mk']>;
const h = en.hold;
const s = en.v2.send;

const relays = (W: W, from = 0) => W.requests.slice(from).filter((r) => r.body && r.url.includes('/api/v2/relay'));
const signerOf = (W: W) => { const d = fresh(); return { address: d.toBase58(), sendDeposit: async (door: bigint, x: Uint8Array) => W.sim.deposit(d.toBytes(), door, x) }; };
async function rowAndSync(W: W, A: M) {
  W.sim.endEpoch();
  W.setClock(W.sim.unixTs + 400);
  await A.wal.sync();
}

/** the screens' view of one open core, as the live adapter gives it for these calls; `saved` is the scheduled send's row */
function viewOf(A: M, saved: { row: { to: Payee; amountLamports: string } | null }): StyxWalletView {
  const wal = A.wal;
  const v = {
    balance: () => wal.balance(),
    poolParams: () => wal.poolParams(),
    planPayment: (x: Parameters<typeof wal.planPayment>[0]) => wal.planPayment(x),
    prepare: (p: Parameters<typeof wal.prepare>[0], o?: Parameters<typeof wal.prepare>[1]) => wal.prepare(p, o),
    send: (pp: Parameters<typeof wal.send>[0], o?: { mode?: 'immediate' | 'discreet' }) => wal.send(pp, { ...o, waitLandingMs: 30_000 }),
    moneyHold: (x?: { amountLamports?: bigint }) => wal.moneyHold(x),
    requestSeen: (text: string, at?: number) => wal.requestSeen(text, at),
    createRequest: (x?: { amountLamports?: bigint }) => wal.createRequest(x),
    on: (l: (e: { kind: string }) => void) => wal.on(l as never),
    route: () => ({ oblivious: false, notice: '' }),
    syncState: () => ({ phase: 'synced', done: 0, total: null, startedAt: 1, everSynced: true, error: null }),
    scheduleStore: {
      load: async () => saved.row,
      save: async (x: { to: Payee; amountLamports: string }) => void (saved.row = x),
      clear: async () => void (saved.row = null),
    },
  };
  return v as unknown as StyxWalletView;
}

function mount(wallet: StyxWalletView) {
  return render(createElement(PayV2Context.Provider, { value: { wallet, depositSigner: null } }, createElement(FreeAmountSend)));
}
function type(amount: string, to: string) {
  fireEvent.change(screen.getByLabelText(s.amountLabel), { target: { value: amount } });
  fireEvent.change(screen.getByLabelText(s.toLabel), { target: { value: to } });
}
const lineOf = (testid: string) => screen.getByTestId(testid).querySelector('p')!.textContent;
const heldLine = (n: number) => h.line.held.replace('{n}', String(n)).replace('{of}', '40');

afterEach(() => {
  cleanup();
  resetRequestSights();
});

describe('the Send screen on the real core\'s hold', () => {
  it('money just added: the screen shows the core\'s own public count and proves nothing; "Send now" behind the dialog is the core\'s forced send, it lands once, and the device keeps the fact', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    await A.wal.create();
    await B.wal.create();
    await A.wal.deposit(SOL, signerOf(W));
    // five other wallets add money after it; one row holds everything
    crowd(W.sim, 5);
    await rowAndSync(W, A);
    // a request first seen more than an hour after the deposit: the hold alone holds this payment
    W.sim.unixTs += 7_200;
    await rowAndSync(W, A);
    const { text } = await B.wal.createRequest({});
    const before = W.requests.length;
    mount(viewOf(A, { row: null }));
    type('0.3', text);
    expect(await screen.findByTestId('v2-money-hold')).toBeTruthy();
    // the count on screen is the one the core counted (5 others), and the draw is nowhere
    expect(A.wal.moneyHold({ amountLamports: 300_000_000n })).toMatchObject({ state: 'held', others: 5, of: 40, afterRequest: false });
    expect(lineOf('v2-hold-line')).toBe(heldLine(5));
    expect(screen.queryByRole('button', { name: s.button })).toBeNull();
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(A.events.some((e) => e.kind === 'proofStarted')).toBe(false);
    expect(relays(W, before)).toHaveLength(0);

    // the dialog: unticked, a press on "Send now" sends nothing
    fireEvent.click(screen.getByTestId('v2-hold-now'));
    fireEvent.click(screen.getByTestId('v2-force-confirm'));
    expect(screen.getByTestId('v2-force-tick-first')).toBeTruthy();
    expect(screen.getByTestId('v2-force-sentence').textContent).toBe(HOLD_FORCE_ACK);
    fireEvent.click(screen.getByTestId('v2-force-tick'));
    await act(async () => fireEvent.click(screen.getByTestId('v2-force-confirm')));
    // the core proved and sent it, forced: one payment at the relayer, the sent card, the device's record
    await waitFor(() => expect(document.body.textContent).toContain(s.sentTitle), { timeout: 60_000 });
    expect(relays(W, before)).toHaveLength(1);
    expect(A.events.filter((e) => e.kind === 'holdForced')).toHaveLength(1);
    const forcedPlan = A.events.find((e) => e.kind === 'holdForced') as { planId: string };
    const log = JSON.parse(new TextDecoder().decode((await A.storage.get('wallet:hold-log'))!)) as { planId: string; reason: string }[];
    expect(log.map((e) => e.planId)).toEqual([forcedPlan.planId]);
    expect(log[0].reason).toMatch(/Send: the user ticked the sentence/);
    // "Send another", the same payment typed again: held again, and nothing more leaves (reviews C1, C2 on the real core)
    fireEvent.click(screen.getByRole('button', { name: s.another }));
    // (a row later, so that the change of the first payment is spendable)
    await act(async () => { await rowAndSync(W, A); });
    type('0.3', (await B.wal.createRequest({})).text);
    expect(await screen.findByTestId('v2-money-hold')).toBeTruthy();
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(relays(W, before)).toHaveLength(1);
    expect(A.events.filter((e) => e.kind === 'holdForced')).toHaveLength(1);
  }, 600_000);

  it('money added after the request was on screen: the request line with no count, no "wait" button; and the core kept the first sight', async () => {
    const W = world();
    const A = W.mk();
    const B = W.mk();
    await A.wal.create();
    await B.wal.create();
    await A.wal.deposit(SOL, signerOf(W));
    crowd(W.sim, 40);
    W.sim.unixTs += HOLD_SPREAD_SECONDS;
    await rowAndSync(W, A);
    const { text } = await B.wal.createRequest({});
    const r = mount(viewOf(A, { row: null }));
    type('0.3', text);
    // old money: ready, the Send button, no hold
    await waitFor(() => expect((screen.getByRole('button', { name: s.button }) as HTMLButtonElement).disabled).toBe(false), { timeout: 60_000 });
    expect(screen.queryByTestId('v2-money-hold')).toBeNull();
    const seen = A.wal.requestSeen(text);
    // the user adds money (the other tab), and the chain moves on by a week and 40 wallets
    await act(async () => { await A.wal.deposit(SOL, signerOf(W)); });
    crowd(W.sim, 40);
    W.sim.unixTs += HOLD_SPREAD_SECONDS;
    await act(async () => { await rowAndSync(W, A); });
    // correctness review L6: the screen planned again at the deposit; it is held for this request, whatever the wait
    expect(await screen.findByTestId('v2-money-hold')).toBeTruthy();
    expect(lineOf('v2-hold-line')).toBe(h.line.afterRequest);
    expect(screen.getByTestId('v2-hold-line').textContent).toContain(h.line.afterRequestWays);
    expect(screen.getByTestId('v2-hold-line').querySelector('details')).toBeNull();
    expect(screen.getByTestId('v2-hold-line').textContent).not.toMatch(/\d/);
    expect(screen.queryByTestId('v2-hold-wait')).toBeNull();
    expect(screen.getByTestId('v2-hold-now')).toBeTruthy();
    expect(screen.queryByTestId('v2-request-time')).toBeNull();
    expect(A.wal.requestSeen(text)).toBe(seen);
    // another receiver's request, first seen now: the same money pays it at once
    r.unmount();
    mount(viewOf(A, { row: null }));
    type('0.3', (await B.wal.createRequest({})).text);
    await waitFor(() => expect((screen.getByRole('button', { name: s.button }) as HTMLButtonElement).disabled).toBe(false), { timeout: 60_000 });
    expect(screen.queryByTestId('v2-money-hold')).toBeNull();
  }, 600_000);
});

describe('a page reloaded with a held scheduled send', () => {
  it('"Wait for the hold to end", the page closed, the balance opened again on the same device: it is still held and nothing left; once the secret count and time are there it leaves by itself, unforced, once', async () => {
    const W = world();
    const storage = new MemoryStore();
    const saved: { row: { to: Payee; amountLamports: string } | null } = { row: null };
    const A = W.mk({ storage });
    const B = W.mk();
    const { words } = await A.wal.create();
    await B.wal.create();
    await A.wal.deposit(SOL, signerOf(W));
    await rowAndSync(W, A);
    const x = fromHex(A.wal.vault().all().find((v) => v.type === 'deposit')!.data.x);
    const draw = holdDraw(holdKey(msFromWords(words)), x);
    W.sim.unixTs += 7_200;
    await rowAndSync(W, A);
    const { text } = await B.wal.createRequest({});
    const before = W.requests.length;
    const first = mount(viewOf(A, saved));
    type('0.3', text);
    await act(async () => fireEvent.click(await screen.findByTestId('v2-hold-wait')));
    expect(await screen.findByTestId('v2-schedule-held')).toBeTruthy();
    expect(screen.getByTestId('v2-schedule-note').textContent).toBe(h.send.waitNote);
    expect(saved.row).toEqual({ to: { kind: 'request', text }, amountLamports: '300000000' });
    // the page is closed
    first.unmount();
    expect(relays(W, before)).toHaveLength(0);

    // a day later the balance is opened again on this device (a new wallet object, the same storage): one other wallet
    // short of the secret count, with the time long over
    crowd(W.sim, draw.k - 1);
    W.sim.unixTs += 2 * HOLD_SPREAD_SECONDS;
    const A2 = W.mk({ storage });
    await A2.wal.unlock();
    await rowAndSync(W, A2);
    mount(viewOf(A2, saved));
    // nothing was typed: the saved send resumes by itself, still held, with the count of this moment
    const held = await screen.findByTestId('v2-schedule-held');
    // (part 5, D59: two ranges after the deposit the money is old, and the line says that the amount is what holds it;
    // still no figure, the count is under the fold)
    expect(held.querySelector('p')!.textContent).toBe(h.line.heldOld);
    expect(screen.getByTestId('v2-schedule-state').textContent).toContain(h.send.waiting);
    expect(screen.getByTestId('v2-schedule-cancel')).toBeTruthy();
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(relays(W, before)).toHaveLength(0);
    expect(saved.row).not.toBeNull();

    // the wallet that completes the secret count adds money; the next sync wakes the send and it leaves
    crowd(W.sim, 1);
    await act(async () => { await rowAndSync(W, A2); });
    await waitFor(() => expect(document.body.textContent).toContain(s.sentTitle), { timeout: 60_000 });
    expect(relays(W, before)).toHaveLength(1);
    expect(A2.events.some((e) => e.kind === 'holdForced')).toBe(false);
    await waitFor(() => expect(saved.row).toBeNull());
    // and a second reload finds nothing to resume
    cleanup();
    mount(viewOf(A2, saved));
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(screen.queryByTestId('v2-schedule-held')).toBeNull();
    expect(relays(W, before)).toHaveLength(1);
  }, 600_000);
});
