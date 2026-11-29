"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n/index";
import type { PrivateBalanceView } from "@/envelope-runtime/lib/pay-v2/core";
import { LABEL, PRIMARY } from "@/envelope-runtime/components/pay/v2/parts";

const LINES: Record<string, string> = {
  "invalid-words": "v2.restore.invalid",
  "not-empty": "v2.restore.notEmpty",
  mismatch: "v2.restore.mismatch",
};

/**
 * "Restore my private balance" (founder 2026-10-07, words only): the 24 words typed or pasted, in any spacing or case,
 * rebuild the private balance on this device (pool-core easy.ts: the secrets derived again, the pool scanned). The
 * words stay in this page's memory, are never sent and never logged; a refusal is said in plain words, never with the
 * error's own text.
 */
export default function RestoreDialog({ pb, onClose, onDone }: { pb: PrivateBalanceView; onClose(): void; onDone(): void }) {
  const t = useT();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function restore() {
    const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length !== 24) return setError(t("v2.restore.invalid"));
    setBusy(true);
    setError(null);
    try {
      await pb.restore(words);
      setText("");
      onDone();
    } catch (e) {
      const code = typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : "";
      setError(t(LINES[code] ?? "v2.restore.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      role="dialog"
      aria-modal
      aria-labelledby="p01-v2-restore-title"
      onKeyDown={(e) => e.key === "Escape" && !busy && onClose()}
    >
      <div className="glass w-full max-w-md space-y-4 p-6">
        <p id="p01-v2-restore-title" className="font-display text-p01-text">
          {t("v2.restore.title")}
        </p>
        <p className="text-xs text-p01-text-muted">{t("v2.restore.body")}</p>
        <div>
          <label htmlFor="p01-v2-restore" className={LABEL}>
            {t("v2.restore.label")}
          </label>
          <textarea
            id="p01-v2-restore"
            value={text}
            onChange={(e) => (setText(e.target.value), setError(null))}
            rows={4}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="none"
            disabled={busy}
            className="card w-full bg-p01-void px-4 py-3 font-mono text-sm text-p01-text outline-none focus:border-p01-cyan"
          />
        </div>
        {error && <p className="text-sm text-p01-red">{error}</p>}
        <button type="button" className={PRIMARY} onClick={() => void restore()} disabled={busy || !text.trim()}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {busy ? t("v2.restore.restoring") : t("v2.restore.button")}
        </button>
        <button type="button" className="btn-secondary w-full" onClick={onClose} disabled={busy}>
          {t("v2.restore.cancel")}
        </button>
      </div>
    </div>
  );
}
