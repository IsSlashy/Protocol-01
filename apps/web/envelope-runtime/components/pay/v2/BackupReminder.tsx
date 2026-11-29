"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import clsx from "clsx";
import { useT } from "@/i18n/index";
import { usePayV2 } from "@/envelope-runtime/lib/pay-v2/wire";
import { PRIMARY, WARN } from "@/envelope-runtime/components/pay/v2/parts";

/**
 * The 24 words reminder of the plug-and-play private balance (founder 2026-10-07 point 78): it stays under the balance
 * until the user says the words are written down, and says it louder once the balance holds funds. The words show only
 * after one signature of the connected wallet (it sends nothing), in a dialog that never leaves this page; "Done"
 * after the user ticks that they wrote them down. A balance made the earlier way (no private balance view) shows none.
 *
 * Words mode (wallet-2026-11-04): the words are the only way back to the balance from the first second, so the
 * reminder is urgent at once, the words show with no signature (there is no wallet), and leaving the page asks first
 * while they are not noted.
 */
export default function BackupReminder() {
  const t = useT();
  const { wallet, privateBalance: pb } = usePayV2();
  // any event can change it: funds arriving make it louder, the words noted remove it
  const [, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const [words, setWords] = useState<string[] | null>(null);
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ack, setAck] = useState(false);
  const wordsMode = !!pb?.wordsMode;
  let state = { wordsNoted: true, urgent: false };
  try {
    if (pb && !pb.cannotOpen) state = pb.backup();
  } catch {
    /* not open yet */
  }
  const leaveAsks = wordsMode && !state.wordsNoted;
  useEffect(() => {
    if (!leaveAsks) return;
    const ask = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [leaveAsks]);

  if (!pb || pb.cannotOpen) return null;
  if (state.wordsNoted && !words) return null;
  const urgent = state.urgent || wordsMode;

  async function show() {
    if (!pb) return;
    setAsking(true);
    setFailed(false);
    try {
      if (!(await pb.confirm())) return setFailed(true);
      setWords(await pb.words());
    } catch {
      setFailed(true);
    } finally {
      setAsking(false);
    }
  }

  async function done() {
    await pb?.markWordsNoted();
    setWords(null);
    setAck(false);
  }

  return (
    <>
      <div className={clsx("card mb-4 space-y-2 p-4", urgent && "border-p01-yellow/60")} data-testid="v2-backup-reminder" data-urgent={urgent ? "true" : undefined}>
        <p className="font-display text-sm text-p01-text">{t("v2.backup.title")}</p>
        <p className="text-xs text-p01-text-muted">{t("v2.backup.body")}</p>
        {urgent && <p className={WARN}>{t(wordsMode ? "v2.words.urgent" : "v2.backup.urgent")}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="btn-secondary inline-flex items-center gap-2 px-3 py-1 text-xs" onClick={() => void show()} disabled={asking}>
            {asking && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            {t("v2.backup.show")}
          </button>
          <span className="text-xs text-p01-text-dim">{t(wordsMode ? "v2.words.backupNote" : "v2.backup.confirmNote")}</span>
        </div>
        {failed && <p className="text-xs text-p01-yellow">{t("v2.backup.confirmFailed")}</p>}
      </div>
      {words && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" role="dialog" aria-modal aria-labelledby="p01-v2-words-title">
          <div className="glass w-full max-w-md space-y-4 p-6">
            <p id="p01-v2-words-title" className="font-display text-p01-text">
              {t("v2.backup.title")}
            </p>
            <p className="text-xs text-p01-text-muted">{t("v2.setup.wordsTitle")}</p>
            <ol className="grid grid-cols-3 gap-1.5 rounded border border-p01-border bg-p01-void p-3 font-mono text-xs text-p01-text">
              {words.map((w, i) => (
                <li key={i} className="flex gap-1.5">
                  <span className="text-p01-text-dim">{i + 1}.</span>
                  <span>{w}</span>
                </li>
              ))}
            </ol>
            <p className="text-xs text-p01-text-dim">{t("v2.backup.restoreHint")}</p>
            <label className="flex items-start gap-2 text-xs text-p01-text-muted">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              {t("v2.setup.wordsAck")}
            </label>
            <button type="button" className={PRIMARY} onClick={() => void done()} disabled={!ack}>
              {t("v2.backup.done")}
            </button>
            <button type="button" className="btn-secondary w-full" onClick={() => (setWords(null), setAck(false))}>
              {t("v2.backup.close")}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
