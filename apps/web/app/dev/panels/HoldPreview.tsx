"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { PayV2Context } from "@/lib/pay-v2/wire";
import type { GuardVerdict, HoldView, PaymentPlan, StyxWalletView } from "@/lib/pay-v2/core";
import AddMoney from "@/components/pay/v2/AddMoney";
import FreeAmountSend from "@/components/pay/v2/FreeAmountSend";
import ForceSendDialog from "@/components/pay/v2/ForceSendDialog";
import HeldMove from "@/components/pay/v2/HeldMove";
import HoldLine, { BalanceHold } from "@/components/pay/v2/HoldLine";

/**
 * /dev/panels?only=hold and ?only=hold-dialog: DESIGN PREVIEW ONLY, development builds only (the page itself answers
 * notFound() in production). The screens of the hold on money just added (hold part 2) can only be reached in the
 * real app with a private balance that holds a fresh deposit, which no screenshot tool has. Each one is mounted here
 * on a stand-in wallet: fixed answers, no key, no network, nothing that can move funds (its deposit, prepare and send
 * never resolve to anything real and are never called by a preview that is only looked at).
 */

const SOL = 1_000_000_000n;
const ADDRESS = "7gWpzSZALYz3Um8G7yUxaT6Av2tvw1Cn6VAhSZSB6QmU";
/** an open Styx request (it names no amount): a payment to someone else */
const OPEN_REQUEST = (() => {
  const raw = Uint8Array.from({ length: 233 }, (_, i) => (i === 0 ? 1 : 7));
  raw.fill(0, 217, 225);
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
})();

const view = (o: Partial<HoldView> = {}): HoldView => ({ state: "held", others: 7, of: 40, held: 1, afterRequest: false, ...o });
const READY = view({ state: "ready", others: 40, held: 0 });

function standIn(o: { ready: bigint; guard: GuardVerdict; money: HoldView; scheduled?: boolean; plan?: Partial<PaymentPlan> }): StyxWalletView {
  const never = () => new Promise<never>(() => {});
  return {
    // a scheduled send saved before a reload: the Send screen resumes it by itself (here: held)
    ...(o.scheduled
      ? { scheduleStore: { load: async () => ({ to: { kind: "request" as const, text: OPEN_REQUEST }, amountLamports: "500000000" }), save: async () => {}, clear: async () => {} } }
      : {}),
    twoDoorReach: () => 5n * SOL,
    oneDoorReach: () => 5n * SOL,
    balance: () => ({
      totalLamports: o.ready,
      v1: { notes: [], lamports: 0n },
      v2: { ready: o.ready, maturing: [], lamports: o.ready },
      backup: { backedLamports: o.ready, unbackedLamports: 0n, notInOnlineCopyLamports: 0n, lastBackupAt: null, warning: false, blockNewNotes: false },
    }),
    poolParams: () => ({ F: 650_000n, V_min: 2_250_000n, V_exit: 1_600_000n, C_note: 10n * SOL, doors: [SOL, 500_000_000n, 100_000_000n, 10_000_000n, 5_000_000n] }),
    planPayment: (p) => ({ id: "pay:preview", route: { route: "v2" }, amount: p.amountLamports, to: p.to, guard: o.guard, fee: 650_000n, abandonLamports: 0n, ...(o.plan ?? {}) }) as PaymentPlan,
    exitDiluted: never,
    prepare: never,
    send: never,
    createRequest: never,
    deposit: never,
    planPaymentTopUp: () => [500_000_000n],
    planDeposit: (x) => ({ pieces: [x.targetLamports], spreadSeconds: [0] }),
    moneyHold: () => o.money,
    requestSeen: () => 0,
    withdraw: never,
    on: () => () => {},
  };
}

const HELD: GuardVerdict = { verdict: "hold", crowd: 3, threshold: 20, reasons: [], waitSeconds: null, youngNote: false, hold: view() };
const AFTER: GuardVerdict = { ...HELD, hold: view({ afterRequest: true }) };
const OWN: GuardVerdict = { verdict: "hold", crowd: 26, threshold: 20, reasons: [{ code: "timing", blocking: true, crowd: 26, detail: "" }], waitSeconds: 700, youngNote: false, ownExit: "own" };
const LINKED: GuardVerdict = { ...OWN, ownExit: "linked" };
// D50: the user's own withdrawal of money just added, under the hold (and the exit guard holds it too)
const OWN_HELD: GuardVerdict = { ...HELD, ownExit: "own", exitHeld: true, reasons: [{ code: "timing", blocking: true, crowd: 4, detail: "" }] };
const SEND: GuardVerdict = { verdict: "send", crowd: 41, threshold: 20, reasons: [], waitSeconds: 0, youngNote: false, hold: READY };
// part 5. D60: a withdrawal to the wallet that made the deposit (not held by the hold; the exit guard's screen)
const EXEMPT: GuardVerdict = { verdict: "hold", crowd: 1, threshold: 20, reasons: [{ code: "payee-edge", blocking: true, crowd: 1, detail: "" }], waitSeconds: 700, youngNote: true, hold: READY, holdExempt: "deposit-wallet", ownExit: "own" };
// D59: old money held by its amount; review F1: a payout to an address this balance paid before
const OLD: GuardVerdict = { ...HELD, hold: view({ others: 0, oldMoney: true }) };
const signer = { address: ADDRESS, sendDeposit: () => new Promise<string>(() => {}) };

function On({ wallet, deposit, children }: { wallet: StyxWalletView; deposit?: boolean; children: ReactNode }) {
  return <PayV2Context.Provider value={{ wallet, depositSigner: deposit ? signer : null }}>{children}</PayV2Context.Provider>;
}

/** every fold inside it opened, so a screenshot shows the folded words too (the hold line's fold is a button, D54) */
function Unfolded({ children }: { children: ReactNode }) {
  const box = useRef(null as HTMLDivElement | null);
  // each fold button is pressed once (a development build runs an effect twice: two presses would fold it again)
  const pressed = useRef(new WeakSet<Element>());
  useEffect(() => {
    for (const d of box.current?.querySelectorAll("details") ?? []) d.open = true;
    for (const b of box.current?.querySelectorAll<HTMLButtonElement>('button[aria-expanded="false"]') ?? []) {
      if (pressed.current.has(b)) continue;
      pressed.current.add(b);
      b.click();
    }
  });
  return <div ref={box}>{children}</div>;
}

/** the sections of ?only=hold, as [title, node] for the page's own `section` */
export function holdSections(): [string, ReactNode][] {
  return [
    [
      "hold · the balance card's line, default state (held, no count: D54)",
      <On key="b" wallet={standIn({ ready: SOL, guard: SEND, money: view({ others: 12 }) })}>
        <div className="card p-4">
          <p className="text-xs uppercase tracking-wider text-p01-text-muted">Private balance</p>
          <p className="mt-1 font-mono text-2xl text-p01-text">1 SOL</p>
          <BalanceHold />
        </div>
      </On>,
    ],
    [
      "hold · Add money, the first step (empty balance)",
      <On key="a" wallet={standIn({ ready: 0n, guard: SEND, money: READY })} deposit>
        <AddMoney empty />
      </On>,
    ],
    [
      "hold · Add money with money ready to pay (the whole balance is held again)",
      <On key="a2" wallet={standIn({ ready: SOL, guard: SEND, money: READY })} deposit>
        <AddMoney />
      </On>,
    ],
    [
      "hold · Add money with a balance already held, the folded words opened",
      <On key="a3" wallet={standIn({ ready: SOL, guard: HELD, money: view({ others: 3 }) })} deposit>
        <Unfolded>
          <AddMoney />
        </Unfolded>
      </On>,
    ],
    [
      "hold · the hold line unfolded (the count, the warning, the amount sentence of a payment), and the request case",
      <div key="l" className="space-y-3">
        <Unfolded>
          <HoldLine view={view({ others: 12 })} payment />
        </Unfolded>
        <HoldLine view={view({ afterRequest: true })} payment />
      </div>,
    ],
    [
      "hold · Send, scheduled and held (a saved send resumed after a reload)",
      <On key="sc" wallet={standIn({ ready: 2n * SOL, guard: HELD, money: view(), scheduled: true })}>
        <FreeAmountSend />
      </On>,
    ],
    [
      "hold · Send that adds money first, to an address (it leaves by itself once the hold ends)",
      <On key="oa" wallet={standIn({ ready: 0n, guard: SEND, money: READY })} deposit>
        <FreeAmountSend initialTo={"9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"} initialAmount="0.5" />
      </On>,
    ],
    [
      "hold · a payout to an address paid before, held by the exit guard alone",
      <On key="lk" wallet={standIn({ ready: 2n * SOL, guard: LINKED, money: READY })} deposit>
        <FreeAmountSend initialTo={"9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"} initialAmount="0.5" />
      </On>,
    ],
    [
      "hold · Send, held (default state, no count)",
      <On key="s" wallet={standIn({ ready: 2n * SOL, guard: HELD, money: view() })}>
        <FreeAmountSend initialTo={OPEN_REQUEST} initialAmount="0.5" />
      </On>,
    ],
    [
      "hold · Send, money added after the request",
      <On key="r" wallet={standIn({ ready: 2n * SOL, guard: AFTER, money: view() })}>
        <FreeAmountSend initialTo={OPEN_REQUEST} initialAmount="0.5" />
      </On>,
    ],
    [
      "hold · Send that adds money first (said before the deposit)",
      <On key="o" wallet={standIn({ ready: 0n, guard: SEND, money: READY })} deposit>
        <FreeAmountSend initialTo={OPEN_REQUEST} initialAmount="0.5" />
      </On>,
    ],
    [
      "hold · the own withdrawal of money past its hold, held by the exit guard (D49, point 84)",
      <On key="w" wallet={standIn({ ready: 2n * SOL, guard: OWN, money: READY })} deposit>
        <FreeAmountSend initialTo={ADDRESS} initialAmount="0.5" />
      </On>,
    ],
    [
      "hold · the own withdrawal of money just added, under the hold (D50)",
      <On key="wh" wallet={standIn({ ready: 2n * SOL, guard: OWN_HELD, money: view() })} deposit>
        <FreeAmountSend initialTo={ADDRESS} initialAmount="0.5" />
      </On>,
    ],
    [
      "hold · a move between the user's balances that the hold holds (QP6), and the balance card's line unfolded",
      <div key="mv" className="space-y-3">
        <div className="styx-tool-row">
          <div className="min-w-0 space-y-2">
            <p className="styx-tool-title">Bring in another private balance</p>
            <HeldMove hold={view({ others: 6 })} onForce={() => {}} onStop={() => {}} testid="preview-held-move" />
          </div>
        </div>
        <On wallet={standIn({ ready: SOL, guard: SEND, money: view({ others: 12 }) })}>
          <Unfolded>
            <div className="card p-4">
              <p className="text-xs uppercase tracking-wider text-p01-text-muted">Private balance</p>
              <p className="mt-1 font-mono text-2xl text-p01-text">1 SOL</p>
              <BalanceHold />
            </div>
          </Unfolded>
        </On>
      </div>,
    ],
    // ---- part 5 (2026-11-27)
    [
      "hold · D60: a withdrawal to the wallet that made the deposit, not held (the exit guard's screen, no count)",
      <On key="ex" wallet={standIn({ ready: 2n * SOL, guard: EXEMPT, money: view({ others: 3 }) })} deposit>
        <FreeAmountSend initialTo={ADDRESS} initialAmount="0.5" />
      </On>,
    ],
    [
      "hold · D59: old money held by its amount, default state, and its line unfolded",
      <div key="old" className="space-y-3">
        <On wallet={standIn({ ready: 2n * SOL, guard: OLD, money: READY })}>
          <FreeAmountSend initialTo={OPEN_REQUEST} initialAmount="1.5" />
        </On>
        <Unfolded>
          <HoldLine view={view({ others: 0, oldMoney: true })} payment alone />
        </Unfolded>
      </div>,
    ],
    [
      "hold · review F1: the unfolded detail for an address this balance paid before (the total is counted)",
      <Unfolded key="sum">
        <HoldLine view={view({ others: 0, summed: true })} payment />
      </Unfolded>,
    ],
    [
      "hold · review F4: a held own withdrawal with the exact-amount warning (no withdrawal in parts is offered)",
      <On
        key="f4"
        wallet={standIn({ ready: 2n * SOL, guard: OWN_HELD, money: view(), plan: { exactExit: "not-standard", dilution: { pieces: [200_000_000n, 200_000_000n], kept: 100_000_000n, total: 400_000_000n, topUp: 0n, noOtherBalance: false } } })}
        deposit
      >
        <FreeAmountSend initialTo={ADDRESS} initialAmount="0.5" />
      </On>,
    ],
  ];
}

/** ?only=hold-dialog: the forced send's dialog, alone (it covers the page); `kind` 'own' is D50's, 'move' QP6's */
export function HoldDialogPreview({ afterRequest, kind = "payment", old = false }: { afterRequest: boolean; kind?: "payment" | "own" | "move"; old?: boolean }) {
  return <ForceSendDialog afterRequest={afterRequest} kind={kind} old={old} exitWaitMinutes={kind === "own" ? "12" : undefined} onConfirm={() => {}} onClose={() => {}} />;
}
