"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n/index";
import type { WalletSetupView } from "@/envelope-runtime/lib/pay-v2/core";
import { PRIMARY, WARN } from "@/envelope-runtime/components/pay/v2/parts";

/**
 * The small dialog of the first send (founder 2026-10-04 point 8), in the classic modal style (P01ConnectModal):
 * no private balance on this device yet, it states what the 24 words recover and the fund-loss risk, lets the user
 * pick a local backup medium (everlasting mode needs one), creates the balance, shows the words and writes the
 * backup; a balance already on the device is only unlocked. Once done it never shows again (state() is 'ready').
 * A failed step shows a plain line, never the raw error.
 */
export default function SetupDialog({ setup, onClose }: { setup: WalletSetupView; onClose(): void }) {
  const t = useT();
  // Latched at open: create() and unlock() move the core's state to 'ready' while the dialog still has steps to show.
  const [locked] = useState(() => safeState(setup) === "locked");
  const media = (safeMedia(setup) ?? []).filter((m) => m.kind === "local");
  const [medium, setMedium] = useState<string | null>(media[0]?.id ?? null);
  const [lossAck, setLossAck] = useState(false);
  const [wordsAck, setWordsAck] = useState(false);
  const [words, setWords] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  async function step(run: () => Promise<void>, failKey: string) {
    setBusy(true);
    setFailed(null);
    try {
      await run();
    } catch {
      setFailed(t(failKey));
    } finally {
      setBusy(false);
    }
  }

  const unlock = () => step(async () => (await setup.unlock(), onClose()), "v2.setup.unlockFailed");
  const create = () => step(async () => setWords((await setup.create({ mode: "everlasting" })).words), "v2.setup.createFailed");
  const finish = () => step(async () => (await setup.writeBackup(medium!), onClose()), "v2.setup.backupFailed");

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal
      aria-labelledby="p01-v2-setup-title"
      onKeyDown={(e) => e.key === "Escape" && !words && !busy && onClose()}
    >
      <div className="glass w-full max-w-md space-y-4 p-6">
        <p id="p01-v2-setup-title" className="font-display text-p01-text">
          {locked ? t("v2.setup.unlockTitle") : t("v2.setup.title")}
        </p>

        {locked ? (
          <>
            <p className="text-xs text-p01-text-muted">{t("v2.setup.unlockBody")}</p>
            <button type="button" className={PRIMARY} onClick={() => void unlock()} disabled={busy} autoFocus>
              {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              {t("v2.setup.unlock")}
            </button>
          </>
        ) : words ? (
          <>
            <p className="text-xs text-p01-text-muted">{t("v2.setup.wordsTitle")}</p>
            <ol className="grid grid-cols-3 gap-1.5 rounded border border-p01-border bg-p01-void p-3 font-mono text-xs text-p01-text">
              {words.map((w, i) => (
                <li key={i} className="flex gap-1.5">
                  <span className="text-p01-text-dim">{i + 1}.</span>
                  <span>{w}</span>
                </li>
              ))}
            </ol>
            <label className="flex items-start gap-2 text-xs text-p01-text-muted">
              <input type="checkbox" checked={wordsAck} onChange={(e) => setWordsAck(e.target.checked)} disabled={busy} />
              {t("v2.setup.wordsAck")}
            </label>
            <button type="button" className={PRIMARY} onClick={() => void finish()} disabled={!wordsAck || !medium || busy}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              {t("v2.setup.finish")}
            </button>
          </>
        ) : (
          <>
            <p className="text-xs text-p01-text-muted">{t("v2.setup.wordsBody")}</p>
            <p className={WARN}>{t("v2.setup.lossWarn")}</p>
            <fieldset className="space-y-1.5">
              <legend className="mb-1 text-xs uppercase tracking-wider text-p01-text-muted">{t("v2.setup.mediumLabel")}</legend>
              {media.length === 0 && <p className="text-xs text-p01-yellow">{t("v2.setup.noMedium")}</p>}
              {media.map((m) => (
                <label key={m.id} className="flex items-center gap-2 text-xs text-p01-text">
                  <input type="radio" name="p01-v2-medium" checked={medium === m.id} onChange={() => setMedium(m.id)} disabled={busy} />
                  {t(m.label)}
                </label>
              ))}
            </fieldset>
            <p className="text-xs text-p01-text-dim">{t("v2.setup.fileNote")}</p>
            <label className="flex items-start gap-2 text-xs text-p01-text-muted">
              <input type="checkbox" checked={lossAck} onChange={(e) => setLossAck(e.target.checked)} disabled={busy} />
              {t("v2.setup.lossAck")}
            </label>
            <button type="button" className={PRIMARY} onClick={() => void create()} disabled={!lossAck || !medium || busy}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              {t("v2.setup.create")}
            </button>
          </>
        )}

        {failed && <p className="text-sm text-p01-red">{failed}</p>}
        {!words && (
          <button type="button" className="btn-secondary w-full" onClick={onClose} disabled={busy}>
            {t("v2.setup.cancel")}
          </button>
        )}
      </div>
    </div>
  );
}

function safeState(s: WalletSetupView) {
  try {
    return s.state();
  } catch {
    return "none" as const;
  }
}

function safeMedia(s: WalletSetupView) {
  try {
    return s.media();
  } catch {
    return null;
  }
}
