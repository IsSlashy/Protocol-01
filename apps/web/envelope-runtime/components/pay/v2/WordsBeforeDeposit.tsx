"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n/index";
import { usePayV2 } from "@/envelope-runtime/lib/pay-v2/wire";
import { PRIMARY } from "@/envelope-runtime/components/pay/v2/parts";
import { askPersistentStorage } from "@/lib/pay-v2/wordsFirst";

/**
 * The 24 words before the first deposit (audit 2026-12-04 W-7, founder decision 2026-12-07). The deposit screen opens
 * this in place of the deposit while the words of the private balance are not noted (lib/pay-v2/wordsFirst.ts). It
 * says why, shows the words after one signature of the connected wallet (it sends nothing; a words-mode balance needs
 * none), and continues to the deposit only once the user ticks that they are written down. Closing it deposits
 * nothing. It is the same dialog as the reminder card's (BackupReminder.tsx), asked once per balance.
 */
export default function WordsBeforeDeposit({ onNoted, onClose }: { onNoted: () => void; onClose: () => void }) {
  const t = useT();
  const { privateBalance: pb } = usePayV2();
  const [words, setWords] = useState<string[] | null>(null);
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ack, setAck] = useState(false);
  const [saving, setSaving] = useState(false);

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
    if (!pb || !ack || saving) return;
    setSaving(true);
    try {
      await pb.markWordsNoted();
      // ask the browser to keep this site's storage; whatever it answers, the words are noted now
      void askPersistentStorage();
      setWords(null);
      onNoted();
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" role="dialog" aria-modal aria-labelledby="p01-v2-words-first-title" data-testid="v2-words-first">
      <div className="glass w-full max-w-md space-y-4 p-6">
        <p id="p01-v2-words-first-title" className="font-display text-p01-text">
          {t("v2.backup.firstTitle")}
        </p>
        <p className="text-xs text-p01-text-muted">{t("v2.backup.firstBody")}</p>
        {!words && (
          <>
            <button type="button" className={PRIMARY} onClick={() => void show()} disabled={asking || !pb} data-testid="v2-words-first-show">
              {asking && <Loader2 className="mr-2 inline h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              {t("v2.backup.firstShow")}
            </button>
            {!pb?.wordsMode && <p className="text-xs text-p01-text-dim">{t("v2.backup.confirmNote")}</p>}
          </>
        )}
        {words && (
          <>
            <ol className="grid grid-cols-3 gap-1.5 rounded border border-p01-border bg-p01-void p-3 font-mono text-xs text-p01-text" data-testid="v2-words-first-list">
              {words.map((w, i) => (
                <li key={i} className="flex gap-1.5">
                  <span className="text-p01-text-dim">{i + 1}.</span>
                  <span>{w}</span>
                </li>
              ))}
            </ol>
            <p className="text-xs text-p01-text-dim">{t("v2.backup.restoreHint")}</p>
            <label className="flex items-start gap-2 text-xs text-p01-text-muted">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="v2-words-first-ack" />
              {t("v2.setup.wordsAck")}
            </label>
            <button type="button" className={PRIMARY} onClick={() => void done()} disabled={!ack || saving} data-testid="v2-words-first-done">
              {t("v2.backup.firstDone")}
            </button>
          </>
        )}
        {failed && <p className="text-xs text-p01-yellow">{t("v2.backup.confirmFailed")}</p>}
        <button type="button" className="btn-secondary w-full" onClick={onClose} data-testid="v2-words-first-close">
          {t("v2.backup.close")}
        </button>
      </div>
    </div>
  );
}
