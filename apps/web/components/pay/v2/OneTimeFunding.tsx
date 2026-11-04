"use client";

import { useEffect, useState } from "react";
import QRCode from "react-qr-code";
import { Loader2 } from "lucide-react";
import { useT } from "@/i18n";
import { usePayV2 } from "@/lib/pay-v2/wire";
import { formatSol } from "@/lib/pay-v2/amount";
import { errorKey } from "@/lib/pay-v2/errors";
import type { OneTimeFundingView } from "@/lib/pay-v2/core";
import { WARN } from "./parts";

/**
 * Option d (founder pick 2026-10-15; wallet-2026-11-04): the funding of a deposit from a one-time address. The QR is a
 * plain Solana Pay transfer for the exact amount (no label, no message, no memo), which any wallet app or exchange
 * pays; the deposit then leaves from that address by itself, so the user's wallet never makes the deposit. The screen
 * says so, and says that the transfer to the address stays public. The address is used once.
 */
export default function FundingCard({ funding, onUseWallet }: { funding: OneTimeFundingView; onUseWallet?: (() => void) | null }) {
  const t = useT();
  const [copied, setCopied] = useState<"address" | "amount" | null>(null);
  useEffect(() => setCopied(null), [funding.address, funding.ask]);
  const ask = formatSol(funding.ask);
  const done = funding.state === "exact" || funding.state === "over";
  const copy = (what: "address" | "amount") =>
    void navigator.clipboard?.writeText(what === "address" ? funding.address : ask).then(() => setCopied(what)).catch(() => {});
  return (
    <div className="card min-w-0 space-y-3 p-4" data-testid="v2-funding" aria-live="polite">
      <p className="font-display text-sm text-p01-text" data-testid="v2-funding-title">
        {done ? t("v2.fund.received") : (funding.state === "short" ? t("v2.fund.rest") : t("v2.fund.title")).replace("{amount}", ask)}
      </p>
      {!done && funding.url && (
        <div className="flex flex-col items-start gap-3 sm:flex-row">
          <div className="shrink-0 bg-white p-2" data-testid="v2-funding-qr" data-url={funding.url}>
            <QRCode value={funding.url} size={160} level="M" />
          </div>
          <div className="min-w-0 space-y-2">
            <p className="break-all font-mono text-xs text-p01-text" data-testid="v2-funding-address">
              {funding.address}
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => copy("address")}>
                {copied === "address" ? t("v2.fund.copied") : t("v2.fund.copyAddress")}
              </button>
              <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => copy("amount")}>
                {copied === "amount" ? t("v2.fund.copied") : t("v2.fund.copyAmount").replace("{amount}", ask)}
              </button>
            </div>
          </div>
        </div>
      )}
      {!done && <p className="text-xs text-p01-text-muted">{t("v2.fund.body")}</p>}
      {funding.state === "over" && <p className="text-xs text-p01-text-muted" data-testid="v2-funding-over">{t("v2.fund.over")}</p>}
      <p className="text-xs text-p01-text-dim">{t("v2.fund.public")}</p>
      {!done && (
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-2 text-xs text-p01-text-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            {t("v2.fund.keepOpen")}
          </span>
          <button type="button" className="btn-secondary px-3 py-1 text-xs" onClick={() => funding.stop()} data-testid="v2-funding-stop">
            {t("v2.fund.stop")}
          </button>
          {onUseWallet && funding.held === 0n && (
            <button type="button" className="styx-app-link text-xs text-p01-text-muted hover:text-p01-cyan" onClick={onUseWallet} data-testid="v2-funding-use-wallet">
              {t("v2.fund.useWallet")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Option d: the deposits from a one-time address whose funding was stopped after part of it arrived (or the page
 * closed), kept on this device. "Finish it" shows the same address again and deposits once it holds the rest.
 */
export function PendingDeposits() {
  const t = useT();
  const { wallet, oneTimeDeposit } = usePayV2();
  const [, setTick] = useState(0);
  useEffect(() => wallet?.on(() => setTick((n) => n + 1)), [wallet]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!wallet?.pendingOneTime || !oneTimeDeposit) return null;
  let pending: { id: string; door: bigint; address: string; sentAt: number }[] = [];
  try {
    pending = wallet.pendingOneTime();
  } catch {
    pending = [];
  }
  // a deposit whose funding is shown elsewhere right now (the Send tab) is running, not waiting
  const running = oneTimeDeposit.funding?.address ?? null;
  pending = pending.filter((p) => p.id === busy || p.address !== running);
  if (pending.length === 0) return null;
  const shown = pending.find((p) => p.id === busy && p.address === running);
  const finish = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      await oneTimeDeposit.resume(id);
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      setError(code === "key-used" ? t("v2.fund.finishUsed") : code === "funding-stopped" || code === "funding-stopped-partly" ? null : t("v2.fund.finishFailed").replace("{reason}", t(errorKey(e, "depositGeneric"))));
    } finally {
      setBusy(null);
      setTick((n) => n + 1);
    }
  };
  return (
    <div className="card mb-4 space-y-2 p-4" data-testid="v2-pending-deposits">
      <p className="font-display text-sm text-p01-text">{t("v2.fund.pendingTitle")}</p>
      {pending.map((p) => (
        <div key={p.id} className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-p01-text-muted">{t("v2.fund.pendingBody").replace("{amount}", formatSol(p.door))}</p>
          <button type="button" className="btn-secondary px-3 py-1 text-xs" disabled={busy !== null} onClick={() => void finish(p.id)}>
            {busy === p.id ? t("v2.fund.finishing") : t("v2.fund.finish")}
          </button>
        </div>
      ))}
      {shown && oneTimeDeposit.funding && <FundingCard funding={oneTimeDeposit.funding} />}
      {error && <p className={WARN}>{error}</p>}
    </div>
  );
}
