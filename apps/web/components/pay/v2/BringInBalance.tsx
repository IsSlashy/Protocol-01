"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { formatSol } from "@/lib/pay-v2/amount";
import { errorKey } from "@/lib/pay-v2/errors";
import { scheduleSend, type Scheduled, type ScheduleState } from "@/lib/pay-v2/scheduled";
import type { DepositSigner, StyxWalletView } from "@/lib/pay-v2/core";
import HeldMove from "./HeldMove";
import { LABEL } from "./parts";

/** a move never deposits: it moves what the other balance already holds */
const NO_DEPOSIT: DepositSigner = {
  address: "",
  funders: async () => [],
  sendDeposit: async () => {
    throw new Error("a move makes no deposit");
  },
};

type State =
  | { phase: "closed" }
  | { phase: "form"; error?: string }
  | { phase: "opening" }
  | { phase: "syncing" }
  | { phase: "ready"; wallet: StyxWalletView; run?: ScheduleState; moving?: bigint; moved: bigint }
  | { phase: "failed"; reason: string };

/** the words as typed or pasted, in any spacing or case */
const wordsOf = (text: string) => text.trim().toLowerCase().split(/\s+/).filter(Boolean);

/**
 * privacy-2026-11 fix 5 (plan review W4, the restore trap): a restore from the 24 words is refused once the balance this
 * device made by itself holds anything, so a balance kept elsewhere (another browser, an earlier device) was stranded.
 * Here its 24 words open it in this page's memory (the way the partner balances open), and its funds move into this
 * balance by private payments to requests of this balance: the scheduled send of /app, with its guard (a hold waits),
 * no deposit, one VJS at a time (pool-core moveAmount: the largest one-VJS amount with a clean change). Nothing is
 * kept on the device: the words are wiped once it is open, and the balance closes when this goes.
 *
 * QP6 (founder 2026-11-19): when the other balance's money was just added, the move is held by the hold on money just
 * added. The row then shows the hold line and "Move it now" behind the forced send's dialog (HeldMove), not the
 * generic wait. Part 6 (D63, D64): the move is queued and goes by itself, with its arrival estimate; "Move it now" sits
 * inside the hold line's unfolded detail.
 */
export default function BringInBalance() {
  const t = useT();
  const { wallet, privateBalance, partnerBalance } = usePayV2();
  const [state, setState] = useState<State>({ phase: "closed" });
  const [text, setText] = useState("");
  const opened = useRef<{ close(): void } | null>(null);
  const run = useRef<Scheduled | null>(null);
  // one move at a time, held before the first await (a double click moves once)
  const moving = useRef(false);
  const [, setTick] = useState(0);
  useEffect(
    () => () => {
      run.current?.cancel();
      opened.current?.close();
    },
    [],
  );
  if (!wallet || !privateBalance || !partnerBalance || privateBalance.signToOpen || privateBalance.cannotOpen) return null;

  async function open() {
    const words = wordsOf(text);
    if (words.length !== 24) return setState({ phase: "form", error: t("v2.restore.invalid") });
    setState({ phase: "opening" });
    let own: string[] = [];
    try {
      own = await privateBalance!.words();
      // this balance's own words: nothing to bring in
      if (own.length === words.length && own.every((w, i) => w === words[i])) return setState({ phase: "form", error: t("v2.bringIn.own") });
      const p = await partnerBalance!.open(words);
      opened.current?.close();
      opened.current = p;
      setText("");
      setState({ phase: "syncing" });
      const w = p.wallet;
      for (let i = 0; i < 900 && !(w.syncState?.().everSynced ?? true); i++) await new Promise((r) => setTimeout(r, 1_000));
      setState({ phase: "ready", wallet: w, moved: 0n });
      w.on(() => setTick((n) => n + 1));
    } catch (e) {
      const code = typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : "";
      setState(code === "invalid-words" ? { phase: "form", error: t("v2.restore.invalid") } : { phase: "failed", reason: t(errorKey(e, "generic")) });
    } finally {
      words.fill("");
      own.fill("");
    }
  }

  async function move(s: Extract<State, { phase: "ready" }>) {
    if (moving.current) return;
    const amount = s.wallet.moveAmount?.() ?? null;
    if (amount === null) return;
    moving.current = true;
    setState((cur) => (cur.phase === "ready" ? { ...cur, moving: amount, run: undefined } : cur));
    try {
      const req = await wallet!.createRequest({ amountLamports: amount });
      run.current = scheduleSend({
        wallet: s.wallet,
        signer: NO_DEPOSIT,
        to: { kind: "request", text: req.text },
        amountLamports: amount,
        pieces: [],
        // review F6: this balance made the request a moment ago, for this move: no request sight in the other one
        ownMove: true,
        onState: (st) => {
          const over = st.phase === "sent" || st.phase === "failed" || st.phase === "cancelled";
          if (over) moving.current = false;
          setState((cur) =>
            cur.phase === "ready" ? { ...cur, run: st, moved: st.phase === "sent" ? cur.moved + amount : cur.moved, moving: over ? undefined : cur.moving } : cur,
          );
        },
      });
    } catch (e) {
      moving.current = false;
      setState((cur) => (cur.phase === "ready" ? { ...cur, moving: undefined, run: { phase: "failed", error: e, deposited: false } } : cur));
    }
  }

  if (state.phase === "closed")
    return (
      <div className="styx-tool-row" data-testid="v2-bring-in">
        <div className="min-w-0 space-y-2">
          <p className="styx-tool-title">{t("v2.bringIn.title")}</p>
          <p className="styx-tool-note">{t("v2.bringIn.note")}</p>
          <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => setState({ phase: "form" })} data-testid="v2-bring-in-start">
            {t("v2.bringIn.start")}
          </button>
        </div>
      </div>
    );

  let body: ReactNode = null;
  if (state.phase === "form") {
    body = (
      <>
        <label htmlFor="p01-v2-bring-in" className={LABEL}>
          {t("v2.restore.label")}
        </label>
        <textarea
          id="p01-v2-bring-in"
          value={text}
          onChange={(e) => (setText(e.target.value), setState({ phase: "form" }))}
          rows={3}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="none"
          className="card w-full bg-p01-void px-3 py-2 font-mono text-xs text-p01-text outline-none focus:border-p01-cyan"
          data-testid="v2-bring-in-words"
        />
        {state.error && (
          <p className="styx-tool-note text-p01-red" role="alert">
            {state.error}
          </p>
        )}
        <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => void open()} disabled={!text.trim()} data-testid="v2-bring-in-open">
          {t("v2.bringIn.open")}
        </button>
      </>
    );
  } else if (state.phase === "opening" || state.phase === "syncing") {
    body = (
      <p className="styx-tool-note flex items-center gap-1.5" role="status">
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {t("v2.bringIn.reading")}
      </p>
    );
  } else if (state.phase === "failed") {
    body = (
      <>
        <p className="styx-tool-note text-p01-red">{t("v2.bringIn.failed").replace("{reason}", state.reason)}</p>
        <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => setState({ phase: "form" })}>
          {t("v2.bringIn.again")}
        </button>
      </>
    );
  } else {
    const w = state.wallet;
    const b = w.balance();
    const maturing = b.v2.maturing.reduce((s, n) => s + n.v, 0n);
    const next = w.moveAmount?.() ?? null;
    const params = w.poolParams();
    const r = state.run;
    const busy = state.moving !== undefined;
    body = (
      <>
        <p className="styx-tool-note" data-testid="v2-bring-in-balance">
          {t("v2.bringIn.holds").replace("{amount}", formatSol(b.v2.ready))}
          {maturing > 0n && ` ${t("v2.partners.maturing").replace("{amount}", formatSol(maturing))}`}
        </p>
        {state.moved > 0n && (
          <p className="styx-tool-note text-p01-cyan" data-testid="v2-bring-in-moved">
            {t("v2.partners.moved").replace("{amount}", formatSol(state.moved))}
          </p>
        )}
        {r?.phase === "failed" && <p className="styx-tool-note text-p01-red">{t("v2.bringIn.failed").replace("{reason}", t(errorKey(r.error, "sendGeneric")))}</p>}
        {busy && r?.phase === "waiting" && r.reason === "hold" ? (
          <HeldMove hold={r.hold} estimate={r.estimate} onForce={(sentence) => run.current?.forceNow(sentence, "move")} onStop={() => run.current?.cancel()} testid="v2-bring-in-held" />
        ) : busy ? (
          <p className="styx-tool-note flex items-center gap-1.5" role="status">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {r?.phase === "leaving" ? t("v2.schedule.leaving") : t("v2.partners.waiting")}
          </p>
        ) : next !== null ? (
          <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => void move(state)} data-testid="v2-bring-in-move">
            {t(state.moved > 0n ? "v2.bringIn.moveNext" : "v2.partners.sweep").replace("{amount}", formatSol(next))}
          </button>
        ) : b.v2.ready > 0n ? (
          <p className="styx-tool-note">{t("v2.partners.tooSmall").replace("{min}", formatSol(params.V_min + params.F))}</p>
        ) : null}
      </>
    );
  }
  return (
    <div className="styx-tool-row" data-testid="v2-bring-in">
      <div className="min-w-0 space-y-2">
        <p className="styx-tool-title">{t("v2.bringIn.title")}</p>
        {body}
      </div>
    </div>
  );
}
