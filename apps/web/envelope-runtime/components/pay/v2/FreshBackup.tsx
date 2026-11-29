"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n/index";
import { usePayV2 } from "@/envelope-runtime/lib/pay-v2/wire";
import type { WalletSetupView } from "@/envelope-runtime/lib/pay-v2/core";
import { LABEL } from "@/envelope-runtime/components/pay/v2/parts";

/**
 * "Save a fresh backup" (phase 1c, founder on production 2026-10-07): the core refuses new notes while more than 1 SOL
 * is not in a checked backup, and a downloaded file can never be read back by the page. One button writes the whole
 * vault to the backup medium again (a new file for the download medium), checks it (the user picks the downloaded
 * file back so the app can open it), then calls `onDone` (the screen does its action again). Absent when the wallet
 * has no backup medium (the plug-and-play balance needs none).
 */
export function FreshBackupButton({ onDone }: { onDone(): void }) {
  const t = useT();
  const { setup } = usePayV2();
  const [open, setOpen] = useState(false);
  if (!setup?.saveFreshBackup || !setup.checkBackup || !safeTarget(setup)) return null;
  return (
    <>
      <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => setOpen(true)}>
        {t("v2.fresh.button")}
      </button>
      {open && <FreshBackupDialog setup={setup} onClose={() => setOpen(false)} onDone={() => (setOpen(false), onDone())} />}
    </>
  );
}

function FreshBackupDialog({ setup, onClose, onDone }: { setup: WalletSetupView; onClose(): void; onDone(): void }) {
  const t = useT();
  const download = safeTarget(setup) === "download";
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void (async () => {
      try {
        await setup.saveFreshBackup!();
        setSaved(true);
        if (download) return;
        if (await setup.checkBackup!(undefined)) return onDone();
        setError(t("v2.fresh.checkFailed"));
      } catch {
        setError(t("v2.fresh.failed"));
      } finally {
        setBusy(false);
      }
    })();
  }, [setup, download, onDone, t]);

  async function picked(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const bytes = new Uint8Array(await readFile(file));
      if (await setup.checkBackup!(bytes)) return onDone();
      setError(t("v2.fresh.checkFailed"));
    } catch {
      setError(t("v2.fresh.checkFailed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal
      aria-labelledby="p01-v2-fresh-title"
      onKeyDown={(e) => e.key === "Escape" && !busy && onClose()}
    >
      <div className="glass w-full max-w-md space-y-4 p-6">
        <p id="p01-v2-fresh-title" className="font-display text-p01-text">
          {t("v2.fresh.title")}
        </p>
        <p className="text-xs text-p01-text-muted">{t("v2.fresh.body")}</p>
        {busy && !saved && (
          <p className="flex items-center gap-1.5 text-xs text-p01-text-dim">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> {t("v2.fresh.saving")}
          </p>
        )}
        {download && saved && (
          <div className="space-y-2">
            <p className="text-xs text-p01-text-muted">{t("v2.fresh.pick")}</p>
            <label htmlFor="p01-v2-fresh-file" className={LABEL}>
              {t("v2.fresh.pickLabel")}
            </label>
            <input
              id="p01-v2-fresh-file"
              type="file"
              accept=".styx,.backup,application/octet-stream"
              disabled={busy}
              onChange={(e) => void picked(e.target.files?.[0])}
              className="block w-full text-xs text-p01-text-muted"
            />
          </div>
        )}
        {error && <p className="text-sm text-p01-red">{error}</p>}
        <button type="button" className="btn-secondary w-full" onClick={onClose} disabled={busy && !saved}>
          {t("v2.fresh.cancel")}
        </button>
      </div>
    </div>
  );
}

function safeTarget(setup: WalletSetupView): "file" | "download" | null {
  try {
    return setup.backupMedium?.() ?? null;
  } catch {
    return null;
  }
}

/** File.arrayBuffer where the browser has it, else a FileReader (older engines). */
function readFile(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
  return new Promise((ok, fail) => {
    const r = new FileReader();
    r.onload = () => ok(r.result as ArrayBuffer);
    r.onerror = () => fail(r.error);
    r.readAsArrayBuffer(file);
  });
}
