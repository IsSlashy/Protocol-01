"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "@/i18n";
import { canForce, FORCE_SENTENCE } from "@/lib/pay-v2/hold";

/**
 * The forced send's confirmation (founder D39): the one way a payment from money just added leaves before its hold
 * ends. The dialog says first what the user gives up (the receiver may link the payment to the deposit by time and
 * amount), then what does not change, then what waiting would do. The user ticks the exact sentence pool-core checks
 * (HOLD_FORCE_ACK, shown as it is) and presses Send now; `onConfirm` hands that sentence back, and only that value
 * lets lib/pay-v2/hold.ts forceHeldFor build the core's forceHeld.
 *
 * No dark pattern either way: the box starts unticked, the two buttons have the same style and size and are drawn the
 * same before and after the tick (repair of 2026-11-19, copy review M6: a greyed "Send now" beside a solid "Keep it
 * held" leaned toward waiting), the one that sends is not the default (Enter does nothing, Escape closes), nothing is
 * timed and nothing is said twice to push the user toward one of them. A press on Send now with the box unticked
 * sends nothing: it says "tick the box first" and moves to the box.
 *
 * For a keyboard and a screen reader (copy review M7): the title takes the focus when the dialog opens, never a
 * button; Tab stays inside the dialog; Escape closes it from anywhere; the focus goes back to what opened it; the
 * sentence is marked as English on a page in another language; the dialog is described by what the user gives up, and
 * the box by its sentence and its gloss. The page behind is inert while the dialog is open (part 4, 2026-11-19): every
 * element outside the dialog's own line of ancestors gets the `inert` attribute, so a pointer, a keyboard and a screen
 * reader's virtual cursor all stay in the dialog; what was inert before stays so, and the rest is given back when the
 * dialog closes, before the focus returns to what opened it.
 *
 * D50 (founder 2026-11-19): the same dialog for the user's own withdrawal of money just added. `kind` changes the one
 * paragraph that says who can match it: 'own', anyone who reads the chain (a withdrawal is public, there is no
 * receiver to name); 'move' (QP6), a move between two balances of the same user. `exitWaitMinutes`: the payout is of
 * the kind the exit guard can still hold after the confirmation; the dialog says so before the tick, with the core's
 * limit.
 */
const GIVE_UP = { payment: "hold.force.giveUp", own: "hold.force.giveUpOwn", move: "hold.force.giveUpMove" } as const;
/**
 * D59 (founder 2026-11-27): old money (`old`: every deposit past the whole time range, pool-core HoldView.oldMoney).
 * What sending now gives is then the amount, which narrows down who can have paid it: said as it is, never as
 * something without risk. A move between two balances of the user shows no amount to anyone: it keeps its words.
 */
const GIVE_UP_OLD = { payment: "hold.force.giveUpOld", own: "hold.force.giveUpOwnOld", move: "hold.force.giveUpMove" } as const;
/**
 * Part 5 (copy review C5): the dialog's other lines and its buttons name what is sent. They said "payment" and "Send
 * now" of a withdrawal and of a move, whose screen button says "Move it now". The sentence the user ticks is the
 * core's one sentence for every kind ("this payment"): its gloss says what "this payment" is here.
 */
const WORDS = {
  payment: { title: "hold.force.title", keep: "hold.force.keep", wait: "hold.force.wait", label: "hold.force.sentenceLabel", gloss: "hold.force.sentenceGloss", confirm: "hold.force.confirm", cancel: "hold.force.cancel" },
  own: { title: "hold.force.title", keep: "hold.force.keepOwn", wait: "hold.force.waitOwn", label: "hold.force.sentenceLabel", gloss: "hold.force.sentenceGlossOwn", confirm: "hold.force.confirm", cancel: "hold.force.cancelOwn" },
  move: { title: "hold.force.titleMove", keep: "hold.force.keepMove", wait: "hold.force.waitMove", label: "hold.force.sentenceLabelMove", gloss: "hold.force.sentenceGlossMove", confirm: "hold.force.confirmMove", cancel: "hold.force.cancelMove" },
} as const;
export default function ForceSendDialog({ afterRequest, kind = "payment", old = false, exitWaitMinutes, busy = false, onConfirm, onClose }: { afterRequest: boolean; kind?: keyof typeof GIVE_UP; old?: boolean; exitWaitMinutes?: string; busy?: boolean; onConfirm(sentence: string): void; onClose(): void }) {
  const t = useT();
  const { locale } = useLocale();
  const [ticked, setTicked] = useState(false);
  const [askTick, setAskTick] = useState(false);
  const words = WORDS[kind];
  const gloss = t(words.gloss);
  const box = useRef(null as HTMLDivElement | null);
  const title = useRef(null as HTMLParagraphElement | null);
  const tick = useRef(null as HTMLInputElement | null);
  const live = useRef({ busy, onClose });
  live.current = { busy, onClose };

  // The page behind, inert while the dialog is open: from the dialog's layer up to the body, every sibling on the way.
  // Declared before the focus effect on purpose: at close its clean-up runs first, so the opener can take the focus.
  useEffect(() => {
    const made: Element[] = [];
    for (let el: Element | null = box.current?.parentElement ?? null; el && el.parentElement && el !== document.body; el = el.parentElement) {
      for (const other of el.parentElement.children) {
        if (other === el || other.hasAttribute("inert") || other.tagName === "SCRIPT" || other.tagName === "STYLE") continue;
        other.setAttribute("inert", "");
        made.push(other);
      }
    }
    return () => {
      for (const el of made) el.removeAttribute("inert");
    };
  }, []);

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    title.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !live.current.busy) {
        e.preventDefault();
        live.current.onClose();
        return;
      }
      if (e.key !== "Tab" || !box.current) return;
      const stops = ([...box.current.querySelectorAll("input, button")] as HTMLElement[]).filter((el) => !el.hasAttribute("disabled"));
      if (stops.length === 0) return;
      const first = stops[0];
      const last = stops[stops.length - 1];
      const at = document.activeElement;
      const inside = at instanceof Node && box.current.contains(at) && at !== title.current;
      if (e.shiftKey ? !inside || at === first : !inside || at === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (opener && document.contains(opener)) opener.focus();
    };
  }, []);

  const ready = canForce({ ticked, busy });
  function confirm() {
    if (busy) return;
    if (!ready) {
      setAskTick(true);
      tick.current?.focus();
      return;
    }
    onConfirm(FORCE_SENTENCE);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" data-testid="v2-force-dialog">
      <div ref={box} className="glass w-full max-w-md space-y-3 p-6" role="dialog" aria-modal aria-labelledby="p01-v2-force-title" aria-describedby="p01-v2-force-giveup">
        <p id="p01-v2-force-title" ref={title} tabIndex={-1} className="font-display text-p01-text outline-none">
          {t(afterRequest ? "hold.force.titleAfterRequest" : words.title)}
        </p>
        <p id="p01-v2-force-giveup" className="text-sm text-p01-text" data-testid="v2-force-giveup">
          {t((old && !afterRequest ? GIVE_UP_OLD : GIVE_UP)[kind])}
        </p>
        {exitWaitMinutes && (
          <p className="text-xs text-p01-text-muted" data-testid="v2-force-exit-wait">
            {t("hold.force.exitWait").replace("{minutes}", exitWaitMinutes)}
          </p>
        )}
        <p className="text-xs text-p01-text-muted" data-testid="v2-force-keep">
          {t(words.keep)}
        </p>
        <p className="text-xs text-p01-text-muted" data-testid="v2-force-wait">
          {t(afterRequest ? "hold.force.waitAfterRequest" : words.wait)}
        </p>
        <div>
          <p className="text-xs text-p01-text-muted">{t(words.label)}</p>
          <label className="mt-1 flex items-start gap-2 text-sm text-p01-text">
            <input
              ref={tick}
              type="checkbox"
              className="mt-1"
              checked={ticked}
              disabled={busy}
              aria-describedby={gloss ? "p01-v2-force-gloss" : undefined}
              onChange={(e) => {
                setTicked(e.target.checked);
                if (e.target.checked) setAskTick(false);
              }}
              data-testid="v2-force-tick"
            />
            <span lang={locale === "en" ? undefined : "en"} data-testid="v2-force-sentence">
              {FORCE_SENTENCE}
            </span>
          </label>
          {gloss && (
            <p id="p01-v2-force-gloss" className="mt-1 text-xs text-p01-text-muted">
              {gloss}
            </p>
          )}
          {askTick && !ticked && (
            <p className="mt-1 text-xs text-p01-yellow" role="alert" data-testid="v2-force-tick-first">
              {t("hold.force.tickFirst")}
            </p>
          )}
        </div>
        <p className="text-xs text-p01-text-muted">{t("hold.force.record")}</p>
        <div className="flex flex-col gap-2 sm:flex-row">
          <button type="button" className="btn-secondary flex-1" onClick={onClose} disabled={busy} data-testid="v2-force-cancel">
            {t(afterRequest ? "hold.force.cancelAfterRequest" : words.cancel)}
          </button>
          <button type="button" className="btn-secondary flex-1" onClick={confirm} disabled={busy} aria-disabled={!ready || undefined} data-testid="v2-force-confirm">
            {t(words.confirm)}
          </button>
        </div>
      </div>
    </div>
  );
}
